import { open, writeFile } from "node:fs/promises";

/** A cover is a nice extra, so a slow server only gets this long. */
const COVER_TIMEOUT_MS = 15_000;

export type ImageKind = "jpeg" | "other";

/** Recognises an image by its first bytes, since names and content types can lie. */
export function imageKind(bytes: Uint8Array): ImageKind | undefined {
  const header = Buffer.from(bytes.subarray(0, 12));
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return "jpeg";
  }
  const isPng = header.subarray(0, 4).toString("latin1") === "\u0089PNG";
  const isGif = header.subarray(0, 4).toString("latin1") === "GIF8";
  const isWebp = header.subarray(0, 4).toString("latin1") === "RIFF" && header.subarray(8, 12).toString("latin1") === "WEBP";
  return isPng || isGif || isWebp ? "other" : undefined;
}

export async function imageKindOfFile(filePath: string): Promise<ImageKind | undefined> {
  const file = await open(filePath, "r");
  try {
    const { buffer } = await file.read(Buffer.alloc(12), 0, 12, 0);
    return imageKind(buffer);
  } finally {
    await file.close();
  }
}

async function downloadCover(url: string, signal?: AbortSignal): Promise<Buffer | undefined> {
  const timeout = AbortSignal.timeout(COVER_TIMEOUT_MS);
  const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) {
    return undefined;
  }
  return Buffer.from(await response.arrayBuffer());
}

function decodeDataUrl(dataUrl: string): Buffer | undefined {
  const match = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/.exec(dataUrl);
  return match?.[1] ? Buffer.from(match[1], "base64") : undefined;
}

/**
 * Saves the chosen cover to a file. Returns false when it can't be fetched or
 * isn't an image; only a cancelled job throws.
 */
export async function saveCover(
  source: { url?: string; dataUrl?: string },
  outputPath: string,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    let bytes: Buffer | undefined;
    if (source.dataUrl) {
      bytes = decodeDataUrl(source.dataUrl);
    } else if (source.url) {
      bytes = await downloadCover(source.url, signal);
    }
    if (!bytes || !imageKind(bytes)) {
      return false;
    }
    await writeFile(outputPath, bytes);
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}
