import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ApplyTrimInput,
  ChooseMetadataInput,
  CreateJobInput,
  ExtractionJobRecord,
  JobEvent,
  JobProgress,
  JobStatus,
  MetadataCandidate,
  PreflightReport,
  ResolveCandidatesInput,
  ResolveCandidatesOutput,
  Settings,
  ProbeAudioInfo,
  TrimRange,
  TrimSource,
  YouTubeVideoInfo
} from "@audio-ripper/shared";
import { HistoryStore } from "../services/history-store.js";
import { carryCoverAlong, moveIntoLibrary, moveVideoIntoLibrary, placeCover, removeOldCover } from "../services/library.js";
import { resolveCandidates, resolveCandidatesFromVideo } from "../services/metadata.js";
import { DEFAULT_SETTINGS, normalizeSettings, SettingsStore } from "../services/settings-store.js";
import { applyTags, holdsCover, isCoverWarning } from "../services/tagging.js";
import { runPreflight } from "../services/binaries.js";
import { normalizeTrimRange, readPreviewUrl, readWaveform, trimMedia } from "../services/trim.js";
import { analyzeVideo, downloadAudio, downloadVideoAsMp4, parseProgressLine } from "../services/youtube.js";
import { describeError, describeReplaceError } from "../utils/errors.js";
import { ensureWritableDir, fileExists, isSameFile, removeTempDir, TEMP_DIR_PREFIX } from "../utils/fs.js";

interface PendingChoiceContext {
  tempDir: string;
  downloadedAudioPath: string;
}

interface PendingTrimContext {
  tempDir: string;
  downloadedPath: string;
  infoJsonPath?: string;
  waveform?: Promise<TrimSource>;
  /** Length measured from the file itself, once the waveform has been read. */
  measuredDuration?: number;
  /** Stops reading the waveform when the trim is answered or cancelled. */
  reading: AbortController;
}

const LOG_FLUSH_MS = 200;
const PROGRESS_EMIT_MS = 150;
/** Quitting waits this long for tools to stop and temp files to go. */
const SHUTDOWN_LIMIT_MS = 5000;
const INTERRUPTED_MESSAGE = "Liner was closed before this download finished.";
const FINISHED_STATUSES = new Set<JobStatus>(["completed", "failed", "cancelled"]);
/**
 * Downloads that run at once; the rest wait their turn as "queued". More than a few
 * mostly compete with each other for the connection and get the sites to throttle.
 */
const MAX_CONCURRENT_JOBS = 3;

/** Audio details come straight from the format yt-dlp chose, so no separate probe is needed. */
function probeInfoFromFormat(video: YouTubeVideoInfo): ProbeAudioInfo {
  const format = video.selectedFormat;
  return {
    codec: format.acodec,
    container: format.ext,
    bitrate: format.abr ? Math.round(format.abr * 1000) : undefined,
    duration: video.duration,
    sampleRate: format.asr,
    channels: format.audioChannels
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Thrown to unwind work on a job that was cancelled or removed; it is not a failure. */
class JobStoppedError extends Error {
  constructor() {
    super("This download was cancelled.");
    this.name = "JobStoppedError";
  }
}

/** A finished file whose tags are being changed again, as opposed to a first save. */
function isRetag(job: ExtractionJobRecord): boolean {
  return job.status === "tagging" && Boolean(job.outputPath);
}

/** Settles a job that was still open when the app closed. Its temp files are gone. */
function settleInterruptedJob(job: ExtractionJobRecord): ExtractionJobRecord {
  if (FINISHED_STATUSES.has(job.status)) {
    return job;
  }
  if (isRetag(job)) {
    // The saved file is only replaced as the last step, so it is still there with its old tags.
    return { ...job, status: "completed", progress: undefined };
  }
  return { ...job, status: "cancelled", error: INTERRUPTED_MESSAGE, progress: undefined };
}

/** Only web links go to yt-dlp, which would read other text as a file, a search or an option. */
function isWebLink(text: string): boolean {
  try {
    return /^https?:$/.test(new URL(text).protocol);
  } catch {
    return false;
  }
}

export interface DownloadOrchestratorOptions {
  appDataDir: string;
}

export class DownloadOrchestrator extends EventEmitter {
  private readonly jobs = new Map<string, ExtractionJobRecord>();
  private readonly pendingChoices = new Map<string, PendingChoiceContext>();
  private readonly pendingTrims = new Map<string, PendingTrimContext>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly settingsStore: SettingsStore;
  private readonly historyStore: HistoryStore;
  private settings: Settings = DEFAULT_SETTINGS;
  private initialized = false;
  private preflightReady = false;
  private preflightPromise: Promise<PreflightReport> | undefined;
  private lastPreflight: PreflightReport | undefined;
  private readonly pendingLogLines = new Map<string, string[]>();
  private logFlushTimer: NodeJS.Timeout | undefined;
  private readonly lastProgressEmit = new Map<string, number>();
  /** Jobs waiting for a free slot, oldest first. */
  private readonly queue: string[] = [];
  private runningJobs = 0;
  /** Tag searches started while the file was still downloading. */
  private readonly matches = new Map<string, Promise<ResolveCandidatesOutput>>();
  /** Work in progress on any job, so quitting can wait for it to stop. */
  private readonly activeWork = new Set<Promise<unknown>>();
  private closing = false;

  constructor(options: DownloadOrchestratorOptions) {
    super();
    this.settingsStore = new SettingsStore(options.appDataDir);
    this.historyStore = new HistoryStore(options.appDataDir);
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    this.settings = await this.settingsStore.load();
    const history = await this.historyStore.list();
    // Oldest first, because saving a repaired job moves it to the front of the history.
    for (const item of [...history].reverse()) {
      const settled = settleInterruptedJob(item);
      this.jobs.set(settled.jobId, settled);
      if (settled !== item) {
        await this.historyStore.upsert(settled);
      }
    }
    this.initialized = true;
    this.schedulePreflight();
  }

  getSettings(): Settings {
    return this.settings;
  }

  async updateSettings(next: Settings): Promise<void> {
    this.settings = normalizeSettings(next);
    await this.settingsStore.save(this.settings);
  }

  listJobs(): ExtractionJobRecord[] {
    return Array.from(this.jobs.values()).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  async resolveMetadataCandidates(input: ResolveCandidatesInput): Promise<ResolveCandidatesOutput> {
    return resolveCandidates(input);
  }

  /** Tool availability, cached after the first check unless force is set. */
  async getPreflight(force = false): Promise<PreflightReport> {
    if (force) {
      this.preflightReady = false;
      this.lastPreflight = undefined;
    }
    if (this.lastPreflight && !this.preflightPromise) {
      return this.lastPreflight;
    }
    this.schedulePreflight();
    return this.preflightPromise ?? runPreflight();
  }

  /** Writes pending history to disk. Call before quitting. */
  async flush(): Promise<void> {
    this.flushLogs();
    await Promise.all([this.historyStore.flush(), this.settingsStore.flush()]);
  }

  /** Downloads that quitting now would throw away: running, queued, or waiting for the user. */
  countUnfinished(): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (!FINISHED_STATUSES.has(job.status)) {
        count += 1;
      }
    }
    return count;
  }

  hasUnsavedChanges(): boolean {
    return this.historyStore.hasUnsavedChanges();
  }

  /** Stops every tool, deletes temp files and saves the history. The app can quit afterwards. */
  async shutdown(): Promise<void> {
    this.closing = true;
    this.queue.length = 0;

    const tempDirs: string[] = [];
    for (const pending of this.pendingChoices.values()) {
      tempDirs.push(pending.tempDir);
    }
    for (const pending of this.pendingTrims.values()) {
      pending.reading.abort();
      tempDirs.push(pending.tempDir);
    }
    this.pendingChoices.clear();
    this.pendingTrims.clear();

    for (const job of Array.from(this.jobs.values())) {
      const settled = settleInterruptedJob(job);
      if (settled !== job) {
        this.jobs.set(job.jobId, settled);
        await this.historyStore.upsert(settled);
      }
    }
    for (const controller of this.controllers.values()) {
      controller.abort();
    }

    const cleanUp = Promise.allSettled([...this.activeWork, ...tempDirs.map((dir) => removeTempDir(dir))]);
    let limit: NodeJS.Timeout | undefined;
    await Promise.race([
      cleanUp,
      new Promise<void>((resolve) => {
        limit = setTimeout(resolve, SHUTDOWN_LIMIT_MS);
      })
    ]);
    clearTimeout(limit);
    await this.flush();
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.activeWork.add(work);
    const done = (): void => {
      this.activeWork.delete(work);
    };
    work.then(done, done);
    return work;
  }

  /** Registers a way to stop the work that is about to start on a job. */
  private startController(jobId: string): AbortController {
    const controller = new AbortController();
    this.controllers.set(jobId, controller);
    return controller;
  }

  private endController(jobId: string, controller: AbortController): void {
    if (this.controllers.get(jobId) === controller) {
      this.controllers.delete(jobId);
    }
  }

  private schedulePreflight(): void {
    if (this.preflightReady || this.preflightPromise) {
      return;
    }

    this.preflightPromise = runPreflight()
      .then((report) => {
        this.lastPreflight = report;
        this.preflightPromise = undefined;
        if (report.allReady) {
          this.preflightReady = true;
        }
        return report;
      })
      .catch((error: unknown) => {
        this.preflightPromise = undefined;
        throw error;
      });
    // Whoever awaits the check sees the error; a check nobody waits for must not crash the app.
    this.preflightPromise.catch(() => undefined);
  }

  private async ensurePreflightReady(): Promise<void> {
    if (this.preflightReady) {
      return;
    }

    this.schedulePreflight();
    const pending = this.preflightPromise;
    if (!pending) {
      throw new Error("Binary preflight failed to start.");
    }

    const preflight = await pending;
    if (preflight.allReady) {
      this.preflightReady = true;
      return;
    }

    const missing = preflight.binaries.filter((item) => !item.available);
    const names = missing.map((item) => item.name).join(" and ");
    throw new Error(`${names} could not be started. ${missing[0]?.installHint ?? ""}`.trim());
  }

  private async persistAndEmit(job: ExtractionJobRecord): Promise<void> {
    this.jobs.set(job.jobId, job);
    await this.historyStore.upsert(job);
    // The record carries its whole log, so lines still waiting to be sent would arrive twice.
    this.pendingLogLines.delete(job.jobId);
    const event: JobEvent = {
      type: "job-status",
      job
    };
    this.emit("event", event);
  }

  /**
   * Records tool output. Progress lines become throttled progress events; other
   * lines are batched so the window gets one message per flush, not one per line.
   */
  private appendLog(jobId: string, line: string): void {
    const job = this.jobs.get(jobId);
    if (!job) {
      return;
    }

    for (const segment of line.split("\n")) {
      const trimmed = segment.trim();
      if (!trimmed) {
        continue;
      }

      const progress = parseProgressLine(trimmed);
      if (progress) {
        this.reportProgress(jobId, progress);
        continue;
      }

      const stamped = `[${new Date().toLocaleTimeString()}] ${trimmed}`;
      job.logs.push(stamped);
      if (job.logs.length > 250) {
        job.logs.splice(0, job.logs.length - 250);
      }
      const pending = this.pendingLogLines.get(jobId) ?? [];
      pending.push(stamped);
      this.pendingLogLines.set(jobId, pending);
    }

    if (!this.logFlushTimer && this.pendingLogLines.size > 0) {
      this.logFlushTimer = setTimeout(() => this.flushLogs(), LOG_FLUSH_MS);
    }
  }

  private flushLogs(): void {
    if (this.logFlushTimer) {
      clearTimeout(this.logFlushTimer);
      this.logFlushTimer = undefined;
    }
    for (const [jobId, lines] of this.pendingLogLines) {
      const event: JobEvent = { type: "job-log", jobId, lines };
      this.emit("event", event);
    }
    this.pendingLogLines.clear();
  }

  private reportProgress(jobId: string, progress: JobProgress): void {
    const job = this.jobs.get(jobId);
    if (!job) {
      return;
    }
    job.progress = progress;

    const now = Date.now();
    const last = this.lastProgressEmit.get(jobId) ?? 0;
    if (now - last < PROGRESS_EMIT_MS && progress.fraction !== 1) {
      return;
    }
    this.lastProgressEmit.set(jobId, now);
    const event: JobEvent = { type: "job-progress", jobId, progress };
    this.emit("event", event);
  }

  private async updateJob(jobId: string, patch: Partial<ExtractionJobRecord>): Promise<ExtractionJobRecord> {
    const previous = this.jobs.get(jobId);
    // Removed or cancelled while something was still working on it: stop that work here.
    if (!previous || previous.status === "cancelled") {
      throw new JobStoppedError();
    }

    const merged: ExtractionJobRecord = {
      ...previous,
      ...patch,
      updatedAt: nowIso()
    };
    if (FINISHED_STATUSES.has(merged.status) || merged.status === "awaiting_user_choice") {
      merged.progress = undefined;
      this.lastProgressEmit.delete(jobId);
    }

    await this.persistAndEmit(merged);
    return merged;
  }

  async createJob(input: CreateJobInput): Promise<ExtractionJobRecord> {
    await this.initialize();
    if (!isWebLink(input.url)) {
      throw new Error("That doesn't look like a link. Copy the address from YouTube or SoundCloud.");
    }

    const jobId = randomUUID();
    const createdAt = nowIso();
    const request = {
      ...input,
      outputRoot: input.outputRoot || this.settings.outputRoot,
      qualityMode: input.qualityMode || this.settings.qualityMode,
      embedArtwork: input.embedArtwork ?? this.settings.embedArtwork,
      downloadSpeedProfile: input.downloadSpeedProfile || this.settings.downloadSpeedProfile || "balanced"
    };

    const job: ExtractionJobRecord = {
      jobId,
      request,
      status: "queued",
      warnings: [],
      logs: [],
      createdAt,
      updatedAt: createdAt
    };

    await this.persistAndEmit(job);

    this.queue.push(jobId);
    this.startQueuedJobs();

    // It may have started already, and then "queued" is out of date.
    return this.jobs.get(jobId) ?? job;
  }

  /** Starts waiting jobs while there are free slots. */
  private startQueuedJobs(): void {
    while (!this.closing && this.runningJobs < MAX_CONCURRENT_JOBS && this.queue.length > 0) {
      const jobId = this.queue.shift();
      // Cancelled or removed while it waited.
      if (!jobId || this.jobs.get(jobId)?.status !== "queued") {
        continue;
      }

      this.runningJobs += 1;
      const work = this.runJob(jobId)
        .catch((error: unknown) => this.failJob(jobId, error))
        .finally(() => {
          this.runningJobs -= 1;
          this.startQueuedJobs();
        });
      void this.track(work);
    }
  }

  private async failJob(jobId: string, error: unknown): Promise<void> {
    this.matches.delete(jobId);
    // A cancelled job stops its tools, which surfaces here as an error; it is not a failure.
    const job = this.jobs.get(jobId);
    if (!job || job.status === "cancelled") {
      return;
    }

    const message = this.logFailure(jobId, error);

    try {
      await this.updateJob(jobId, {
        status: "failed",
        error: message
      });
    } catch {
      // Job might have been deleted from history while the task was stopping.
    }
  }

  /** Writes a failure to the job's log and returns the message to show. */
  private logFailure(jobId: string, error: unknown): string {
    const message = describeError(error);
    if (error instanceof Error && error.message !== message) {
      this.appendLog(jobId, error.message);
    }
    this.appendLog(jobId, `ERROR: ${message}`);
    return message;
  }

  /** Begins the tag search as soon as the link's details are known, alongside the download. */
  private startMatching(jobId: string, videoInfo: YouTubeVideoInfo, signal: AbortSignal): void {
    const match = resolveCandidatesFromVideo(videoInfo, signal);
    // The result is collected later; a cancelled search must not count as an unhandled error.
    match.catch(() => undefined);
    this.matches.set(jobId, match);
  }

  async cancelJob(jobId: string): Promise<ExtractionJobRecord | undefined> {
    const existing = this.jobs.get(jobId);
    if (!existing) {
      return undefined;
    }

    if (FINISHED_STATUSES.has(existing.status)) {
      return existing;
    }

    this.controllers.get(jobId)?.abort();
    this.controllers.delete(jobId);
    if (isRetag(existing)) {
      // Only the edit stops. The saved file and its old tags stay (see retagCompletedJob).
      return existing;
    }

    this.matches.delete(jobId);
    const cancelled = await this.updateJob(jobId, { status: "cancelled", error: undefined });
    await this.discardPending(jobId);
    return cancelled;
  }

  /** Deletes the download behind a job that was waiting for the user. */
  private async discardPending(jobId: string): Promise<void> {
    const choice = this.pendingChoices.get(jobId);
    const trim = this.pendingTrims.get(jobId);
    this.pendingChoices.delete(jobId);
    this.pendingTrims.delete(jobId);
    trim?.reading.abort();

    if (choice) {
      await removeTempDir(choice.tempDir);
    }
    if (trim) {
      await removeTempDir(trim.tempDir);
    }
  }

  async deleteJob(jobId: string): Promise<boolean> {
    const existing = this.jobs.get(jobId);
    if (!existing) {
      return false;
    }

    this.jobs.delete(jobId);
    this.controllers.get(jobId)?.abort();
    this.controllers.delete(jobId);
    this.matches.delete(jobId);
    this.pendingLogLines.delete(jobId);
    this.lastProgressEmit.delete(jobId);

    await this.historyStore.delete(jobId);
    await this.discardPending(jobId);
    return true;
  }

  /**
   * Removes finished, failed and cancelled jobs, leaving anything still running or
   * waiting. With a list of ids, only those: the ones the user saw when they asked.
   */
  async clearFinished(jobIds?: string[]): Promise<void> {
    for (const job of Array.from(this.jobs.values())) {
      if (FINISHED_STATUSES.has(job.status) && (!jobIds || jobIds.includes(job.jobId))) {
        this.jobs.delete(job.jobId);
        await this.historyStore.delete(job.jobId);
      }
    }
  }

  async clearHistory(): Promise<void> {
    for (const controller of this.controllers.values()) {
      controller.abort();
    }
    this.controllers.clear();

    this.matches.clear();
    this.queue.length = 0;
    this.jobs.clear();
    await this.historyStore.clear();
    for (const jobId of [...this.pendingChoices.keys(), ...this.pendingTrims.keys()]) {
      await this.discardPending(jobId);
    }
  }

  /** Saves a reviewed download with the chosen tags, or changes the tags of a finished one. */
  async chooseMetadata(input: ChooseMetadataInput): Promise<ExtractionJobRecord> {
    const { jobId, candidate } = input;
    const pending = this.pendingChoices.get(jobId);
    if (pending) {
      this.pendingChoices.delete(jobId);
      await this.track(this.saveWithTags(jobId, pending, candidate));

      const saved = this.jobs.get(jobId);
      if (!saved) {
        throw new JobStoppedError();
      }
      if (saved.status === "awaiting_user_choice") {
        throw new Error(saved.error ?? "The song could not be saved.");
      }
      return saved;
    }

    const existing = this.jobs.get(jobId);
    if (!existing) {
      throw new Error("This download is no longer in the list.");
    }
    if (existing.status !== "completed" || !existing.outputPath) {
      throw new Error("This download isn't waiting for tags.");
    }
    if (existing.request.qualityMode === "video_mp4") {
      throw new Error("Videos don't have tags to edit.");
    }
    return this.track(this.retagCompletedJob(existing, existing.outputPath, input));
  }

  private async runJob(jobId: string): Promise<void> {
    const controller = this.startController(jobId);
    let tempDir: string | undefined;

    try {
      const { request } = await this.updateJob(jobId, { status: "analyzing" });
      await this.ensurePreflightReady();
      await this.checkOutputFolder(request.outputRoot);

      tempDir = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX));
      const { videoInfo, infoJsonPath } = await analyzeVideo(request.url, request.qualityMode, tempDir, controller.signal);
      await this.updateJob(jobId, {
        status: "downloading",
        videoInfo
      });

      const video = request.qualityMode === "video_mp4";
      if (!video) {
        this.startMatching(jobId, videoInfo, controller.signal);
      }
      const downloadArgs = {
        url: request.url,
        infoJsonPath,
        tempDir,
        expectedVideoId: videoInfo.id,
        downloadSpeedProfile: request.downloadSpeedProfile || "balanced",
        signal: controller.signal,
        onLog: (line: string) => this.appendLog(jobId, line)
      };
      const downloadedPath = video
        ? await downloadVideoAsMp4(downloadArgs)
        : await downloadAudio({ ...downloadArgs, formatId: videoInfo.selectedFormat.formatId });
      controller.signal.throwIfAborted();

      if (request.trim) {
        // Register the pending trim before announcing it, so the editor can load the file at once.
        this.pendingTrims.set(jobId, { tempDir, downloadedPath, infoJsonPath, reading: new AbortController() });
        // From here the pending trim owns the temp folder.
        tempDir = undefined;
        await this.updateJob(jobId, { status: "awaiting_trim" });
        return;
      }

      const ownedDir = tempDir;
      tempDir = undefined;
      await this.continueAfterDownload(jobId, ownedDir, downloadedPath, controller.signal);
    } finally {
      this.endController(jobId, controller);
      if (tempDir) {
        await removeTempDir(tempDir);
      }
    }
  }

  /** Finds out that the library can't be written to now, not after a long download. */
  private async checkOutputFolder(folder: string): Promise<void> {
    try {
      await ensureWritableDir(folder);
    } catch {
      throw new Error(`The download folder (${folder}) isn't available. Reconnect its drive, or choose another folder in Settings.`);
    }
  }

  /**
   * The folder to save a finished download in. That is the one from when it was
   * added, unless its drive is gone and another was chosen in Settings since.
   */
  private async libraryFolderFor(job: ExtractionJobRecord): Promise<string> {
    const current = this.settings.outputRoot;
    if (current === job.request.outputRoot) {
      await this.checkOutputFolder(current);
      return current;
    }
    try {
      await ensureWritableDir(job.request.outputRoot);
      return job.request.outputRoot;
    } catch {
      await this.checkOutputFolder(current);
      await this.updateJob(job.jobId, { request: { ...job.request, outputRoot: current } });
      return current;
    }
  }

  /**
   * Everything after the file is downloaded (and trimmed, if asked): tags for audio,
   * then the library. Takes over the temp folder and deletes it, unless the job
   * ends up waiting for the user, who still needs the file in it.
   */
  private async continueAfterDownload(jobId: string, tempDir: string, downloadedPath: string, signal: AbortSignal): Promise<void> {
    try {
      const existing = this.jobs.get(jobId);
      if (!existing?.videoInfo) {
        throw new JobStoppedError();
      }

      if (existing.request.qualityMode === "video_mp4") {
        await this.saveVideo(existing, existing.videoInfo.title, downloadedPath, signal);
        return;
      }

      const bestCandidate = await this.matchTags(existing, existing.videoInfo, signal);
      const pending: PendingChoiceContext = { tempDir, downloadedAudioPath: downloadedPath };
      const threshold = this.settings.metadataAutoSelectThreshold;
      // At 100% the user asked to see every song, even a perfect match.
      if (bestCandidate && threshold < 1 && bestCandidate.score >= threshold) {
        await this.saveWithTags(jobId, pending, bestCandidate);
        return;
      }

      // Register the pending choice before announcing it, so an immediate answer finds it.
      this.pendingChoices.set(jobId, pending);
      await this.updateJob(jobId, { status: "awaiting_user_choice" });
    } finally {
      if (this.pendingChoices.get(jobId)?.tempDir !== tempDir) {
        await removeTempDir(tempDir);
      }
    }
  }

  private async saveVideo(job: ExtractionJobRecord, title: string, downloadedPath: string, signal: AbortSignal): Promise<void> {
    await this.updateJob(job.jobId, { status: "tagging" });
    const outputPath = await moveVideoIntoLibrary({
      stagedFilePath: downloadedPath,
      outputRoot: await this.libraryFolderFor(job),
      title,
      signal
    });
    await this.undoIfStopped(signal, outputPath);
    await this.updateJob(job.jobId, { status: "completed", outputPath });
  }

  /** Waits for the tag search, records what it found and returns the best match. */
  private async matchTags(job: ExtractionJobRecord, videoInfo: YouTubeVideoInfo, signal: AbortSignal): Promise<MetadataCandidate | undefined> {
    const { jobId } = job;
    const probeInfo = probeInfoFromFormat(videoInfo);
    if (job.trimRange) {
      probeInfo.duration = job.trimRange.end - job.trimRange.start;
    }
    await this.updateJob(jobId, {
      status: "resolving_metadata",
      probeInfo
    });

    // Usually finished already: the search ran while the file was downloading.
    const earlyMatch = this.matches.get(jobId);
    this.matches.delete(jobId);
    const found = await (earlyMatch ?? resolveCandidatesFromVideo(videoInfo, signal));
    signal.throwIfAborted();

    const warnings = [...job.warnings];
    if (found.lookupError) {
      this.appendLog(jobId, `Tag search failed: ${found.lookupError}. Offering the link's own details instead.`);
      warnings.push({
        code: "metadata_lookup_failed",
        message: `MusicBrainz could not be searched (${found.lookupError}), so only the link's own details are offered.`
      });
    }
    await this.updateJob(jobId, {
      metadataCandidates: found.candidates,
      warnings
    });
    return found.candidates[0];
  }

  /** Removes a file that reached the library just as its job was cancelled or removed. */
  private async undoIfStopped(signal: AbortSignal, outputPath: string): Promise<void> {
    if (signal.aborted) {
      await rm(outputPath, { force: true }).catch(() => undefined);
      throw new JobStoppedError();
    }
  }

  /** The waveform and playable address of a download waiting to be trimmed. */
  async getTrimSource(jobId: string): Promise<TrimSource> {
    const pending = this.pendingTrims.get(jobId);
    if (!pending) {
      throw new Error("This download is not waiting to be trimmed.");
    }
    const audioOnly = this.jobs.get(jobId)?.request.qualityMode !== "video_mp4";
    pending.waveform ??= Promise.all([
      readWaveform(pending.downloadedPath, undefined, pending.reading.signal),
      audioOnly ? readPreviewUrl(pending.infoJsonPath) : undefined
    ]).then(([{ duration, peaks }, previewUrl]) => {
      pending.measuredDuration = duration || undefined;
      return {
        mediaUrl: `liner-media://${jobId}/`,
        duration: duration || this.jobs.get(jobId)?.videoInfo?.duration || 0,
        peaks,
        previewUrl
      };
    });
    pending.waveform.catch(() => {
      // Let the next request try again.
      if (this.pendingTrims.get(jobId) === pending) {
        pending.waveform = undefined;
      }
    });
    return pending.waveform;
  }

  /** The file on disk behind a pending trim, for the media protocol. */
  getTrimFilePath(jobId: string): string | undefined {
    return this.pendingTrims.get(jobId)?.downloadedPath;
  }

  /** Cuts a download waiting to be trimmed (or keeps it whole) and finishes the job. */
  async applyTrim(input: ApplyTrimInput): Promise<ExtractionJobRecord> {
    const pending = this.pendingTrims.get(input.jobId);
    const job = this.jobs.get(input.jobId);
    if (!pending || !job) {
      throw new Error("This download is not waiting to be trimmed.");
    }
    // Sites round the length to whole seconds, so the file itself knows better where it ends.
    const duration = pending.measuredDuration ?? job.videoInfo?.duration;
    const range = input.range ? normalizeTrimRange(input.range, duration) : undefined;
    this.pendingTrims.delete(input.jobId);
    pending.reading.abort();

    const controller = this.startController(input.jobId);
    const video = job.request.qualityMode === "video_mp4";
    const nextStatus: JobStatus = video ? "tagging" : "resolving_metadata";
    const updated = await this.updateJob(input.jobId, {
      status: range ? "trimming" : nextStatus,
      trimRange: range
    });

    const work = this.finishTrim(input.jobId, pending, range, video, controller.signal)
      .catch((error: unknown) => this.failJob(input.jobId, error))
      .finally(() => this.endController(input.jobId, controller));
    void this.track(work);

    return updated;
  }

  private async finishTrim(jobId: string, pending: PendingTrimContext, range: TrimRange | undefined, video: boolean, signal: AbortSignal): Promise<void> {
    let mediaPath = pending.downloadedPath;
    if (range) {
      this.appendLog(jobId, `Trimming to ${range.start.toFixed(1)} s – ${range.end.toFixed(1)} s`);
      try {
        mediaPath = await trimMedia({
          inputPath: pending.downloadedPath,
          outputDir: pending.tempDir,
          range,
          video,
          signal,
          onLog: (line) => this.appendLog(jobId, line)
        });
      } catch (error: unknown) {
        await removeTempDir(pending.tempDir);
        throw error;
      }
      await rm(pending.downloadedPath, { force: true }).catch(() => undefined);
    }
    await this.continueAfterDownload(jobId, pending.tempDir, mediaPath, signal);
  }

  /**
   * Tags the downloaded file and moves it into the library. When that fails the
   * download is kept and the job goes (back) to review with the reason, so a full
   * disk or an unplugged drive doesn't cost the user the whole download.
   */
  private async saveWithTags(jobId: string, pending: PendingChoiceContext, candidate: MetadataCandidate): Promise<void> {
    const running = this.controllers.get(jobId);
    const controller = running ?? this.startController(jobId);

    try {
      await this.updateJob(jobId, {
        status: "tagging",
        selectedMetadata: candidate.metadata,
        error: undefined
      });
      await this.finalizeJob(jobId, pending, candidate, controller.signal);
    } catch (error: unknown) {
      const stopped = controller.signal.aborted || error instanceof JobStoppedError || !this.jobs.has(jobId);
      if (stopped || !(await fileExists(pending.downloadedAudioPath))) {
        if (!stopped) {
          await this.failJob(jobId, error);
        }
        return;
      }
      const message = this.logFailure(jobId, error);
      this.pendingChoices.set(jobId, pending);
      await this.updateJob(jobId, {
        status: "awaiting_user_choice",
        selectedMetadata: undefined,
        error: message
      }).catch(() => this.discardPending(jobId));
    } finally {
      if (!running) {
        this.endController(jobId, controller);
      }
      if (this.pendingChoices.get(jobId) !== pending) {
        await removeTempDir(pending.tempDir);
      }
    }
  }

  private async finalizeJob(jobId: string, pending: PendingChoiceContext, candidate: MetadataCandidate, signal: AbortSignal): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new JobStoppedError();
    }
    const { metadata } = candidate;
    const outputRoot = await this.libraryFolderFor(job);

    const tagged = await applyTags({
      inputPath: pending.downloadedAudioPath,
      outputDir: pending.tempDir,
      metadata,
      qualityMode: job.request.qualityMode,
      embedArtwork: job.request.embedArtwork,
      coverArtUrl: candidate.coverArtUrl,
      coverArtDataUrl: candidate.coverArtDataUrl,
      signal,
      onLog: (line) => this.appendLog(jobId, line)
    });
    signal.throwIfAborted();

    const outputPath = await moveIntoLibrary({
      stagedFilePath: tagged.outputPath,
      outputRoot,
      metadata,
      signal
    });
    await this.undoIfStopped(signal, outputPath);
    if (tagged.sidecarCoverPath) {
      await placeCover(tagged.sidecarCoverPath, outputPath, metadata.album).catch(() => undefined);
      await this.undoIfStopped(signal, outputPath);
    }

    await this.updateJob(jobId, {
      status: "completed",
      outputPath,
      warnings: [...job.warnings, ...tagged.warnings]
    });
  }

  /**
   * Writes new tags to a finished file. The old file stays in place until the new
   * one is ready, so a failed or cancelled edit leaves everything as it was.
   */
  private async retagCompletedJob(job: ExtractionJobRecord, previousPath: string, input: ChooseMetadataInput): Promise<ExtractionJobRecord> {
    const { jobId } = job;
    const { candidate, keepArtwork } = input;
    const { metadata } = candidate;
    if (!(await fileExists(previousPath))) {
      throw new Error("The file was moved or deleted, so its tags can't be changed.");
    }

    const controller = this.startController(jobId);
    let tempDir: string | undefined;
    try {
      await this.updateJob(jobId, { status: "tagging" });
      tempDir = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX));
      const tagged = await applyTags({
        inputPath: previousPath,
        outputDir: tempDir,
        metadata,
        qualityMode: job.request.qualityMode,
        embedArtwork: job.request.embedArtwork,
        coverArtUrl: candidate.coverArtUrl,
        coverArtDataUrl: candidate.coverArtDataUrl,
        retag: true,
        keepArtwork,
        signal: controller.signal,
        onLog: (line) => this.appendLog(jobId, line)
      });
      controller.signal.throwIfAborted();

      const outputPath = await moveIntoLibrary({
        stagedFilePath: tagged.outputPath,
        outputRoot: job.request.outputRoot,
        metadata,
        replacePath: previousPath,
        signal: controller.signal
      }).catch(async (error: unknown) => {
        // When the folder itself is fine, it is the old file that can't be replaced.
        const folderIsFine = await ensureWritableDir(path.dirname(previousPath)).then(() => true, () => false);
        throw folderIsFine ? describeReplaceError(error) : error;
      });

      // The new file is in place. Nothing below may turn the edit into a failure.
      const { sidecarCoverPath } = tagged;
      if (!holdsCover(outputPath)) {
        const previous = { songPath: previousPath, album: job.selectedMetadata?.album ?? "" };
        const next = { songPath: outputPath, album: metadata.album };
        if (sidecarCoverPath) {
          await placeCover(sidecarCoverPath, outputPath, metadata.album, true).catch(() => undefined);
        }
        if (keepArtwork) {
          await carryCoverAlong(previous, next).catch(() => undefined);
        } else {
          await removeOldCover(previous, next, Boolean(sidecarCoverPath)).catch(() => undefined);
        }
      }
      if (!(await isSameFile(previousPath, outputPath))) {
        await rm(previousPath, { force: true }).catch(() => undefined);
      }

      const otherWarnings = job.warnings.filter((warning) => !isCoverWarning(warning));
      return await this.updateJob(jobId, {
        status: "completed",
        outputPath,
        warnings: [...otherWarnings, ...tagged.warnings],
        selectedMetadata: metadata
      });
    } catch (error: unknown) {
      if (!this.jobs.has(jobId)) {
        throw new JobStoppedError();
      }
      if (controller.signal.aborted) {
        await this.updateJob(jobId, { status: "completed" });
        throw new Error("The change was cancelled, so the file keeps its old tags.");
      }
      const message = this.logFailure(jobId, error);
      await this.updateJob(jobId, { status: "completed" });
      throw new Error(message);
    } finally {
      this.endController(jobId, controller);
      if (tempDir) {
        await removeTempDir(tempDir);
      }
    }
  }
}
