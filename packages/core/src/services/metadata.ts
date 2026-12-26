import type {
  MetadataCandidate,
  ResolveCandidatesInput,
  ResolveCandidatesOutput,
  YouTubeVideoInfo
} from "@audio-ripper/shared";
import { UNKNOWN_ALBUM } from "./library.js";
import { cleanChannelName, parseYoutubeTitle, sameVersion, similarity, withoutBrackets, withoutGuests } from "./title.js";

const MUSICBRAINZ_BASE = "https://musicbrainz.org/ws/2";
const COVER_ART_BASE = "https://coverartarchive.org/release";
// MusicBrainz asks clients to identify themselves with a contact URL.
const USER_AGENT = "Liner/0.2.0 ( https://github.com/Omaaarkhan/Liner )";

/** No single lookup may hold a download up for longer than this. */
const REQUEST_TIMEOUT_MS = 8000;
/** MusicBrainz allows one request a second per client; going faster earns a 503. */
const MUSICBRAINZ_INTERVAL_MS = 1100;
const MUSICBRAINZ_ATTEMPTS = 3;
/** When it is busy, wait this long, then twice as long. The search runs during the download, so there is time. */
const MUSICBRAINZ_BUSY_WAIT_MS = 2000;
/** Well-known songs have dozens of live takes that all match, so look past the first few. */
const SEARCH_LIMIT = 25;
/** How many matches the review form offers, the link's own details included. */
const MAX_CANDIDATES = 8;
/** What the link's own details score: when its title names the artist, and when that is only the uploader. */
const LINK_SCORE = 0.55;
const UNSURE_LINK_SCORE = 0.4;
/** Songs that only share the title keep their order, but all rank below the link's own details. */
const OTHER_ARTIST_FACTOR = 0.35;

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
      if (response.status !== 429 && response.status < 500) {
        break;
      }
      // Every search waits, not just this one: more requests would only keep it busy.
      nextMusicBrainzSlot = Math.max(nextMusicBrainzSlot, Date.now() + MUSICBRAINZ_BUSY_WAIT_MS * (attempt + 1));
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

interface ArtistCredit {
  name?: string;
  artist?: {
    name?: string;
    id?: string;
  };
}

interface MusicBrainzRelease {
  id: string;
  title: string;
  status?: string;
  date?: string;
  /** Number of discs. */
  count?: number;
  "artist-credit"?: ArtistCredit[];
  "release-group"?: {
    "primary-type"?: string;
    "secondary-types"?: string[];
  };
  /** Only the disc and track the recording is on. */
  media?: Array<{
    position?: number;
    track?: Array<{ number?: string }>;
  }>;
}

interface MusicBrainzRecording {
  id: string;
  title: string;
  score?: number;
  disambiguation?: string;
  "artist-credit"?: ArtistCredit[];
  releases?: MusicBrainzRelease[];
  isrcs?: string[];
  tags?: Array<{ name?: string }>;
}

interface MusicBrainzSearchResponse {
  recordings?: MusicBrainzRecording[];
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

export interface VideoHints {
  title: string;
  artist?: string;
  /** The first artist's name alone, when the site lists artists separately. */
  mainArtist?: string;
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
    return { title: track, artist, mainArtist: video.artists?.[0]?.trim(), album: video.album?.trim() || undefined, year: video.releaseYear, genre: video.genre, confident: true };
  }

  return {
    title: parsed.title,
    artist: parsed.artistHint || artist || cleanChannelName(video.channel || video.uploader),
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
    score: hints.confident ? LINK_SCORE : UNSURE_LINK_SCORE,
    coverArtUrl: video.thumbnail,
    metadata: {
      title: hints.title,
      artist,
      album: hints.album || UNKNOWN_ALBUM,
      albumArtist: artist,
      year: hints.year,
      genre: hints.genre
    }
  };
}

/** How well one artist name fits a match credited to one or more artists, 0..1. */
function artistSimilarity(name: string, matchArtists: string[]): number {
  const everyone = similarity(name, matchArtists.join(", "));
  // The link often names only the main artist while MusicBrainz lists the guests too.
  const mainArtist = similarity(name, matchArtists[0] ?? "") === 1 ? 0.95 : 0;
  return Math.max(everyone, mainArtist);
}

interface FoundRecordings {
  recordings: MusicBrainzRecording[];
  /** True when nothing turned up for the artist, so these only share the title. */
  anyArtist: boolean;
}

function scoreMusicBrainzMatch(
  input: ResolveCandidatesInput,
  recording: MusicBrainzRecording,
  artists: string[],
  release: RankedRelease | undefined,
  anyArtist: boolean
): number {
  let titleScore = similarity(withoutGuests(input.title), withoutGuests(recording.title));
  if (!sameVersion(input.title, `${recording.title} ${recording.disambiguation ?? ""}`)) {
    // A remix or live take shares its name with the song but is not the song.
    titleScore *= 0.6;
  }

  const names = input.artistCredits ?? (input.artistHint ? [input.artistHint] : []);
  let artistScore = names.length > 0 ? 0 : 0.4;
  for (const name of names) {
    artistScore = Math.max(artistScore, artistSimilarity(name, artists));
  }

  const searchScore = (recording.score ?? 0) / 100;
  // Tags from a compilation or bootleg are rarely wanted, so those wait for the user.
  const releasePenalty = release && !release.isProper ? 0.15 : 0;
  const score = Math.max(0, Math.min(1, titleScore * 0.5 + artistScore * 0.25 + searchScore * 0.25) - releasePenalty);
  // Plenty of songs share a title. Someone else's may be offered, but never picked by itself.
  return anyArtist && artistScore < 0.9 ? score * OTHER_ARTIST_FACTOR : score;
}

interface RankedRelease {
  release: MusicBrainzRelease;
  /** An official album, EP or single, as opposed to a compilation, bootleg and the like. */
  isProper: boolean;
}

function rankRelease(release: MusicBrainzRelease, albumHint: string | undefined): number {
  const group = release["release-group"];
  const typeRanks: Record<string, number> = { Album: 3, EP: 2, Single: 1 };
  let rank = typeRanks[group?.["primary-type"] ?? ""] ?? 0;
  // "Compilation", "Live", "Remix" and so on. A soundtrack can well be a song's own album.
  const isSpecial = group?.["secondary-types"]?.some((type) => type !== "Soundtrack");
  if (isSpecial) {
    rank -= 10;
  }
  if (release.status && release.status !== "Official") {
    rank -= 20;
  }
  if (albumHint && similarity(albumHint, release.title) === 1) {
    rank += 100;
  }
  return rank;
}

/**
 * The release a song's album, year and cover should come from. A hit is on dozens
 * of compilations and MusicBrainz lists them in no useful order, so the album the
 * link names comes first, then official albums, EPs and singles, oldest first.
 */
function pickRelease(releases: MusicBrainzRelease[] | undefined, albumHint: string | undefined): RankedRelease | undefined {
  let best: MusicBrainzRelease | undefined;
  let bestRank = Number.NEGATIVE_INFINITY;

  for (const release of releases ?? []) {
    const rank = rankRelease(release, albumHint);
    const isOlder = (release.date || "9999") < (best?.date || "9999");
    if (rank > bestRank || (rank === bestRank && isOlder)) {
      best = release;
      bestRank = rank;
    }
  }
  return best ? { release: best, isProper: bestRank >= 0 } : undefined;
}

function creditedNames(credits: ArtistCredit[] | undefined): string[] {
  const names: string[] = [];
  for (const credit of credits ?? []) {
    const name = credit.artist?.name || credit.name;
    if (name) {
      names.push(name);
    }
  }
  return names;
}

function toTrackNumber(text: string | undefined): number | undefined {
  // Vinyl sides are numbered "A1", which is no use in a file name.
  return text && /^\d+$/.test(text) ? Number(text) || undefined : undefined;
}

/** The archive answers with http:// addresses, which the window's security policy refuses to show. */
function toHttps(url: string | undefined): string | undefined {
  return url?.replace(/^http:\/\//i, "https://");
}

async function fetchCoverArtUrl(releaseMbid: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const response = await fetchWithTimeout(`${COVER_ART_BASE}/${releaseMbid}`, {}, signal);
    if (!response.ok) {
      return undefined;
    }

    const payload = (await response.json()) as CoverArtResponse;
    const front = payload.images?.find((image) => image.front);
    return toHttps(front?.thumbnails?.large ?? front?.image);
  } catch {
    return undefined;
  }
}

/**
 * Searches for the recording, more loosely each time nothing turns up: with only
 * the first of several artists, then without the bracketed parts of the title, or
 * else without the artist, which may only be the name of the channel.
 */
async function findRecordings(input: ResolveCandidatesInput, signal?: AbortSignal): Promise<FoundRecordings> {
  const title = withoutGuests(input.title);
  const artist = input.artistHint ? withoutGuests(input.artistHint) : undefined;
  const firstArtist = artist?.split(",")[0]?.trim();
  const bareTitle = withoutBrackets(title);

  const search = async (searchTitle: string, searchArtist: string | undefined): Promise<MusicBrainzRecording[]> => {
    const titlePhrase = lucenePhrase(searchTitle);
    const artistPhrase = lucenePhrase(searchArtist ?? "");
    if (!titlePhrase) {
      return [];
    }
    const query = new URLSearchParams({
      query: `recording:"${titlePhrase}"${artistPhrase ? ` AND artist:"${artistPhrase}"` : ""}`,
      fmt: "json",
      limit: String(SEARCH_LIMIT)
    });
    return (await searchMusicBrainz(query, signal)).recordings ?? [];
  };

  let recordings = await search(title, artist);
  if (recordings.length === 0 && firstArtist && firstArtist !== artist) {
    // Usually a list. The whole name went first, for artists with a comma in theirs.
    recordings = await search(title, firstArtist);
  }
  if (recordings.length === 0 && bareTitle !== title) {
    recordings = await search(bareTitle, firstArtist);
  } else if (recordings.length === 0 && artist) {
    return { recordings: await search(title, undefined), anyArtist: true };
  }
  return { recordings, anyArtist: false };
}

interface ScoredRecording {
  recording: MusicBrainzRecording;
  artists: string[];
  release?: MusicBrainzRelease;
  score: number;
}

/** Best matches first; between equals, the one released first. */
function rankRecordings(input: ResolveCandidatesInput, found: FoundRecordings): ScoredRecording[] {
  const scored: ScoredRecording[] = [];
  for (const recording of found.recordings) {
    const artists = creditedNames(recording["artist-credit"]);
    const picked = pickRelease(recording.releases, input.albumHint);
    const score = scoreMusicBrainzMatch(input, recording, artists, picked, found.anyArtist);
    scored.push({ recording, artists, release: picked?.release, score });
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) {
      return b.score - a.score;
    }
    return (a.release?.date || "9999").localeCompare(b.release?.date || "9999");
  });
  return scored;
}

function toCandidate(match: ScoredRecording, coverArtUrl: string | undefined): MetadataCandidate {
  const { recording, artists, release, score } = match;
  const artist = artists.join(", ") || "Unknown Artist";
  const medium = release?.media?.[0];
  const year = Number.parseInt(release?.date?.slice(0, 4) ?? "", 10);

  return {
    source: "musicbrainz",
    score,
    releaseMbid: release?.id,
    coverArtUrl,
    metadata: {
      title: recording.title,
      artist,
      album: release?.title || UNKNOWN_ALBUM,
      albumArtist: creditedNames(release?.["artist-credit"]).join(", ") || artist,
      trackNumber: toTrackNumber(medium?.track?.[0]?.number),
      discNumber: (release?.count ?? 1) > 1 ? medium?.position : undefined,
      year: Number.isFinite(year) ? year : undefined,
      genre: recording.tags?.[0]?.name,
      isrc: recording.isrcs?.[0],
      mbid: recording.id
    }
  };
}

export async function resolveCandidates(input: ResolveCandidatesInput, signal?: AbortSignal): Promise<ResolveCandidatesOutput> {
  const found = await findRecordings(input, signal);
  const matches = rankRecordings(input, found).slice(0, MAX_CANDIDATES);

  // Every match needs its own cover lookup, and each takes about a second, so they
  // all run together. Matches that share a release share one lookup.
  const coverLookups = new Map<string, Promise<string | undefined>>();
  const lookUpCover = (releaseId: string): Promise<string | undefined> => {
    const lookup = coverLookups.get(releaseId) ?? fetchCoverArtUrl(releaseId, signal);
    coverLookups.set(releaseId, lookup);
    return lookup;
  };

  const candidates = await Promise.all(
    matches.map(async (match) => toCandidate(match, match.release ? await lookUpCover(match.release.id) : undefined))
  );
  signal?.throwIfAborted();

  return {
    candidates,
    autoSelected: candidates[0]?.score >= 0.86 ? candidates[0] : undefined
  };
}

export async function resolveCandidatesFromVideo(video: YouTubeVideoInfo, signal?: AbortSignal): Promise<ResolveCandidatesOutput> {
  const hints = videoHints(video);
  const fallback = linkCandidate(video);

  const artistCredits: string[] = [];
  if (hints.artist) {
    artistCredits.push(hints.artist);
  }
  if (hints.mainArtist && hints.mainArtist !== hints.artist) {
    artistCredits.push(hints.mainArtist);
  }

  try {
    const mbCandidates = await resolveCandidates(
      {
        title: hints.title,
        artistHint: hints.mainArtist ?? hints.artist,
        artistCredits: artistCredits.length > 0 ? artistCredits : undefined,
        albumHint: hints.album
      },
      signal
    );

    // The link's own details always stay on offer, however many better matches there are.
    const allCandidates = [fallback, ...mbCandidates.candidates.slice(0, MAX_CANDIDATES - 1)].sort((a, b) => b.score - a.score);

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
