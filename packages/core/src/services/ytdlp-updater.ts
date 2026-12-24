import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ToolUpdateStatus } from "@audio-ripper/shared";
import { fileExists } from "../utils/fs.js";
import { runCommand } from "../utils/process.js";
import { readJsonFile, writeJsonFile } from "./json-file.js";

const LATEST_RELEASE_URL = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
const POINTER_FILE = "current.json";
/** The release asset that lists the SHA-256 of every other one. */
const CHECKSUMS_ASSET = "SHA2-256SUMS";
/** Folder an update is unpacked in before it gets its final name. */
const INCOMING_PREFIX = "incoming-";
const REQUEST_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

interface ReleaseAsset {
  name: string;
  browser_download_url: string;
}

interface Pointer {
  version: string;
  executable: string;
}

/**
 * The yt-dlp release asset for this machine. Folder ("onedir") builds are used
 * where they exist because they start in well under a second, while the
 * single-file builds unpack a Python runtime on every launch.
 */
export function ytDlpAssetName(platform = process.platform, arch = process.arch): { asset: string; executable: string; archive: boolean } {
  if (platform === "darwin") {
    return { asset: "yt-dlp_macos.zip", executable: "yt-dlp_macos", archive: true };
  }
  if (platform === "win32") {
    return {
      asset: arch === "arm64" ? "yt-dlp_win_arm64.zip" : "yt-dlp_win.zip",
      executable: "yt-dlp.exe",
      archive: true
    };
  }
  if (platform === "linux") {
    return { asset: arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux", executable: "yt-dlp", archive: false };
  }
  throw new Error(`No yt-dlp build is published for ${platform}-${arch}.`);
}

/** Compares yt-dlp date versions such as 2026.08.19 and 2026.08.19.1. */
export function compareYtDlpVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/** Returns the executable installed by a previous update, if it is still on disk. */
export async function readInstalledYtDlp(toolsDir: string): Promise<Pointer | undefined> {
  const pointer = (await readJsonFile(path.join(toolsDir, POINTER_FILE))) as Partial<Pointer> | undefined;
  if (typeof pointer?.version !== "string" || typeof pointer.executable !== "string") {
    return undefined;
  }
  if (!(await fileExists(pointer.executable))) {
    return undefined;
  }
  return { version: pointer.version, executable: pointer.executable };
}

/**
 * Deletes downloaded copies other than the installed one, and unfinished updates.
 * Only call this at launch: a running download may still be using an older copy.
 */
export async function pruneYtDlpVersions(toolsDir: string): Promise<void> {
  const installed = await readInstalledYtDlp(toolsDir);
  const entries = await readdir(toolsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const folder = path.join(toolsDir, entry.name);
    if (entry.isDirectory() && installed && path.dirname(installed.executable) === folder) {
      continue;
    }
    if (entry.isDirectory()) {
      await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function download(url: string, destination: string): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status}) for ${url}`);
  }
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), createWriteStream(destination));
}

async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(filePath), hash);
  return hash.digest("hex");
}

/** Finds one file's hash in a "<hash>  <file name>" list. */
export function findChecksum(list: string, fileName: string): string | undefined {
  for (const line of list.split("\n")) {
    const [hash, name] = line.trim().split(/\s+\*?/);
    if (name === fileName && hash && /^[0-9a-f]{64}$/i.test(hash)) {
      return hash.toLowerCase();
    }
  }
  return undefined;
}

/** Stops an update whose download is incomplete or isn't the file yt-dlp published. */
async function verifyDownload(filePath: string, assetName: string, assets: ReleaseAsset[]): Promise<void> {
  const checksums = assets.find((item) => item.name === CHECKSUMS_ASSET);
  if (!checksums) {
    throw new Error("The yt-dlp release has no checksums, so it was not installed.");
  }
  const response = await fetch(checksums.browser_download_url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Could not check the yt-dlp download (${response.status}).`);
  }
  const expected = findChecksum(await response.text(), assetName);
  if (!expected || expected !== (await sha256OfFile(filePath))) {
    throw new Error("The yt-dlp download was damaged, so it was not installed. Try again later.");
  }
}

/**
 * bsdtar reads zip files and ships with macOS and Windows 10+. On Windows it is
 * called by its full path, because Git's own tar can come first and can't read zips.
 */
function tarCommand(): string {
  return process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
}

export interface YtDlpUpdateOptions {
  /** Where updated copies live, for example <userData>/tools/yt-dlp. */
  toolsDir: string;
  /** Version of the yt-dlp currently in use. */
  currentVersion?: string;
}

export interface YtDlpUpdateResult extends ToolUpdateStatus {
  /** The new copy to use, when one was installed. */
  executable?: string;
  /** True when GitHub said which version is the latest, so the next check can wait. */
  checked: boolean;
}

/**
 * Downloads the latest yt-dlp release into toolsDir when it is newer than the
 * current one. YouTube changes often, so a stale yt-dlp is the most common
 * reason downloads start failing. Older copies stay, because a download may be
 * using one; pruneYtDlpVersions removes them at the next launch.
 */
export async function checkForYtDlpUpdate(options: YtDlpUpdateOptions): Promise<YtDlpUpdateResult> {
  const { currentVersion, toolsDir } = options;
  const response = await fetch(LATEST_RELEASE_URL, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) {
    return { updated: false, checked: false, currentVersion, message: `Could not reach GitHub (${response.status}).` };
  }

  const release = (await response.json()) as { tag_name?: string; assets?: ReleaseAsset[] };
  const latestVersion = release.tag_name;
  // The version becomes a folder name, so anything but a plain version is refused.
  if (!latestVersion || !/^[\d.]+$/.test(latestVersion)) {
    return { updated: false, checked: false, currentVersion, message: "GitHub did not return a release." };
  }

  if (currentVersion && compareYtDlpVersions(latestVersion, currentVersion) <= 0) {
    return { updated: false, checked: true, currentVersion, latestVersion, message: "yt-dlp is up to date." };
  }

  const target = ytDlpAssetName();
  const assets = release.assets ?? [];
  const asset = assets.find((item) => item.name === target.asset);
  if (!asset) {
    return { updated: false, checked: true, currentVersion, latestVersion, message: `Release has no ${target.asset}.` };
  }

  const versionDir = path.join(toolsDir, latestVersion);
  const incomingDir = path.join(toolsDir, `${INCOMING_PREFIX}${latestVersion}`);
  await rm(incomingDir, { recursive: true, force: true });
  await mkdir(incomingDir, { recursive: true });

  try {
    const downloadPath = path.join(incomingDir, target.archive ? target.asset : target.executable);
    await download(asset.browser_download_url, downloadPath);
    await verifyDownload(downloadPath, target.asset, assets);
    if (target.archive) {
      await runCommand(tarCommand(), ["-xf", downloadPath, "-C", incomingDir]);
      await rm(downloadPath, { force: true });
    }
    if (process.platform !== "win32") {
      await chmod(path.join(incomingDir, target.executable), 0o755);
    }
    await rm(versionDir, { recursive: true, force: true });
    await rename(incomingDir, versionDir);
  } catch (error: unknown) {
    await rm(incomingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  // Only switch to the new copy once it has proved that it starts on this machine.
  const executable = path.join(versionDir, target.executable);
  const started = await runCommand(executable, ["--version"]).catch(() => undefined);
  if (!started) {
    // This counts as checked, so the same download isn't tried again every hour.
    return { updated: false, checked: true, currentVersion, latestVersion, message: "The new yt-dlp doesn't start on this computer, so the old one stays." };
  }
  const installedVersion = started.stdout.trim();
  const pointer: Pointer = { version: installedVersion, executable };
  await writeJsonFile(path.join(toolsDir, POINTER_FILE), JSON.stringify(pointer));

  return {
    updated: true,
    checked: true,
    currentVersion: installedVersion,
    latestVersion,
    executable,
    message: `Updated yt-dlp to ${installedVersion}.`
  };
}
