import { spawn, type ChildProcess } from "node:child_process";

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RunCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Called once per complete output line (without the trailing newline). */
  onStdout?: (line: string) => void;
  onStderr?: (line: string) => void;
}

/** Splits a stream of chunks into whole lines, holding back any partial line. */
function lineSplitter(onLine: (line: string) => void): { push: (text: string) => void; end: () => void } {
  let pending = "";
  return {
    push(text: string) {
      pending += text;
      const parts = pending.split(/\r?\n|\r/);
      pending = parts.pop() ?? "";
      for (const part of parts) {
        onLine(part);
      }
    },
    end() {
      if (pending) {
        onLine(pending);
        pending = "";
      }
    }
  };
}

export class CommandExecutionError extends Error {
  readonly command: string;
  readonly args: string[];
  readonly stderr: string;
  readonly exitCode: number;

  constructor(command: string, args: string[], stderr: string, exitCode: number) {
    super(`${command} exited with code ${exitCode}`);
    this.name = "CommandExecutionError";
    this.command = command;
    this.args = args;
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

/** How long a cancelled tool gets to stop by itself before it is forced to. */
const FORCE_KILL_AFTER_MS = 3000;
/** Give up waiting for a cancelled tool after this, so cancelling always finishes. */
const ABANDON_AFTER_MS = 6000;

/**
 * Stops a tool and everything it started. yt-dlp runs ffmpeg as its own child,
 * which would otherwise keep converting after the download was cancelled.
 */
function stopProcessTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  if (!child.pid) {
    return;
  }
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.on("error", () => child.kill());
    return;
  }
  try {
    // The tool leads its own process group (see `detached` below); a negative id reaches all of it.
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

export async function runCommand(
  command: string,
  args: string[],
  options: RunCommandOptions = {}
): Promise<CommandResult> {
  const { signal } = options;
  signal?.throwIfAborted();

  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true
  });

  let stdout = "";
  let stderr = "";
  const stdoutLines = options.onStdout ? lineSplitter(options.onStdout) : undefined;
  const stderrLines = options.onStderr ? lineSplitter(options.onStderr) : undefined;

  // Decoding the stream as a whole keeps characters that straddle two chunks intact.
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (text: string) => {
    stdout += text;
    stdoutLines?.push(text);
  });
  child.stderr.on("data", (text: string) => {
    stderr += text;
    stderrLines?.push(text);
  });

  return await new Promise<CommandResult>((resolve, reject) => {
    let forceTimer: NodeJS.Timeout | undefined;
    let abandonTimer: NodeJS.Timeout | undefined;

    // A cancelled command only settles once the tool is gone, so its files can be deleted.
    const onAbort = (): void => {
      stopProcessTree(child, "SIGTERM");
      forceTimer = setTimeout(() => stopProcessTree(child, "SIGKILL"), FORCE_KILL_AFTER_MS);
      abandonTimer = setTimeout(() => reject(signal?.reason), ABANDON_AFTER_MS);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const cleanUp = (): void => {
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(forceTimer);
      clearTimeout(abandonTimer);
    };

    child.on("error", (error) => {
      cleanUp();
      reject(signal?.aborted ? signal.reason : error);
    });

    child.on("close", (code) => {
      cleanUp();
      stdoutLines?.end();
      stderrLines?.end();
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }

      const exitCode = code ?? 1;
      if (exitCode !== 0) {
        reject(new CommandExecutionError(command, args, stderr, exitCode));
        return;
      }

      resolve({ stdout, stderr, exitCode });
    });
  });
}
