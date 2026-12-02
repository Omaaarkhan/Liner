import type {
  MetadataCandidate,
  ResolveCandidatesInput,
  ResolveCandidatesOutput,
  TrackMetadata,
  YouTubeVideoInfo
} from "@audio-ripper/shared";

const MUSICBRAINZ_BASE = "https://musicbrainz.org/ws/2";
const COVER_ART_BASE = "https://coverartarchive.org/release";
// MusicBrainz asks clients to identify themselves with a contact URL.
const USER_AGENT = "Liner/0.2.0 ( https://github.com/Omaaarkhan/Liner )";

/** No single lookup may hold a download up for longer than this. */
const REQUEST_TIMEOUT_MS = 8000;
/** MusicBrainz allows one request a second per client; going faster earns a 503. */
const MUSICBRAINZ_INTERVAL_MS = 1100;
const MUSICBRAINZ_ATTEMPTS = 3;

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** fetch that gives up after REQUEST_TIMEOUT_MS, or sooner if the job is cancelled. */
function fetchWithTimeout(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
}

let nextMusicBrainzSlot = 0;

/** Waits for this client's next turn, so several downloads at once still send one request a second. */
async function musicBrainzTurn(signal?: AbortSignal): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextMusicBrainzSlot);
  nextMusicBrainzSlot = at + MUSICBRAINZ_INTERVAL_MS;
  if (at > now) {
    await delay(at - now, signal);
  }
}

/** Searches MusicBrainz, trying again when it is busy (503), rate limiting (429) or unreachable. */
async function searchMusicBrainz(query: URLSearchParams, signal?: AbortSignal): Promise<MusicBrainzSearchResponse> {
  let failure = "MusicBrainz did not answer";
  for (let attempt = 0; attempt < MUSICBRAINZ_ATTEMPTS; attempt += 1) {
    await musicBrainzTurn(signal);
    try {
      const response = await fetchWithTimeout(
        `${MUSICBRAINZ_BASE}/recording?${query.toString()}`,
        { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } },
        signal
      );
      if (response.ok) {
        return (await response.json()) as MusicBrainzSearchResponse;
      }
      failure = `MusicBrainz answered ${response.status}`;
      if (response.status !== 503 && response.status !== 429 && response.status < 500) {
        break;
      }
    } catch (error: unknown) {
      if (signal?.aborted) {
        throw error;
      }
      failure = "MusicBrainz could not be reached";
    }
  }
  throw new Error(failure);
}

/** Quotes and backslashes would otherwise end the phrase early in a Lucene query. */
function lucenePhrase(text: string): string {
  return text.replace(/[\\"]/g, " ").replace(/\s+/g, " ").trim();
}

interface MusicBrainzSearchResponse {
  recordings?: Array<{
    id: string;
    title: string;
    score?: number;
    "artist-credit"?: Array<{
      name?: string;
      artist?: {
        name?: string;
        id?: string;
      };
    }>;
    releases?: Array<{
      id: string;
      title: string;
      date?: string;
    }>;
    isrcs?: string[];
    tags?: Array<{ name?: string }>;
  }>;
}

interface CoverArtResponse {
  images?: Array<{
    front?: boolean;
    image?: string;
    thumbnails?: {
      large?: string;
      small?: string;
    };
  }>;
}

function normalize(input: string | undefined): string {
  return (input ?? "")
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function similarity(a: string, b: string): number {
  const left = normalize(a);
  const right = normalize(b);
  if (!left || !right) {
    return 0;
  }
  if (left === right) {
    return 1;
  }

  const leftTokens = new Set(left.split(" "));
  const rightTokens = new Set(right.split(" "));
  let overlap = 0;

  leftTokens.forEach((token) => {
    if (rightTokens.has(token)) {
      overlap += 1;
    }
  });

  return overlap / Math.max(leftTokens.size, rightTokens.size);
}

export interface ParsedYoutubeTitle {
  title: string;
  artistHint?: string;
}

export function parseYoutubeTitle(rawTitle: string): ParsedYoutubeTitle {
  const cleaned = rawTitle
    .replace(/\(official.*?\)/gi, "")
    .replace(/\[official.*?\]/gi, "")
    .replace(/\(lyrics?\)/gi, "")
    .replace(/\[lyrics?\]/gi, "")
    .replace(/\(audio\)/gi, "")
    .replace(/\[audio\]/gi, "")
    .trim();

  const separators = [" - ", " – ", " — ", " | ", " : "];
  for (const separator of separators) {
    const idx = cleaned.indexOf(separator);
    if (idx > 0) {
      const artistHint = cleaned.slice(0, idx).trim();
      const title = cleaned.slice(idx + separator.length).trim();
      if (artistHint.length > 1 && title.length > 1) {
        return { title, artistHint };
      }
    }
  }

  return { title: cleaned };
}

export interface VideoHints {
  title: string;
  artist?: string;
  album?: string;
  year?: number;
  genre?: string;
  /** True when the artist is more than a guess from the uploader's name. */
  confident: boolean;
}

/**
 * The best guess at the song from the link alone. SoundCloud and YouTube Music
 * publish the track and artist themselves, which beats parsing the title. The
 * exception is a site that only echoes an "Artist - Title" upload title back as
 * the track name: there the parsed title is the better half.
 */
export function videoHints(video: YouTubeVideoInfo): VideoHints {
  const parsed = parseYoutubeTitle(video.title);
  const track = video.track?.trim();
  const artist = video.artist?.trim();
  const echoesTitle = track !== undefined && track.toLowerCase() === video.title.trim().toLowerCase();

  if (track && artist && !(echoesTitle && parsed.artistHint)) {
    return { title: track, artist, album: video.album?.trim() || undefined, year: video.releaseYear, genre: video.genre, confident: true };
  }

  return {
    title: parsed.title,
    artist: parsed.artistHint || artist || video.channel || video.uploader,
    album: video.album?.trim() || undefined,
    year: video.releaseYear,
    genre: video.genre,
    confident: Boolean(parsed.artistHint)
  };
}

/** Tags built from the link's own details, offered next to the MusicBrainz matches. */
function linkCandidate(video: YouTubeVideoInfo): MetadataCandidate {
  const hints = videoHints(video);
  const artist = hints.artist || "Unknown Artist";

  return {
    source: "youtube",
    score: hints.confident ? 0.55 : 0.4,
    coverArtUrl: video.thumbnail,
    metadata: {
      title: hints.title,
      artist,
      album: hints.album || "Unknown Album",
      albumArtist: artist,
      year: hints.year,
      genre: hints.genre
    }
  };
}

function scoreMusicBrainzMatch(
  input: ResolveCandidatesInput,
  candidateTitle: string,
  candidateArtist: string,
  searchScore: number | undefined
): number {
  const titleScore = similarity(input.title, candidateTitle);
  const artistScore = input.artistHint ? similarity(input.artistHint, candidateArtist) : 0.4;
  const mbScore = (searchScore ?? 0) / 100;

  return Math.min(1, titleScore * 0.5 + artistScore * 0.25 + mbScore * 0.25);
}

async function fetchCoverArtUrl(releaseMbid: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const response = await fetchWithTimeout(`${COVER_ART_BASE}/${releaseMbid}`, {}, signal);
    if (!response.ok) {
      return undefined;
    }

    const payload = (await response.json()) as CoverArtResponse;
    const front = payload.images?.find((image) => image.front);
    return front?.thumbnails?.large ?? front?.image;
  } catch {
    return undefined;
  }
}

export async function resolveCandidates(input: ResolveCandidatesInput, signal?: AbortSignal): Promise<ResolveCandidatesOutput> {
  const artistHint = input.artistHint ? lucenePhrase(input.artistHint) : "";
  const query = new URLSearchParams({
    query: `recording:"${lucenePhrase(input.title)}"${artistHint ? ` AND artist:"${artistHint}"` : ""}`,
    fmt: "json",
    limit: "8"
  });

  const payload = await searchMusicBrainz(query, signal);
  const recordings = payload.recordings ?? [];

  // Every match needs its own cover lookup, and each takes about a second, so they
  // all run together. Matches that share a release share one lookup.
  const coverLookups = new Map<string, Promise<string | undefined>>();
  for (const recording of recordings) {
    const releaseId = recording.releases?.[0]?.id;
    if (releaseId && !coverLookups.has(releaseId)) {
      coverLookups.set(releaseId, fetchCoverArtUrl(releaseId, signal));
    }
  }

  const candidates: MetadataCandidate[] = await Promise.all(
    recordings.map(async (recording): Promise<MetadataCandidate> => {
      const artist =
        recording["artist-credit"]
          ?.map((item) => item.artist?.name || item.name)
          .filter((value): value is string => Boolean(value))
          .join(", ") || "Unknown Artist";

      const release = recording.releases?.[0];
      const score = scoreMusicBrainzMatch(input, recording.title, artist, recording.score);
      const year = release?.date ? Number.parseInt(release.date.slice(0, 4), 10) : undefined;
      const genre = recording.tags?.[0]?.name;
      const coverArtUrl = release?.id ? await coverLookups.get(release.id) : undefined;

      return {
        source: "musicbrainz",
        score,
        releaseMbid: release?.id,
        coverArtUrl,
        metadata: {
          title: recording.title,
          artist,
          album: release?.title || "Unknown Album",
          albumArtist: artist,
          year: Number.isFinite(year) ? year : undefined,
          genre,
          isrc: recording.isrcs?.[0],
          mbid: recording.id
        }
      };
    })
  );
  signal?.throwIfAborted();

  candidates.sort((a, b) => b.score - a.score);

  return {
    candidates,
    autoSelected: candidates[0]?.score >= 0.86 ? candidates[0] : undefined
  };
}

export async function resolveCandidatesFromVideo(video: YouTubeVideoInfo, signal?: AbortSignal): Promise<ResolveCandidatesOutput> {
  const hints = videoHints(video);
  const fallback = linkCandidate(video);

  try {
    const mbCandidates = await resolveCandidates(
      {
        title: hints.title,
        // "A, B" credits rarely match as one phrase; the first name finds the recording.
        artistHint: hints.artist?.split(",")[0]?.trim(),
        albumHint: hints.album
      },
      signal
    );

    const allCandidates = [fallback, ...mbCandidates.candidates].sort((a, b) => b.score - a.score).slice(0, 8);

    return {
      candidates: allCandidates,
      autoSelected: allCandidates[0]?.score >= 0.86 ? allCandidates[0] : undefined
    };
  } catch (error: unknown) {
    if (signal?.aborted) {
      throw error;
    }
    return {
      candidates: [fallback],
      autoSelected: fallback,
      lookupError: error instanceof Error ? error.message : "The tag lookup failed"
    };
  }
}
