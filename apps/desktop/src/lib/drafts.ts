import type { TrackMetadata, TrimRange } from "@audio-ripper/shared";

export type ArtworkChoice = "keep" | "match" | "video" | "custom" | "none";

/** What the user has changed in a tag form that isn't saved yet. */
export interface TagDraft {
  /** Position of the chosen match, or -1 for the tags the file already has. */
  index: number;
  fields: TrackMetadata;
  artwork: ArtworkChoice;
  customArt?: string;
}

/**
 * Unsaved work per download, so looking at another row (or a new download taking
 * over the panel) never throws away what someone typed.
 */
export class Drafts {
  readonly tags = new Map<string, TagDraft>();
  readonly trims = new Map<string, TrimRange>();

  forget(jobId: string): void {
    this.tags.delete(jobId);
    this.trims.delete(jobId);
  }
}
