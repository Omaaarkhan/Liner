import path from "node:path";
import type { ExtractionJobRecord } from "@audio-ripper/shared";
import { readJsonFile, writeJsonFile } from "./json-file.js";

const MAX_JOBS = 200;
const MAX_PERSISTED_LOG_LINES = 100;
const WRITE_DELAY_MS = 500;

/**
 * Keeps job history in memory and writes it to disk on a short debounce,
 * so a burst of status changes during a download costs one write, not one each.
 */
export class HistoryStore {
  private readonly filePath: string;
  private records: ExtractionJobRecord[] | undefined;
  private writeTimer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  private writesInProgress = 0;

  constructor(baseDir: string) {
    this.filePath = path.join(baseDir, "history.json");
  }

  async list(): Promise<ExtractionJobRecord[]> {
    if (!this.records) {
      const saved = await readJsonFile(this.filePath);
      this.records = Array.isArray(saved) ? saved.filter(isJobRecord) : [];
    }
    return this.records;
  }

  async upsert(job: ExtractionJobRecord): Promise<void> {
    const existing = await this.list();
    this.records = [job, ...existing.filter((item) => item.jobId !== job.jobId)].slice(0, MAX_JOBS);
    this.scheduleWrite();
  }

  async delete(jobId: string): Promise<void> {
    const existing = await this.list();
    this.records = existing.filter((item) => item.jobId !== jobId);
    this.scheduleWrite();
  }

  async clear(): Promise<void> {
    this.records = [];
    this.scheduleWrite();
  }

  /** True while a change has not reached the disk yet. */
  hasUnsavedChanges(): boolean {
    return this.writeTimer !== undefined || this.writesInProgress > 0;
  }

  /** Writes any pending changes now. Call before the app quits. */
  async flush(): Promise<void> {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = undefined;
      this.startWrite();
    }
    await this.writing;
  }

  private scheduleWrite(): void {
    if (this.writeTimer) {
      return;
    }
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined;
      this.startWrite();
    }, WRITE_DELAY_MS);
  }

  private startWrite(): void {
    this.writesInProgress += 1;
    this.writing = this.writing
      .then(() => this.writeAll())
      .catch(() => undefined)
      .finally(() => {
        this.writesInProgress -= 1;
      });
  }

  private async writeAll(): Promise<void> {
    const compact = (this.records ?? []).map(toPersisted);
    await writeJsonFile(this.filePath, JSON.stringify(compact));
  }
}

/** Guards against entries an older or damaged file may hold, which the window could not draw. */
function isJobRecord(value: unknown): value is ExtractionJobRecord {
  const job = value as Partial<ExtractionJobRecord> | null;
  return (
    typeof job?.jobId === "string" &&
    typeof job.status === "string" &&
    typeof job.request?.url === "string" &&
    Array.isArray(job.logs) &&
    Array.isArray(job.warnings)
  );
}

/** Drops transient and bulky fields: live progress, old log lines, embedded artwork bytes. */
function toPersisted(job: ExtractionJobRecord): ExtractionJobRecord {
  const { progress: _progress, ...rest } = job;
  return {
    ...rest,
    logs: job.logs.slice(-MAX_PERSISTED_LOG_LINES),
    metadataCandidates: job.metadataCandidates?.map(({ coverArtDataUrl: _data, ...candidate }) => candidate)
  };
}
