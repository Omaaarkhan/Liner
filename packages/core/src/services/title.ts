/** Words that describe an upload rather than the song in it. */
const UPLOAD_WORDS = new Set([
  "official", "audio", "video", "videoclip", "clip", "lyric", "lyrics", "visualizer", "visualiser",
  "hd", "hq", "4k", "uhd", "1080p", "720p", "mv", "m/v"
]);
/** Words that only count as upload talk next to one of the words above, as in "4K Remaster". */
const FILLER_WORDS = new Set(["music", "remaster", "remastered", "version", "the", "with", "in", "full", "new"]);

/** Words that make a recording a different one from the plain song of the same name. */
const VERSION_WORDS = ["remix", "live", "acoustic", "instrumental", "karaoke", "dub", "edit", "cover", "demo", "unplugged", "take", "outtake"];

function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[\s,.\-–—|]+/).filter((word) => word.length > 0);
}

/** True for "Official Music Video" or "HD", false for "Live at the Pier" or "Remastered 2011". */
function isUploadTalk(text: string): boolean {
  const words = wordsOf(text);
  const hasUploadWord = words.some((word) => UPLOAD_WORDS.has(word));
  return hasUploadWord && words.every((word) => UPLOAD_WORDS.has(word) || FILLER_WORDS.has(word));
}

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Removes "(Official Video)", "[HD]" and "| Official Audio", keeping the title if that is all there is. */
function removeUploadTalk(rawTitle: string): string {
  const withoutGroups = rawTitle.replace(/\(([^()]*)\)|\[([^[\]]*)\]/g, (group: string, round?: string, square?: string) =>
    isUploadTalk(round ?? square ?? "") ? " " : group
  );
  const parts = withoutGroups.split(" | ");
  while (parts.length > 1 && isUploadTalk(parts[parts.length - 1] ?? "")) {
    parts.pop();
  }
  return collapseSpaces(parts.join(" | ")) || collapseSpaces(rawTitle);
}

export interface ParsedYoutubeTitle {
  title: string;
  artistHint?: string;
}

/** Splits at the first dash of any kind; other separators only count when there is no dash. */
function splitArtistAndTitle(text: string): [string, string] | undefined {
  for (const separator of [/ [-–—] /, / \| /, / : /]) {
    const match = separator.exec(text);
    if (!match) {
      continue;
    }
    const artist = text.slice(0, match.index).trim();
    const title = text.slice(match.index + match[0].length).trim();
    if (artist && title) {
      return [artist, title];
    }
  }
  return undefined;
}

export function parseYoutubeTitle(rawTitle: string): ParsedYoutubeTitle {
  const cleaned = removeUploadTalk(rawTitle);
  const split = splitArtistAndTitle(cleaned);
  return split ? { artistHint: split[0], title: split[1] } : { title: cleaned };
}

/** Channel names YouTube generates or labels add to: "Name - Topic" and "NameVEVO". */
export function cleanChannelName(name: string | undefined): string | undefined {
  const cleaned = name?.replace(/\s+-\s+Topic$/i, "").replace(/\s*VEVO$/, "").trim();
  return cleaned || name;
}

/** Drops guest credits. MusicBrainz keeps guests in the artist field, so they only hurt a title search. */
export function withoutGuests(text: string): string {
  const cleaned = text
    .replace(/[([]\s*(?:feat|ft|featuring|with)\b\.?[^)\]]*[)\]]/gi, " ")
    // "20 Ft Tall" is a height, not a guest.
    .replace(/\s(?:feat\.|ft\.|(?<!\d\s)ft|featuring)\s+[^([]*/gi, " ");
  return collapseSpaces(cleaned) || text;
}

export function withoutBrackets(text: string): string {
  return collapseSpaces(text.replace(/\([^()]*\)|\[[^[\]]*\]/g, " ")) || text;
}

/** Lowercase words without accents or punctuation, in any script. */
export function normalizeForMatch(input: string | undefined): string {
  const clean = (text: string): string =>
    collapseSpaces(
      text
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/['’]/g, "")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
    );
  const text = input ?? "";
  // A title that is nothing but brackets or symbols is still a title.
  return clean(withoutBrackets(text)) || clean(text) || text.trim().toLowerCase();
}

/** The share of words two names have in common, 0..1. */
export function similarity(a: string, b: string): number {
  const left = normalizeForMatch(a);
  const right = normalizeForMatch(b);
  if (!left || !right) {
    return 0;
  }
  if (left === right) {
    return 1;
  }

  const leftWords = new Set(left.split(" "));
  const rightWords = new Set(right.split(" "));
  let shared = 0;
  for (const word of leftWords) {
    if (rightWords.has(word)) {
      shared += 1;
    }
  }
  return shared / Math.max(leftWords.size, rightWords.size);
}

/** True when both are the plain song, or both are the same kind of remix, live take and so on. */
export function sameVersion(a: string, b: string): boolean {
  const left = new Set(wordsOf(a.replace(/[()[\]]/g, " ")));
  const right = new Set(wordsOf(b.replace(/[()[\]]/g, " ")));
  return VERSION_WORDS.every((word) => left.has(word) === right.has(word));
}
