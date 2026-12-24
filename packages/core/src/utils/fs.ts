import { randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;
const MULTI_SPACE = /\s+/g;
/** Windows refuses these as file names, with or without an extension. */
const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
/**
 * File systems allow 255 bytes per name. Stopping earlier leaves room for the
 * track number, a " (2)" suffix and the extension.
 */
const MAX_SEGMENT_BYTES = 200;

export async function ensureDir(targetPath: string): Promise<void> {
  await mkdir(targetPath, { recursive: true });
}

/** Shortens text to a number of UTF-8 bytes without splitting a character. */
function truncateToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  let result = "";
  let used = 0;
  for (const character of text) {
    used += Buffer.byteLength(character, "utf8");
    if (used > maxBytes) {
      break;
    }
    result += character;
  }
  return result;
}

/**
 * Turns a tag into one safe folder or file name. Leading dots would hide the
 * item on macOS, trailing dots and spaces are dropped by Windows, and a name
 * made only of dots would point outside the library.
 */
export function sanitizePathSegment(input: string, fallback = "Unknown"): string {
  const cleaned = input
    .replace(MULTI_SPACE, " ")
    .replace(INVALID_FILENAME_CHARS, "")
    .replace(MULTI_SPACE, " ")
    .replace(/^[. ]+/, "");
  const shortened = truncateToBytes(cleaned, MAX_SEGMENT_BYTES).replace(/[. ]+$/, "");

  if (shortened.length === 0) {
    return fallback;
  }
  return RESERVED_WINDOWS_NAME.test(shortened) ? `_${shortened}` : shortened;
}

export function withTrackNumber(trackNumber: number | undefined, title: string): string {
  const safeTitle = sanitizePathSegment(title, "Untitled");
  if (!trackNumber || Number.isNaN(trackNumber)) {
    return safeTitle;
  }
  return `${String(trackNumber).padStart(2, "0")} - ${safeTitle}`;
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** True when both paths lead to one file, including names that differ only in case. */
export async function isSameFile(first: string, second: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([stat(first, { bigint: true }), stat(second, { bigint: true })]);
    return a.ino === b.ino && a.dev === b.dev;
  } catch {
    return false;
  }
}

/** Copies a file into a folder under a temporary, hidden name. A copy that fails or is stopped leaves nothing. */
async function copyToPart(source: string, folder: string, signal?: AbortSignal): Promise<string> {
  const partial = path.join(folder, `.liner-${randomUUID()}.part`);
  try {
    await pipeline(createReadStream(source), createWriteStream(partial), { signal });
    return partial;
  } catch (error: unknown) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function onSameDrive(first: string, second: string): Promise<boolean> {
  const [a, b] = await Promise.all([stat(first), stat(second)]);
  return a.dev === b.dev;
}

/** Moves a file, replacing whatever is at the target, also when that is on another drive. */
export async function moveFile(source: string, target: string, signal?: AbortSignal): Promise<void> {
  try {
    await rename(source, target);
    return;
  } catch (error: unknown) {
    if (errorCode(error) !== "EXDEV") {
      throw error;
    }
  }

  const partial = await copyToPart(source, path.dirname(target), signal);
  try {
    await rename(partial, target);
  } catch (error: unknown) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
  await rm(source, { force: true }).catch(() => undefined);
}

export interface MoveOptions {
  /** The older copy this file takes over from. Its name counts as free. */
  replacePath?: string;
  signal?: AbortSignal;
}

/**
 * Moves a file to the wanted path, or to "name (2)", "name (3)"... when that is
 * taken, and returns where it went. Each name is claimed by creating it, so two
 * downloads that finish together can't pick the same one.
 */
export async function moveToFreePath(source: string, desiredPath: string, options: MoveOptions = {}): Promise<string> {
  const { replacePath, signal } = options;
  if (await onSameDrive(source, path.dirname(desiredPath))) {
    return takeFreeName(source, desiredPath, replacePath);
  }

  // The library is often on another drive than the temp folder, and copying a video
  // there can take minutes. The final name is only claimed once the copy is complete,
  // so quitting halfway can't leave an empty file that looks like a saved one.
  const partial = await copyToPart(source, path.dirname(desiredPath), signal);
  try {
    const target = await takeFreeName(partial, desiredPath, replacePath);
    await rm(source, { force: true }).catch(() => undefined);
    return target;
  } catch (error: unknown) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function takeFreeName(source: string, desiredPath: string, replacePath: string | undefined): Promise<string> {
  const ext = path.extname(desiredPath);
  const stem = desiredPath.slice(0, desiredPath.length - ext.length);
  let index = 1;

  while (true) {
    const candidate = index === 1 ? desiredPath : `${stem} (${index})${ext}`;
    index += 1;

    try {
      const claim = await open(candidate, "wx");
      await claim.close();
    } catch (error: unknown) {
      if (errorCode(error) !== "EEXIST") {
        throw error;
      }
      if (!replacePath || !(await isSameFile(candidate, replacePath))) {
        continue;
      }
      if (candidate !== replacePath) {
        // Same file, different capitals: take on the new spelling before replacing it.
        await rename(replacePath, candidate);
      }
      await moveFile(source, candidate);
      return candidate;
    }

    try {
      await moveFile(source, candidate);
      return candidate;
    } catch (error: unknown) {
      await rm(candidate, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

/** Creates the folder if needed and checks that files can be written to it. */
export async function ensureWritableDir(folder: string): Promise<void> {
  await ensureDir(folder);
  await access(folder, constants.W_OK);
}

/**
 * Deletes a temp folder. Never fails: on Windows a virus scanner or a player can
 * hold a file open for a moment, and that must not turn a saved song into an error.
 */
export async function removeTempDir(folder: string): Promise<void> {
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
}

/** Every temp folder the app makes starts with this, so leftovers can be recognised. */
export const TEMP_DIR_PREFIX = "audio-ripper-";

/**
 * Deletes temp folders left by a crash. Only call this while no other copy of
 * the app can be running, because it can't tell whose folders they are.
 */
export async function removeLeftoverTempDirs(tempRoot: string): Promise<void> {
  const entries = await readdir(tempRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith(TEMP_DIR_PREFIX)) {
      await removeTempDir(path.join(tempRoot, entry.name));
    }
  }
}
