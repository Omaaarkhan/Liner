import path from "node:path";
import type { ExtractionWarning, QualityMode, TrackMetadata } from "@audio-ripper/shared";
import { runCommand } from "../utils/process.js";
import { resolveBinaryCommand } from "./binary-paths.js";
import { imageKindOfFile, saveCover } from "./cover-art.js";

const EMBED_SUPPORTED_EXTENSIONS = new Set([".mp3", ".m4a", ".mp4"]);

/** True when a song's format can hold its cover. Otherwise the cover sits next to the file. */
export function holdsCover(filePath: string): boolean {
  return EMBED_SUPPORTED_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export interface ApplyTagsInput {
  inputPath: string;
  outputDir: string;
  metadata: TrackMetadata;
  qualityMode: QualityMode;
  embedArtwork: boolean;
  coverArtUrl?: string;
  coverArtDataUrl?: string;
  /** The input is a file this app already saved: its audio is copied, never converted again. */
  retag?: boolean;
  /** With retag: leave the cover inside the file as it is. */
  keepArtwork?: boolean;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
}

export interface ApplyTagsOutput {
  outputPath: string;
  warnings: ExtractionWarning[];
  /** A JPEG to put next to the song, when the song's format can't hold a cover. */
  sidecarCoverPath?: string;
}

/** Warnings about covers belong to one save, so a later save replaces them. */
export function isCoverWarning(warning: ExtractionWarning): boolean {
  return warning.code.startsWith("cover_");
}

const COVER_FAILED: ExtractionWarning = {
  code: "cover_download_failed",
  message: "The cover image couldn't be used, so the song was saved without it. You can pick another with Edit tags."
};

/**
 * Every tag the app manages, always. An empty value deletes the tag, so clearing
 * a field in the app also clears it in the file.
 */
export function metadataArgs(metadata: TrackMetadata): string[] {
  const tags: Record<string, string | number | undefined> = {
    title: metadata.title,
    artist: metadata.artist,
    album: metadata.album,
    album_artist: metadata.albumArtist,
    track: metadata.trackNumber,
    disc: metadata.discNumber,
    date: metadata.year,
    genre: metadata.genre,
    isrc: metadata.isrc
  };

  const args: string[] = [];
  for (const [name, value] of Object.entries(tags)) {
    args.push("-metadata", `${name}=${value || ""}`);
  }
  return args;
}

type CoverPlan = { kind: "none" } | { kind: "keep" } | { kind: "embed"; jpegPath: string };

/** ffmpeg arguments for writing tags (and a cover) to a copy of the input. Exported for tests. */
export function tagArgs(input: ApplyTagsInput, outputPath: string, cover: CoverPlan): string[] {
  const outputExt = path.extname(outputPath);
  const args = ["-hide_banner", "-nostdin", "-nostats", "-loglevel", "error", "-y", "-i", input.inputPath];

  if (cover.kind === "embed") {
    args.push("-i", cover.jpegPath);
  }
  args.push("-map", "0:a");

  const convertToMp3 = input.qualityMode === "mp3_320_export" && !input.retag;
  if (convertToMp3) {
    args.push("-c:a", "libmp3lame", "-b:a", "320k");
  } else {
    args.push("-c:a", "copy");
  }

  if (cover.kind === "embed") {
    // Never limit the picture with -frames:v here: ffmpeg would end the song along with it.
    args.push("-map", "1:v:0", "-c:v", "copy");
  } else if (cover.kind === "keep") {
    args.push("-map", "0:v?", "-c:v", "copy");
  }

  if (cover.kind !== "none") {
    args.push("-disposition:v:0", "attached_pic");
    if (outputExt === ".mp3") {
      // Players look for this exact label to tell the front cover from other pictures.
      args.push("-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)");
    }
  }
  if (outputExt === ".mp3") {
    // Windows and many car stereos can't read the newer ID3v2.4 tags.
    args.push("-id3v2_version", "3");
  }
  if (outputExt === ".ogg" || outputExt === ".opus") {
    // Ogg files keep their tags on the audio stream; old ones there would win over the new.
    args.push("-map_metadata:s:a", "-1");
  }

  args.push(...metadataArgs(input.metadata), outputPath);
  return args;
}

/** The picture as a JPEG file. One that already is a JPEG stays untouched. */
async function asJpeg(imagePath: string, outputDir: string, signal?: AbortSignal): Promise<string> {
  if ((await imageKindOfFile(imagePath)) === "jpeg") {
    return imagePath;
  }
  const jpegPath = path.join(outputDir, "cover.jpg");
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", imagePath, "-frames:v", "1", "-q:v", "2", "-pix_fmt", "yuvj420p", jpegPath];
  await runCommand(resolveBinaryCommand("ffmpeg"), args, { signal });
  return jpegPath;
}

export async function applyTags(input: ApplyTagsInput): Promise<ApplyTagsOutput> {
  if (input.qualityMode === "video_mp4") {
    throw new Error("Video MP4 jobs bypass audio tagging.");
  }

  const warnings: ExtractionWarning[] = [];
  const sourceExt = path.extname(input.inputPath).toLowerCase() || ".m4a";
  const outputExt = input.qualityMode === "mp3_320_export" ? ".mp3" : sourceExt;
  const outputPath = path.join(input.outputDir, `tagged${outputExt}`);
  // No extension: the image can be any format, and ffmpeg then goes by its content.
  const imagePath = path.join(input.outputDir, "cover-image");
  const canEmbed = holdsCover(outputPath);

  let cover: CoverPlan = { kind: "none" };
  let sidecarCoverPath: string | undefined;

  if (input.keepArtwork) {
    if (canEmbed) {
      cover = { kind: "keep" };
    }
  } else if (input.embedArtwork && (input.coverArtDataUrl || input.coverArtUrl)) {
    const source = { url: input.coverArtUrl, dataUrl: input.coverArtDataUrl };
    try {
      if (await saveCover(source, imagePath, input.signal)) {
        const jpegPath = await asJpeg(imagePath, input.outputDir, input.signal);
        if (canEmbed) {
          cover = { kind: "embed", jpegPath };
        } else {
          sidecarCoverPath = jpegPath;
        }
      } else {
        warnings.push(COVER_FAILED);
      }
    } catch {
      input.signal?.throwIfAborted();
      warnings.push(COVER_FAILED);
    }
  }

  const ffmpeg = resolveBinaryCommand("ffmpeg");
  const options = { signal: input.signal, onStdout: input.onLog, onStderr: input.onLog };

  try {
    await runCommand(ffmpeg, tagArgs(input, outputPath, cover), options);
  } catch (error: unknown) {
    if (input.signal?.aborted || cover.kind !== "embed") {
      throw error;
    }
    // A damaged picture must not cost the user their song.
    await runCommand(ffmpeg, tagArgs(input, outputPath, { kind: "none" }), options);
    warnings.push(COVER_FAILED);
  }

  return { outputPath, warnings, sidecarCoverPath };
}
