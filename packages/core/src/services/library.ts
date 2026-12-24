import { copyFile, rm } from "node:fs/promises";
import path from "node:path";
import type { TrackMetadata } from "@audio-ripper/shared";
import { ensureDir, fileExists, moveFile, moveToFreePath, sanitizePathSegment, withTrackNumber } from "../utils/fs.js";

export const UNKNOWN_ALBUM = "Unknown Album";
const COVER_NAME = "cover.jpg";

export interface LibraryPlacementInput {
  stagedFilePath: string;
  outputRoot: string;
  metadata: TrackMetadata;
  /** The saved file this one is a newer version of; it may keep that file's name. */
  replacePath?: string;
  signal?: AbortSignal;
}

export interface VideoLibraryPlacementInput {
  stagedFilePath: string;
  outputRoot: string;
  title: string;
  signal?: AbortSignal;
}

export async function moveIntoLibrary(input: LibraryPlacementInput): Promise<string> {
  const artist = sanitizePathSegment(input.metadata.artist, "Unknown Artist");
  const album = sanitizePathSegment(input.metadata.album, UNKNOWN_ALBUM);
  const trackBase = withTrackNumber(input.metadata.trackNumber, input.metadata.title || "Untitled");
  const ext = path.extname(input.stagedFilePath);

  const albumDir = path.join(input.outputRoot, artist, album);
  await ensureDir(albumDir);
  return moveToFreePath(input.stagedFilePath, path.join(albumDir, `${trackBase}${ext}`), {
    replacePath: input.replacePath,
    signal: input.signal
  });
}

export async function moveVideoIntoLibrary(input: VideoLibraryPlacementInput): Promise<string> {
  const safeTitle = sanitizePathSegment(input.title, "Untitled Video");
  const ext = path.extname(input.stagedFilePath).toLowerCase() || ".mp4";
  const videoDir = path.join(input.outputRoot, "Videos");
  await ensureDir(videoDir);
  return moveToFreePath(input.stagedFilePath, path.join(videoDir, `${safeTitle}${ext}`), { signal: input.signal });
}

/**
 * Where the cover for a song goes when its file can't hold one. An album shares
 * cover.jpg; songs without an album share a folder but not a cover, so there it
 * is named after the song.
 */
function coverPathFor(songPath: string, album: string): string {
  const folder = path.dirname(songPath);
  if (album && album !== UNKNOWN_ALBUM) {
    return path.join(folder, COVER_NAME);
  }
  return path.join(folder, `${path.basename(songPath, path.extname(songPath))}.jpg`);
}

/** Puts a cover next to a song. An album cover that is already there stays, unless told to replace it. */
export async function placeCover(coverPath: string, songPath: string, album: string, replace = false): Promise<void> {
  const target = coverPathFor(songPath, album);
  if (!replace && (await fileExists(target))) {
    return;
  }
  await moveFile(coverPath, target);
}

interface SavedSong {
  songPath: string;
  album: string;
}

/**
 * Takes the cover along when a song moves because its tags changed. An album's cover
 * is copied, since the other songs still need it; a song's own cover moves with it.
 */
export async function carryCoverAlong(previous: SavedSong, next: SavedSong): Promise<void> {
  const source = coverPathFor(previous.songPath, previous.album);
  const target = coverPathFor(next.songPath, next.album);
  if (source === target || !(await fileExists(source))) {
    return;
  }
  const isOwnCover = path.basename(source) !== COVER_NAME;
  const targetIsAlbumCover = path.basename(target) === COVER_NAME;
  if (targetIsAlbumCover && (await fileExists(target))) {
    // The album already has its cover.
    if (isOwnCover) {
      await rm(source, { force: true });
    }
    return;
  }
  if (isOwnCover) {
    await moveFile(source, target);
  } else {
    await copyFile(source, target);
  }
}

/**
 * Removes a song's own cover after an edit gave it another one or none, unless the
 * new cover is that same file. An album's shared cover always stays.
 */
export async function removeOldCover(previous: SavedSong, next: SavedSong, hasNewCover: boolean): Promise<void> {
  const oldCover = coverPathFor(previous.songPath, previous.album);
  const newCover = coverPathFor(next.songPath, next.album);
  if (path.basename(oldCover) === COVER_NAME || (hasNewCover && oldCover === newCover)) {
    return;
  }
  await rm(oldCover, { force: true });
}
