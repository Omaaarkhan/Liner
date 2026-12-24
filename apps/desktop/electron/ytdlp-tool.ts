import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  checkForYtDlpUpdate,
  compareYtDlpVersions,
  describeError,
  pruneYtDlpVersions,
  readInstalledYtDlp,
  type DownloadOrchestrator
} from "@audio-ripper/core";
import type { PreflightReport, ToolUpdateStatus } from "@audio-ripper/shared";

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

function ytDlpVersion(report: PreflightReport): string | undefined {
  const tool = report.binaries.find((item) => item.name === "yt-dlp");
  return tool?.available ? tool.version?.replace(/^bundled:\s*/, "").trim() : undefined;
}

/** Chooses which yt-dlp the app runs, and keeps it up to date. */
export class YtDlpTool {
  private running: Promise<ToolUpdateStatus> | undefined;

  constructor(
    private readonly orchestrator: DownloadOrchestrator,
    /** Where updated copies live. */
    private readonly toolsDir: string,
    /** True when the user pointed YAR_YTDLP_PATH at their own copy. */
    private readonly userOverride: boolean
  ) {}

  /** Switches to another copy, or back again when that one can't start on this machine. */
  private async use(executable: string): Promise<boolean> {
    const previous = process.env.YAR_YTDLP_PATH;
    process.env.YAR_YTDLP_PATH = executable;
    if (ytDlpVersion(await this.orchestrator.getPreflight(true))) {
      return true;
    }
    if (previous === undefined) {
      delete process.env.YAR_YTDLP_PATH;
    } else {
      process.env.YAR_YTDLP_PATH = previous;
    }
    await this.orchestrator.getPreflight(true);
    return false;
  }

  /** Uses the copy from an earlier update when it is newer than the bundled one. Call once, at launch. */
  async start(): Promise<void> {
    if (this.userOverride) {
      return;
    }
    await pruneYtDlpVersions(this.toolsDir);
    const installed = await readInstalledYtDlp(this.toolsDir);
    if (!installed) {
      return;
    }
    const bundled = ytDlpVersion(await this.orchestrator.getPreflight());
    if (!bundled || compareYtDlpVersions(installed.version, bundled) > 0) {
      await this.use(installed.executable);
    }
  }

  /** Installs a newer yt-dlp if there is one. Asking again while it runs gives the same answer. */
  update(): Promise<ToolUpdateStatus> {
    if (!this.running) {
      this.running = this.runUpdate().finally(() => {
        this.running = undefined;
      });
    }
    return this.running;
  }

  private async runUpdate(): Promise<ToolUpdateStatus> {
    if (this.userOverride) {
      return { updated: false, message: "Liner is using the yt-dlp set in YAR_YTDLP_PATH, so it isn't updated here." };
    }
    try {
      const currentVersion = ytDlpVersion(await this.orchestrator.getPreflight());
      const { executable, checked, ...status } = await checkForYtDlpUpdate({ toolsDir: this.toolsDir, currentVersion });
      if (checked) {
        await this.rememberCheck();
      }
      if (executable && !(await this.use(executable))) {
        return { updated: false, currentVersion, message: "The new yt-dlp doesn't start on this computer, so the old one stays." };
      }
      return status;
    } catch (error: unknown) {
      const offline = error instanceof TypeError || (error as Error | undefined)?.name === "TimeoutError";
      return { updated: false, message: offline ? "GitHub couldn't be reached. Check your internet connection." : describeError(error) };
    }
  }

  /** The daily check. Does nothing when the last one was recent. */
  async updateIfStale(): Promise<void> {
    if (this.userOverride) {
      return;
    }
    const last = Number(await readFile(this.lastCheckPath(), "utf8").catch(() => "0"));
    const age = Date.now() - last;
    // A time in the future means the clock was wrong once; that must not stop updates for good.
    if (age >= 0 && age < CHECK_INTERVAL_MS) {
      return;
    }
    await this.update();
  }

  private lastCheckPath(): string {
    return path.join(this.toolsDir, "last-check");
  }

  private async rememberCheck(): Promise<void> {
    await mkdir(this.toolsDir, { recursive: true });
    await writeFile(this.lastCheckPath(), String(Date.now()), "utf8");
  }
}
