import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Reads a JSON file. A missing file gives undefined; so does a damaged one, which
 * is first kept as "<name>.bak" because the next save would replace it.
 */
export async function readJsonFile(filePath: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    await copyFile(filePath, `${filePath}.bak`).catch(() => undefined);
    return undefined;
  }
}

/** Writes to a temp file and renames it, so a crash mid-write never leaves broken JSON. */
export async function writeJsonFile(filePath: string, text: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  await writeFile(tempPath, text, "utf8");
  await rename(tempPath, filePath);
}
