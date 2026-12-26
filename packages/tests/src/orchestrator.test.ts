import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DownloadOrchestrator } from "@audio-ripper/core";
import type { CreateJobInput, ExtractionJobRecord, JobEvent, JobStatus, MetadataCandidate } from "@audio-ripper/shared";
import { describeMedia, FFMPEG, makeTone } from "./helpers/media.js";

const FAKE_YTDLP = fileURLToPath(new URL("./helpers/fake-ytdlp.mjs", import.meta.url));

function candidate(patch: Partial<MetadataCandidate["metadata"]> = {}): MetadataCandidate {
  return {
    source: "musicbrainz",
    score: 1,
    metadata: { title: "Low Tide Radio", artist: "Juniper Static", album: "Shoreline", trackNumber: 3, ...patch }
  };
}

async function exists(filePath: string): Promise<boolean> {
  return stat(filePath).then(
    () => true,
    () => false
  );
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The stand-in for yt-dlp is a script, which Windows can't start like a program.
describe.skipIf(process.platform === "win32")("DownloadOrchestrator", () => {
  let root: string;
  let library: string;
  let temp: string;
  let pidFile: string;
  let orchestrator: DownloadOrchestrator;
  let events: JobEvent[];

  function start(): DownloadOrchestrator {
    const created = new DownloadOrchestrator({ appDataDir: path.join(root, "data") });
    created.on("event", (event: JobEvent) => events.push(structuredClone(event)));
    return created;
  }

  function request(name: string, patch: Partial<CreateJobInput> = {}): CreateJobInput {
    return { url: `https://example.com/${name}`, outputRoot: library, qualityMode: "source_fidelity", embedArtwork: false, ...patch };
  }

  function find(jobId: string, from = orchestrator): ExtractionJobRecord | undefined {
    return from.listJobs().find((job) => job.jobId === jobId);
  }

  async function waitFor(jobId: string, status: JobStatus): Promise<ExtractionJobRecord> {
    return vi.waitFor(
      () => {
        const job = find(jobId);
        expect(job?.status, job?.error).toBe(status);
        return job as ExtractionJobRecord;
      },
      { timeout: 15_000, interval: 20 }
    );
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "liner-orchestrator-"));
    library = path.join(root, "library");
    temp = path.join(root, "temp");
    pidFile = path.join(root, "pid");
    events = [];
    await mkdir(temp);

    const sample = path.join(root, "sample.m4a");
    await makeTone(sample);
    const ytdlp = path.join(root, "yt-dlp");
    await writeFile(ytdlp, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_YTDLP}" "$@"\n`);
    await chmod(ytdlp, 0o755);

    vi.stubEnv("TMPDIR", temp);
    vi.stubEnv("YAR_FFMPEG_PATH", FFMPEG);
    vi.stubEnv("YAR_YTDLP_PATH", ytdlp);
    vi.stubEnv("FAKE_YTDLP_SAMPLE", sample);
    vi.stubEnv("FAKE_YTDLP_PID_FILE", pidFile);
    // One poor match, so every download stops at review. (Finding nothing would cost a second
    // search, and searches are kept a second apart.)
    const poorMatch = { id: "rec", title: "Something Else", score: 10 };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ recordings: [poorMatch] })));
    // Without this the default applies, which is the Music folder of whoever runs the tests.
    await mkdir(path.join(root, "data"), { recursive: true });
    await writeFile(path.join(root, "data", "settings.json"), JSON.stringify({ outputRoot: library }));
    orchestrator = start();
  });

  afterEach(async () => {
    await orchestrator.shutdown();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  });

  it("downloads, waits for review, saves the file and cleans up", async () => {
    const created = await orchestrator.createJob(request("song"));
    await waitFor(created.jobId, "awaiting_user_choice");

    const saved = await orchestrator.chooseMetadata({ jobId: created.jobId, candidate: candidate() });

    expect(saved.status).toBe("completed");
    expect(saved.outputPath).toBe(path.join(library, "Juniper Static", "Shoreline", "03 - Low Tide Radio.m4a"));
    expect(await describeMedia(saved.outputPath ?? "")).toMatch(/title\s+: Low Tide Radio/);
    expect(await readdir(temp)).toEqual([]);
  }, 30_000);

  it("keeps the download and says why when saving fails, so it can be tried again", async () => {
    const created = await orchestrator.createJob(request("song"));
    await waitFor(created.jobId, "awaiting_user_choice");
    // A file where the artist's folder should go makes the save impossible.
    await writeFile(path.join(library, "Juniper Static"), "in the way");

    await expect(orchestrator.chooseMetadata({ jobId: created.jobId, candidate: candidate() })).rejects.toThrow();
    const parked = find(created.jobId);
    expect(parked?.status).toBe("awaiting_user_choice");
    expect(parked?.error).toBeTruthy();

    await rm(path.join(library, "Juniper Static"));
    const saved = await orchestrator.chooseMetadata({ jobId: created.jobId, candidate: candidate() });
    expect(saved.status).toBe("completed");
    expect(saved.error).toBeUndefined();
  }, 30_000);

  it("saves to the folder chosen since when the first one is gone", async () => {
    const drive = path.join(root, "drive");
    await orchestrator.updateSettings({ ...orchestrator.getSettings(), outputRoot: drive });
    const created = await orchestrator.createJob(request("song", { outputRoot: drive }));
    await waitFor(created.jobId, "awaiting_user_choice");
    // A file in its place stands in for a drive that was unplugged.
    await rm(drive, { recursive: true });
    await writeFile(drive, "");

    await expect(orchestrator.chooseMetadata({ jobId: created.jobId, candidate: candidate() })).rejects.toThrow(/isn't available/);
    await orchestrator.updateSettings({ ...orchestrator.getSettings(), outputRoot: library });
    const saved = await orchestrator.chooseMetadata({ jobId: created.jobId, candidate: candidate() });

    expect(saved.outputPath?.startsWith(library)).toBe(true);
    expect(saved.request.outputRoot).toBe(library);
  }, 30_000);

  it("changes, clears and keeps tags of a finished file without leaving the old one behind", async () => {
    const created = await orchestrator.createJob(request("song"));
    await waitFor(created.jobId, "awaiting_user_choice");
    const first = await orchestrator.chooseMetadata({ jobId: created.jobId, candidate: candidate({ genre: "Ambient" }) });

    const renamed = await orchestrator.chooseMetadata({ jobId: created.jobId, candidate: candidate({ title: "High Tide Radio" }), keepArtwork: true });
    expect(renamed.outputPath).toContain("03 - High Tide Radio.m4a");
    expect(await exists(first.outputPath ?? "")).toBe(false);
    expect(await describeMedia(renamed.outputPath ?? "")).not.toMatch(/genre/);

    // Saving again under the same name must replace the file, not make a "(2)".
    const again = await orchestrator.chooseMetadata({ jobId: created.jobId, candidate: candidate({ title: "High Tide Radio", year: 2020 }), keepArtwork: true });
    expect(again.outputPath).toBe(renamed.outputPath);
    expect(await readdir(path.dirname(again.outputPath ?? ""))).toEqual(["03 - High Tide Radio.m4a"]);
    expect(await readdir(temp)).toEqual([]);
  }, 30_000);

  it("stays completed when the file to edit is gone", async () => {
    const created = await orchestrator.createJob(request("song"));
    await waitFor(created.jobId, "awaiting_user_choice");
    const saved = await orchestrator.chooseMetadata({ jobId: created.jobId, candidate: candidate() });
    await rm(saved.outputPath ?? "");

    await expect(orchestrator.chooseMetadata({ jobId: created.jobId, candidate: candidate({ title: "Other" }) })).rejects.toThrow(/moved or deleted/);
    expect(find(created.jobId)).toMatchObject({ status: "completed", selectedMetadata: { title: "Low Tide Radio" } });
  }, 30_000);

  it("stops the tool and removes the partial file when a download is cancelled", async () => {
    const created = await orchestrator.createJob(request("slow"));
    await vi.waitFor(async () => expect(await exists(pidFile)).toBe(true), { timeout: 15_000 });
    const pid = Number(await readFile(pidFile, "utf8"));

    const cancelled = await orchestrator.cancelJob(created.jobId);

    expect(cancelled?.status).toBe("cancelled");
    await vi.waitFor(async () => {
      expect(isRunning(pid)).toBe(false);
      expect(await readdir(temp)).toEqual([]);
    }, { timeout: 10_000 });
    expect(find(created.jobId)?.status).toBe("cancelled");
  }, 30_000);

  it("leaves nothing running or lying around after quitting, and says so next time", async () => {
    const slow = await orchestrator.createJob(request("slow"));
    const review = await orchestrator.createJob(request("song"));
    await waitFor(review.jobId, "awaiting_user_choice");
    await vi.waitFor(async () => expect(await exists(pidFile)).toBe(true), { timeout: 15_000 });
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(orchestrator.countUnfinished()).toBe(2);

    await orchestrator.shutdown();
    expect(isRunning(pid)).toBe(false);
    expect(await readdir(temp)).toEqual([]);

    const next = start();
    await next.initialize();
    for (const { jobId } of [slow, review]) {
      expect(find(jobId, next)).toMatchObject({ status: "cancelled", error: expect.stringMatching(/closed before/) });
    }
    await next.shutdown();
  }, 30_000);

  it("repairs jobs a crash left open", async () => {
    const job = {
      jobId: "stuck",
      status: "downloading",
      request: request("song"),
      warnings: [],
      logs: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    };
    const retagging = { ...job, jobId: "retag", status: "tagging", outputPath: "/library/song.m4a" };
    await mkdir(path.join(root, "data"), { recursive: true });
    await writeFile(path.join(root, "data", "history.json"), JSON.stringify([job, retagging]));

    await orchestrator.initialize();

    expect(find("stuck")?.status).toBe("cancelled");
    expect(find("retag")?.status).toBe("completed");
  });

  it("trims, then goes on to review", async () => {
    const created = await orchestrator.createJob(request("song", { trim: true }));
    await waitFor(created.jobId, "awaiting_trim");
    const source = await orchestrator.getTrimSource(created.jobId);
    expect(source.duration).toBeGreaterThan(3.9);

    await orchestrator.applyTrim({ jobId: created.jobId, range: { start: 1, end: 3 } });
    await waitFor(created.jobId, "awaiting_user_choice");
    const saved = await orchestrator.chooseMetadata({ jobId: created.jobId, candidate: candidate() });

    expect(await describeMedia(saved.outputPath ?? "")).toMatch(/Duration: 00:00:0(1\.9|2\.0)/);
  }, 30_000);

  it("explains a refused link in plain words", async () => {
    const created = await orchestrator.createJob(request("private"));
    const failed = await waitFor(created.jobId, "failed");
    expect(failed.error).toBe("This video is private.");
  }, 30_000);

  it("refuses text that isn't a web link", async () => {
    await expect(orchestrator.createJob({ ...request("x"), url: "ytsearch:tide" })).rejects.toThrow(/link/);
    await expect(orchestrator.createJob({ ...request("x"), url: "file:///etc/hosts" })).rejects.toThrow(/link/);
    expect(orchestrator.listJobs()).toEqual([]);
  });

  it("clears only the finished jobs it was asked to", async () => {
    const first = await orchestrator.createJob(request("private"));
    const second = await orchestrator.createJob(request("private"));
    const review = await orchestrator.createJob(request("song"));
    await waitFor(first.jobId, "failed");
    await waitFor(second.jobId, "failed");
    await waitFor(review.jobId, "awaiting_user_choice");

    await orchestrator.clearFinished([first.jobId, review.jobId]);

    const left = orchestrator.listJobs().map((job) => job.jobId);
    expect(left.sort()).toEqual([second.jobId, review.jobId].sort());
  }, 30_000);

  it("sends each log line once", async () => {
    const created = await orchestrator.createJob(request("private"));
    const failed = await waitFor(created.jobId, "failed");
    await orchestrator.flush();

    // The window shows the last full record plus any lines that came after it.
    let shown: string[] = [];
    for (const event of events) {
      if (event.type === "job-status") {
        shown = [...event.job.logs];
      } else if (event.type === "job-log") {
        shown.push(...event.lines);
      }
    }
    expect(shown).toEqual(failed.logs);
  }, 30_000);
});
