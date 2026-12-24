/** Hosts people type or copy without https:// in front. */
const BARE_LINK = /(?:^|\s)((?:[\w-]+\.)*(?:youtube\.com|youtu\.be|soundcloud\.com)\/\S+)/i;
const FULL_LINK = /https?:\/\/[^\s<>"]+/i;

/**
 * The first link in a piece of text, ready to download. Share buttons often copy a
 * sentence around the link, and addresses are often copied without https://.
 */
export function findLink(text: string): string | undefined {
  const trimmed = text.trim();
  const full = FULL_LINK.exec(trimmed)?.[0];
  const bare = full ? undefined : BARE_LINK.exec(trimmed)?.[1];
  const link = full ?? (bare ? `https://${bare}` : undefined);
  if (!link) {
    return undefined;
  }
  const isWholeText = trimmed === full || trimmed === bare;
  // Inside a sentence, punctuation after the link belongs to the sentence.
  const cleaned = isWholeText ? link : link.replace(/[).,;:!?'\]]+$/, "");
  return URL.canParse(cleaned) ? cleaned : undefined;
}

/** Characters no file name may hold, as in sanitizePathSegment in packages/core. */
const NOT_IN_FILE_NAMES = /[<>:"/\\|?*\u0000-\u001f]/g;

/** A tag as it will look in a folder or file name. */
export function asFileName(text: string, fallback: string): string {
  const cleaned = text.replace(/\s+/g, " ").replace(NOT_IN_FILE_NAMES, "").replace(/ +/g, " ").replace(/^[. ]+|[. ]+$/g, "");
  return cleaned || fallback;
}

/** An error's message without the wrapper Electron puts around errors from the main process. */
export function errorText(error: unknown, fallback: string): string {
  if (!(error instanceof Error) || !error.message) {
    return fallback;
  }
  return error.message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, "") || fallback;
}
