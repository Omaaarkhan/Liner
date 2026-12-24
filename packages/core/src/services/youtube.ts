import { readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DownloadSpeedProfile, JobProgress, QualityMode, YouTubeFormatInfo, YouTubeVideoInfo } from "@audio-ripper/shared";
import { isPermanentRefusal } from "../utils/errors.js";
import { runCommand } from "../utils/process.js";
import { resolveBinaryCommand } from "./binary-paths.js";

interface YtDlpFormat {
  format_id?: string;
  ext?: string;
  acodec?: string;
  vcodec?: string;
  abr?: number;
  tbr?: number;
  asr?: number;
  audio_channels?: number;
  filesize?: number;
}

/** The chosen format's fields are merged into the top level when -f is passed. */
interface YtDlpDump extends YtDlpFormat {
  _type?: string;
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  description?: string;
  webpage_url?: string;
  thumbnail?: string;
  duration?: number;
  formats?: YtDlpFormat[];
  extractor_key?: string;
  track?: string;
  artist?: string;
  artists?: string[];
  album?: string;
  genre?: string;
  genres?: string[];
  release_year?: number;
  release_date?: string;
  is_live?: boolean;
  live_status?: string;
}

/** A JavaScript runtime yt-dlp may use to solve YouTube's player challenges. */
export interface YtDlpJsRuntime {
  /** A runtime name yt-dlp knows: "node", "deno", "bun" or "quickjs". */
  name: string;
  path: string;
  /** Extra environment the runtime needs, e.g. ELECTRON_RUN_AS_NODE for Electron. */
  env?: NodeJS.ProcessEnv;
}

let jsRuntime: YtDlpJsRuntime | undefined;

/**
 * Offers yt-dlp a JavaScript runtime that ships with the app. yt-dlp needs one for
 * YouTube and only looks for Deno on the PATH by default, which an app opened from
 * the Finder or Start menu rarely has. A Deno the user installed still wins.
 */
export function setYtDlpJsRuntime(runtime: YtDlpJsRuntime | undefined): void {
  jsRuntime = runtime;
}

/** Arguments every yt-dlp call starts with. */
function commonArgs(): string[] {
  // Someone who also uses yt-dlp in a terminal may have a config file with options
  // that break this app, such as --simulate or --download-archive.
  const args = ["--ignore-config"];
  if (jsRuntime) {
    args.push("--js-runtimes", `${jsRuntime.name}:${jsRuntime.path}`);
  }
  return args;
}

function runtimeEnv(): NodeJS.ProcessEnv | undefined {
  return jsRuntime?.env ? { ...process.env, ...jsRuntime.env } : undefined;
}

const YOUTUBE_HOSTS = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i;

/** The alternate-client retries only mean something to YouTube. */
export function isYouTubeUrl(url: string): boolean {
  try {
    return YOUTUBE_HOSTS.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

const SITE_NAMES: Record<string, string> = { Youtube: "YouTube", Soundcloud: "SoundCloud" };

/**
 * Audio is chosen by yt-dlp, which knows things a bitrate sort does not: it skips
 * YouTube's volume-levelled ("DRC") copies and dubbed tracks. Stereo comes first
 * because surround streams are three times the size and many players reject them.
 */
export const AUDIO_FORMAT_SELECTOR = "ba[audio_channels<=?2]/ba/b";

interface DownloadPlan {
  format: string;
  extractorArgs?: string;
  fragments: number[];
  notice?: string;
}

export class YouTubeExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "YouTubeExtractionError";
  }
}

function toFormatInfo(format: YtDlpFormat): YouTubeFormatInfo | null {
  if (!format.format_id) {
    return null;
  }

  const abr = Number.isFinite(format.abr) ? Number(format.abr) : undefined;
  const tbr = Number.isFinite(format.tbr) ? Number(format.tbr) : undefined;
  const filesize = Number.isFinite(format.filesize) ? Number(format.filesize) : undefined;
  const asr = Number.isFinite(format.asr) ? Number(format.asr) : undefined;
  const audioChannels = Number.isFinite(format.audio_channels) ? Number(format.audio_channels) : undefined;

  return {
    formatId: format.format_id,
    ext: format.ext,
    acodec: format.acodec,
    vcodec: format.vcodec,
    abr,
    tbr,
    filesize,
    asr,
    audioChannels,
    audioQualityScore: abr ?? tbr ?? 0
  };
}

function selectBestAudioFormat(formats: YtDlpFormat[] = []): YouTubeFormatInfo {
  const audioOnly = formats
    .map(toFormatInfo)
    .filter((item): item is YouTubeFormatInfo => Boolean(item))
    .filter((format) => format.acodec && format.acodec !== "none")
    .filter((format) => !format.vcodec || format.vcodec === "none");

  const candidates = audioOnly.length > 0
    ? audioOnly
    : formats.map(toFormatInfo).filter((item): item is YouTubeFormatInfo => Boolean(item));

  if (candidates.length === 0) {
    throw new YouTubeExtractionError("This link has nothing that can be downloaded.");
  }

  candidates.sort((a, b) => {
    const scoreDiff = (b.audioQualityScore ?? 0) - (a.audioQualityScore ?? 0);
    if (scoreDiff !== 0) {
      return scoreDiff;
    }

    const fileDiff = (b.filesize ?? 0) - (a.filesize ?? 0);
    if (fileDiff !== 0) {
      return fileDiff;
    }

    return (b.tbr ?? 0) - (a.tbr ?? 0);
  });

  return candidates[0];
}

function selectBestVideoFormat(formats: YtDlpFormat[] = []): YouTubeFormatInfo {
  const videoCandidates = formats
    .map(toFormatInfo)
    .filter((item): item is YouTubeFormatInfo => Boolean(item))
    .filter((format) => format.vcodec && format.vcodec !== "none");

  if (videoCandidates.length === 0) {
    throw new YouTubeExtractionError("This link has no video. Choose Original or MP3 320 to save its audio.");
  }

  videoCandidates.sort((a, b) => {
    const scoreA = (a.tbr ?? a.audioQualityScore ?? 0) + (a.ext === "mp4" ? 25 : 0) + (a.acodec && a.acodec !== "none" ? 15 : 0);
    const scoreB = (b.tbr ?? b.audioQualityScore ?? 0) + (b.ext === "mp4" ? 25 : 0) + (b.acodec && b.acodec !== "none" ? 15 : 0);
    const scoreDiff = scoreB - scoreA;
    if (scoreDiff !== 0) {
      return scoreDiff;
    }

    return (b.filesize ?? 0) - (a.filesize ?? 0);
  });

  const best = videoCandidates[0];
  return {
    ...best,
    audioQualityScore: best.tbr ?? best.audioQualityScore ?? 0
  };
}

async function runYtDlpJsonDump(
  url: string,
  qualityMode: QualityMode,
  signal?: AbortSignal
): Promise<{ dump: YtDlpDump; raw: string }> {
  const ytdlp = resolveBinaryCommand("yt-dlp");
  // --flat-playlist makes a playlist link answer at once instead of extracting every entry.
  const baseArgs = [...commonArgs(), "--dump-single-json", "--no-playlist", "--flat-playlist"];
  if (qualityMode !== "video_mp4") {
    baseArgs.push("-f", AUDIO_FORMAT_SELECTOR);
  }
  const options = { signal, env: runtimeEnv() };

  try {
    const result = await runCommand(ytdlp, [...baseArgs, "--", url], options);
    return { dump: JSON.parse(result.stdout) as YtDlpDump, raw: result.stdout };
  } catch (error: unknown) {
    if (signal?.aborted || !isYouTubeUrl(url) || isPermanentRefusal(error)) {
      throw error;
    }
    try {
      const result = await runCommand(ytdlp, [...baseArgs, "--extractor-args", "youtube:player_client=android", "--", url], options);
      return { dump: JSON.parse(result.stdout) as YtDlpDump, raw: result.stdout };
    } catch {
      // The second client often fails for reasons of its own; the first answer explains the problem.
      signal?.throwIfAborted();
      throw error;
    }
  }
}

/** The format yt-dlp chose, read from the top level of the dump. */
function chosenAudioFormat(dump: YtDlpDump): YouTubeFormatInfo | undefined {
  if (!dump.format_id || !dump.acodec || dump.acodec === "none") {
    return undefined;
  }
  return toFormatInfo(dump) ?? undefined;
}

function releaseYear(dump: YtDlpDump): number | undefined {
  const year = dump.release_year ?? Number.parseInt(dump.release_date?.slice(0, 4) ?? "", 10);
  return Number.isFinite(year) && year > 0 ? year : undefined;
}

export interface AnalyzeResult {
  videoInfo: YouTubeVideoInfo;
  /**
   * Path of the saved extraction JSON. Passing it to the download step with
   * --load-info-json skips a second full extraction of the same video.
   */
  infoJsonPath?: string;
}

export async function analyzeVideo(
  url: string,
  qualityMode: QualityMode = "source_fidelity",
  tempDir?: string,
  signal?: AbortSignal
): Promise<AnalyzeResult> {
  const { dump: parsed, raw } = await runYtDlpJsonDump(url, qualityMode, signal);

  if (parsed._type === "playlist" || parsed._type === "multi_video") {
    throw new YouTubeExtractionError(
      "This link is a playlist or set. Liner saves one video or track at a time, so open the one you want and paste its link."
    );
  }

  if (parsed.is_live || parsed.live_status === "is_live") {
    throw new YouTubeExtractionError("This stream is still live. Paste the link again once it has ended.");
  }
  if (parsed.live_status === "is_upcoming") {
    throw new YouTubeExtractionError("This video hasn't premiered yet. Paste the link again once it's out.");
  }

  if (!parsed.id || !parsed.title || !parsed.webpage_url) {
    throw new YouTubeExtractionError("yt-dlp did not return the required video metadata.");
  }

  let infoJsonPath: string | undefined;
  if (tempDir) {
    infoJsonPath = path.join(tempDir, "info.json");
    await writeFile(infoJsonPath, raw, "utf8");
  }

  return {
    infoJsonPath,
    videoInfo: {
      id: parsed.id,
      title: parsed.title,
      uploader: parsed.uploader,
      channel: parsed.channel,
      description: parsed.description,
      webpageUrl: parsed.webpage_url,
      thumbnail: parsed.thumbnail,
      duration: parsed.duration,
      selectedFormat:
        qualityMode === "video_mp4"
          ? selectBestVideoFormat(parsed.formats)
          : chosenAudioFormat(parsed) ?? selectBestAudioFormat(parsed.formats),
      site: parsed.extractor_key ? SITE_NAMES[parsed.extractor_key] ?? parsed.extractor_key : undefined,
      track: parsed.track,
      artist: parsed.artist ?? parsed.artists?.join(", "),
      artists: parsed.artists,
      album: parsed.album,
      releaseYear: releaseYear(parsed),
      genre: parsed.genres?.[0] ?? parsed.genre
    }
  };
}

const PROGRESS_MARKER = "yar-progress";

/** Machine-readable progress line; see parseProgressLine. */
const PROGRESS_ARGS = [
  "--newline",
  "--progress-template",
  `download:${PROGRESS_MARKER} %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.eta)s %(progress.speed)s`
];

function numberOrUndefined(value: string | undefined): number | undefined {
  if (!value || value === "NA" || value === "None") {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Returns progress for a line printed by PROGRESS_ARGS, or undefined for any other line. */
export function parseProgressLine(line: string): JobProgress | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith(PROGRESS_MARKER)) {
    return undefined;
  }

  const [, downloaded, total, estimate, eta, speed] = trimmed.split(/\s+/);
  const downloadedBytes = numberOrUndefined(downloaded);
  const totalBytes = numberOrUndefined(total) ?? numberOrUndefined(estimate);
  const fraction =
    downloadedBytes !== undefined && totalBytes ? Math.min(1, Math.max(0, downloadedBytes / totalBytes)) : undefined;

  return {
    fraction,
    downloadedBytes,
    totalBytes,
    etaSeconds: numberOrUndefined(eta),
    speedBytesPerSecond: numberOrUndefined(speed)
  };
}

export interface DownloadAudioArgs {
  url: string;
  infoJsonPath?: string;
  formatId: string;
  downloadSpeedProfile?: DownloadSpeedProfile;
  tempDir: string;
  expectedVideoId: string;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
}

function fragmentsForProfile(profile: DownloadSpeedProfile): number {
  if (profile === "safe") {
    return 1;
  }
  if (profile === "aggressive") {
    return 8;
  }
  return 4;
}

/** Names yt-dlp gives to files it has not finished: partial downloads, their notes, and streams still to be merged. */
const UNFINISHED_FILE = /\.(part|ytdl|temp)$|\.part-Frag\d+|\.temp\.\w+$|\.f[\w-]+\.\w+$/i;

/** Files an earlier attempt left behind. yt-dlp could resume or merge them into the wrong format. */
async function removeAttemptFiles(tempDir: string, expectedVideoId: string): Promise<void> {
  for (const file of await readdir(tempDir)) {
    if (file.startsWith(`${expectedVideoId}.`)) {
      await rm(path.join(tempDir, file), { force: true }).catch(() => undefined);
    }
  }
}

async function findDownloadedOutput(tempDir: string, expectedVideoId: string, preferredExt?: string): Promise<string> {
  const prefix = `${expectedVideoId}.`;
  const files = (await readdir(tempDir)).filter((file) => file.startsWith(prefix) && !UNFINISHED_FILE.test(file.slice(expectedVideoId.length)));

  if (preferredExt) {
    const preferred = files.find((file) => file.toLowerCase().endsWith(`.${preferredExt.toLowerCase()}`));
    if (preferred) {
      return path.join(tempDir, preferred);
    }
  }

  const first = files[0];
  if (!first) {
    throw new YouTubeExtractionError("The download finished, but its file is missing. Try again.");
  }

  return path.join(tempDir, first);
}

function dedupePlans(plans: DownloadPlan[]): DownloadPlan[] {
  const seen = new Set<string>();
  const out: DownloadPlan[] = [];

  for (const plan of plans) {
    const key = `${plan.format}::${plan.extractorArgs ?? ""}::${plan.fragments.join(",")}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(plan);
  }

  return out;
}

function withBundledFfmpeg(args: string[]): string[] {
  const ffmpeg = resolveBinaryCommand("ffmpeg");
  if (ffmpeg && ffmpeg !== "ffmpeg") {
    return [...args, "--ffmpeg-location", ffmpeg];
  }
  return args;
}

function isNonRetryableDownloadError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }

  const stderrValue = "stderr" in error ? (error as { stderr?: unknown }).stderr : undefined;
  if (typeof stderrValue !== "string" || stderrValue.trim().length === 0) {
    return false;
  }

  const stderr = stderrValue.toLowerCase();
  return (
    stderr.includes("this video is not available") ||
    stderr.includes("requested format is not available") ||
    stderr.includes("no video formats found") ||
    stderr.includes("unable to extract initial player response")
  );
}

async function executeDownloadPlans(
  plans: DownloadPlan[],
  baseArgs: string[],
  outputTemplate: string,
  source: { url: string; infoJsonPath?: string; tempDir: string; expectedVideoId: string },
  signal: AbortSignal | undefined,
  onLog: ((line: string) => void) | undefined
): Promise<void> {
  // Plans that switch YouTube client would only repeat the same request on any other site.
  const uniquePlans = dedupePlans(plans.filter((plan) => !plan.extractorArgs || isYouTubeUrl(source.url)));
  let lastError: unknown;

  for (const plan of uniquePlans) {
    if (lastError) {
      await removeAttemptFiles(source.tempDir, source.expectedVideoId);
    }
    if (plan.notice) {
      onLog?.(plan.notice);
    }

    for (const fragments of plan.fragments) {
      const args = [...baseArgs, "-f", plan.format];
      if (plan.extractorArgs) {
        args.push("--extractor-args", plan.extractorArgs);
      }
      args.push("-N", String(fragments), "-o", outputTemplate);
      // Reuse the analyze step's extraction when the plan uses the same client.
      if (source.infoJsonPath && !plan.extractorArgs) {
        args.push("--load-info-json", source.infoJsonPath);
      } else {
        args.push("--", source.url);
      }

      try {
        // Looked up for each attempt, because an update may have replaced yt-dlp meanwhile.
        await runCommand(resolveBinaryCommand("yt-dlp"), args, {
          signal,
          env: runtimeEnv(),
          onStdout: onLog,
          onStderr: onLog
        });
        return;
      } catch (error: unknown) {
        lastError = error;
        if (signal?.aborted) {
          throw error;
        }
        if (isNonRetryableDownloadError(error)) {
          break;
        }
      }
    }
  }

  if (lastError) {
    throw lastError;
  }
}

export async function downloadAudio(args: DownloadAudioArgs): Promise<string> {
  const outputTemplate = path.join(args.tempDir, "%(id)s.%(ext)s");
  const speedProfile = args.downloadSpeedProfile ?? "balanced";
  const initialFragments = fragmentsForProfile(speedProfile);
  const attempts = initialFragments > 1 ? [initialFragments, 1] : [1];
  const plans: DownloadPlan[] = [
    { format: args.formatId, fragments: attempts },
    {
      format: args.formatId,
      extractorArgs: "youtube:player_client=android",
      fragments: [1],
      notice: "Download fallback: retrying selected format with alternate YouTube client."
    },
    {
      format: AUDIO_FORMAT_SELECTOR,
      extractorArgs: "youtube:player_client=android",
      fragments: [1],
      notice: "Download fallback: retrying with alternate YouTube client."
    },
    {
      format: AUDIO_FORMAT_SELECTOR,
      fragments: [1],
      notice: "Download fallback: requested audio format unavailable; retrying with best available audio."
    }
  ];

  await executeDownloadPlans(
    plans,
    withBundledFfmpeg([...commonArgs(), "--no-playlist", ...PROGRESS_ARGS]),
    outputTemplate,
    { url: args.url, infoJsonPath: args.infoJsonPath, tempDir: args.tempDir, expectedVideoId: args.expectedVideoId },
    args.signal,
    args.onLog
  );

  return findDownloadedOutput(args.tempDir, args.expectedVideoId);
}

export interface DownloadVideoArgs {
  url: string;
  infoJsonPath?: string;
  tempDir: string;
  expectedVideoId: string;
  downloadSpeedProfile?: DownloadSpeedProfile;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
}

export async function downloadVideoAsMp4(args: DownloadVideoArgs): Promise<string> {
  const outputTemplate = path.join(args.tempDir, "%(id)s.%(ext)s");
  const speedProfile = args.downloadSpeedProfile ?? "balanced";
  const initialFragments = fragmentsForProfile(speedProfile);
  const attempts = initialFragments > 1 ? [initialFragments, 1] : [1];
  const plans: DownloadPlan[] = [
    { format: "bv*+ba/b", fragments: attempts },
    {
      format: "bv*+ba/b",
      extractorArgs: "youtube:player_client=android",
      fragments: [1],
      notice: "Video fallback: retrying with alternate YouTube client."
    },
    {
      format: "b[ext=mp4]/b",
      extractorArgs: "youtube:player_client=android",
      fragments: [1],
      notice: "Video fallback: retrying with MP4-priority format selection."
    },
    {
      format: "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b",
      fragments: [1],
      notice: "Video fallback: retrying with web extraction path."
    }
  ];

  await executeDownloadPlans(
    plans,
    withBundledFfmpeg([...commonArgs(), "--no-playlist", "--merge-output-format", "mp4", "--remux-video", "mp4", ...PROGRESS_ARGS]),
    outputTemplate,
    { url: args.url, infoJsonPath: args.infoJsonPath, tempDir: args.tempDir, expectedVideoId: args.expectedVideoId },
    args.signal,
    args.onLog
  );

  const outputPath = await findDownloadedOutput(args.tempDir, args.expectedVideoId, "mp4");
  if (path.extname(outputPath).toLowerCase() !== ".mp4") {
    throw new YouTubeExtractionError("Failed to produce MP4 output for video mode.");
  }
  return outputPath;
}
