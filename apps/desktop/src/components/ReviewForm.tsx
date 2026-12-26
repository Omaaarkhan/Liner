import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import type { ExtractionJobRecord, MetadataCandidate, TrackMetadata } from "@audio-ripper/shared";
import type { ArtworkChoice, Drafts, TagDraft } from "../lib/drafts";
import { sourceLabel } from "../lib/jobs";
import { asFileName } from "../lib/text";
import { ImageIcon } from "./Icons";
import { handleRadioKeys } from "./SegmentedControl";

interface ReviewFormProps {
  job: ExtractionJobRecord;
  /** Where unsaved changes are kept while the form is closed. */
  drafts: Drafts;
  threshold: number;
  mode: "review" | "edit";
  onApply: (candidate: MetadataCandidate, keepArtwork: boolean) => Promise<void>;
  onCancel: () => void;
  onMessage: (message: string) => void;
}

type TextKey = "title" | "artist" | "album" | "albumArtist" | "genre";
type NumberKey = "trackNumber" | "year" | "discNumber";

type FieldDef = { label: string } & ({ key: TextKey; digits?: undefined } | { key: NumberKey; digits: number });

const MAIN_FIELDS: FieldDef[] = [
  { key: "title", label: "Title" },
  { key: "artist", label: "Artist" },
  { key: "album", label: "Album" },
  { key: "trackNumber", label: "Track", digits: 3 },
  { key: "year", label: "Year", digits: 4 }
];

const MORE_FIELDS: FieldDef[] = [
  { key: "albumArtist", label: "Album artist" },
  { key: "discNumber", label: "Disc", digits: 2 },
  { key: "genre", label: "Genre" }
];

const UNKNOWN_ARTIST = "Unknown Artist";
const UNKNOWN_ALBUM = "Unknown Album";
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
/** How many matches show before "Show more". */
const SHORT_LIST = 4;

/** A field's text. The stand-in names for missing tags show as empty. */
function textOf(meta: TrackMetadata | undefined, key: keyof TrackMetadata): string {
  const value = meta?.[key];
  if (value === undefined || value === null || value === UNKNOWN_ALBUM || value === UNKNOWN_ARTIST) {
    return "";
  }
  return String(value);
}

/** The tags exactly as they will be saved, which is also what the preview line shows. */
function finalMetadata(fields: TrackMetadata): TrackMetadata {
  return {
    ...fields,
    title: fields.title.trim(),
    artist: fields.artist.trim() || UNKNOWN_ARTIST,
    album: fields.album.trim() || UNKNOWN_ALBUM,
    albumArtist: fields.albumArtist?.trim() || undefined,
    genre: fields.genre?.trim() || undefined
  };
}

/** Older history entries hold http addresses for covers, which the window refuses to load. */
function httpsUrl(url: string | undefined): string | undefined {
  return url?.replace(/^http:\/\//i, "https://");
}

function albumCoverOf(candidate: MetadataCandidate | undefined): string | undefined {
  return candidate?.source === "musicbrainz" ? httpsUrl(candidate.coverArtUrl) : undefined;
}

function defaultArtwork(job: ExtractionJobRecord, candidate: MetadataCandidate | undefined): ArtworkChoice {
  if (albumCoverOf(candidate)) {
    return "match";
  }
  return job.videoInfo?.thumbnail ? "video" : "none";
}

/** The match a finished song was saved with, or -1 when its tags were typed by hand. */
function savedCandidateIndex(job: ExtractionJobRecord): number {
  const saved = job.selectedMetadata;
  return (job.metadataCandidates ?? []).findIndex(({ metadata }) => {
    if (saved?.mbid || metadata.mbid) {
      return metadata.mbid === saved?.mbid;
    }
    return metadata.title === saved?.title && metadata.album === saved?.album;
  });
}

function initialDraft(job: ExtractionJobRecord, mode: "review" | "edit"): TagDraft {
  if (mode === "edit" && job.selectedMetadata) {
    return { index: savedCandidateIndex(job), fields: { ...job.selectedMetadata }, artwork: "keep" };
  }
  const best = job.metadataCandidates?.[0];
  const fields = best?.metadata ?? { title: job.videoInfo?.title ?? "", artist: "", album: "" };
  return { index: 0, fields: { ...fields }, artwork: defaultArtwork(job, best) };
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("read failed"));
    reader.readAsDataURL(file);
  });
}

/** A cover to choose. Shows a placeholder when there is no picture or it doesn't load. */
function ArtOption({
  label,
  image,
  placeholder,
  checked,
  opensPicker,
  onChoose
}: {
  label: string;
  image?: string;
  placeholder?: string;
  checked: boolean;
  /** Choosing it opens a file dialog, so the arrow keys only move to it. */
  opensPicker?: boolean;
  onChoose: () => void;
}) {
  const [failedImage, setFailedImage] = useState<string | undefined>();
  const showImage = image && image !== failedImage;
  return (
    <button type="button" role="radio" aria-checked={checked} tabIndex={checked ? 0 : -1} data-manual={opensPicker ? "" : undefined} className="art-option" onClick={onChoose}>
      {showImage ? <img src={image} alt="" draggable={false} onError={() => setFailedImage(image)} /> : <span className="art-empty">{placeholder ?? <ImageIcon />}</span>}
      <span>{label}</span>
    </button>
  );
}

/** Says how sure the chosen match is, and why the song is waiting. */
function Confidence({ job, candidate, threshold }: { job: ExtractionJobRecord; candidate: MetadataCandidate; threshold: number }) {
  const percent = Math.round(candidate.score * 100);
  const limit = Math.round(threshold * 100);

  if (candidate.source === "youtube") {
    const lookupProblem = job.warnings.find((warning) => warning.code === "metadata_lookup_failed");
    const hasMatches = job.metadataCandidates?.some((item) => item.source === "musicbrainz");
    const reason = lookupProblem?.message ?? (hasMatches ? "These are the link's own details, not a match." : "MusicBrainz has no match for this song.");
    return (
      <div className="confidence">
        <p>{reason} Check them before saving.</p>
      </div>
    );
  }

  let reason = "";
  if (threshold >= 1) {
    reason = "You asked to review every song.";
  } else if (percent < limit) {
    reason = `You asked to review anything under ${limit}%.`;
  }
  return (
    <div className={`confidence${candidate.score >= threshold ? " is-good" : ""}`}>
      <div className="meter" aria-hidden="true">
        <i style={{ width: `${percent}%` }} />
        <b style={{ left: `${limit}%` }} />
      </div>
      <p>
        {percent}% match. {reason}
      </p>
    </div>
  );
}

/**
 * The review step: compares what the link's title says with the chosen match,
 * lets the user edit the result, and picks the cover art.
 */
export function ReviewForm({ job, drafts, threshold, mode, onApply, onCancel, onMessage }: ReviewFormProps) {
  const candidates = job.metadataCandidates ?? [];
  const [draft, setDraft] = useState<TagDraft>(() => drafts.tags.get(job.jobId) ?? initialDraft(job, mode));
  const { index, fields, artwork, customArt } = draft;
  const candidate = candidates[index];
  // A wrong album artist files the song under the wrong name in most players, so show it when it differs.
  const [showMore, setShowMore] = useState(() => Boolean(fields.albumArtist) && fields.albumArtist !== fields.artist);
  const [showAllMatches, setShowAllMatches] = useState(false);
  const [saving, setSaving] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const isMounted = useRef(true);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  function change(patch: Partial<TagDraft>): void {
    const next = { ...draft, ...patch };
    setDraft(next);
    drafts.tags.set(job.jobId, next);
  }

  /** Picking a match fills in its tags and cover. The user's own picture, or their choice of no cover, stays. */
  function chooseCandidate(nextIndex: number): void {
    const next = candidates[nextIndex];
    if (!next) {
      return;
    }
    const choseNoCover = artwork === "none" && defaultArtwork(job, candidate) !== "none";
    const keepsCover = artwork === "custom" || choseNoCover;
    change({
      index: nextIndex,
      fields: { ...next.metadata },
      artwork: keepsCover ? artwork : defaultArtwork(job, next)
    });
  }

  function updateField(field: FieldDef, value: string): void {
    if (field.digits !== undefined) {
      // "3/12" means track 3 of 12.
      const digits = (value.split("/")[0] ?? "").replace(/\D/g, "").slice(0, field.digits);
      change({ fields: { ...fields, [field.key]: digits ? Number(digits) : undefined } });
      return;
    }
    const next = { ...fields, [field.key]: value };
    if (field.key === "artist" && (!fields.albumArtist || fields.albumArtist === fields.artist)) {
      next.albumArtist = value;
    }
    change({ fields: next });
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) {
      return;
    }
    if (!IMAGE_TYPES.includes(file.type)) {
      onMessage("Choose a JPEG, PNG, WebP or GIF image for the cover.");
      return;
    }
    try {
      change({ customArt: await readAsDataUrl(file), artwork: "custom" });
    } catch {
      onMessage("That image could not be read.");
    }
  }

  const albumCover = albumCoverOf(candidate);
  const thumbnail = job.videoInfo?.thumbnail;
  const metadata = finalMetadata(fields);
  const canSave = !saving && metadata.title.length > 0;

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!canSave) {
      return;
    }
    const coverUrls: Partial<Record<ArtworkChoice, string>> = { match: albumCover, video: thumbnail };
    // The cover row is hidden for jobs made with covers turned off, so those stay as they are.
    const keepArtwork = mode === "edit" && (artwork === "keep" || !job.request.embedArtwork);
    setSaving(true);
    try {
      await onApply(
        {
          source: candidate?.source ?? "youtube",
          score: candidate?.score ?? 1,
          releaseMbid: candidate?.releaseMbid,
          coverArtUrl: coverUrls[artwork],
          coverArtDataUrl: artwork === "custom" ? customArt : undefined,
          metadata
        },
        keepArtwork
      );
    } finally {
      if (isMounted.current) {
        setSaving(false);
      }
    }
  }

  const fromLink = candidates.find((item) => item.source === "youtube")?.metadata;
  const savedExtension = /\.(\w+)$/.exec(job.outputPath ?? "")?.[1];
  const extension = savedExtension ?? (job.request.qualityMode === "mp3_320_export" ? "mp3" : job.videoInfo?.selectedFormat.ext ?? "m4a");
  const trackPrefix = metadata.trackNumber ? `${String(metadata.trackNumber).padStart(2, "0")} - ` : "";
  const songFile = `${trackPrefix}${asFileName(metadata.title, "Untitled")}.${extension}`;
  const destination = `${asFileName(metadata.artist, UNKNOWN_ARTIST)}/${asFileName(metadata.album, UNKNOWN_ALBUM)}/${songFile}`;

  // The link's own details always show, since they are the way out when every match is wrong.
  const shownMatches: number[] = [];
  candidates.forEach((item, position) => {
    if (showAllMatches || position < SHORT_LIST || position === index || item.source === "youtube") {
      shownMatches.push(position);
    }
  });
  const hiddenCount = candidates.length - shownMatches.length;

  const renderMatch = (position: number) => {
    const item = candidates[position];
    if (!item) {
      return null;
    }
    const isLink = item.source === "youtube";
    const album = textOf(item.metadata, "album") || item.metadata.title;
    const year = item.metadata.year ? ` (${item.metadata.year})` : "";
    return (
      <label key={position} className={`candidate${position === index ? " is-on" : ""}`}>
        <input type="radio" name={`candidate-${job.jobId}`} checked={position === index} onChange={() => chooseCandidate(position)} />
        <span className="candidate-text">
          <span>{isLink ? "Use the title from the link" : `${album}${year}`}</span>
          <small>
            {sourceLabel(item, job.videoInfo?.site)}
            {isLink ? "" : `, ${item.metadata.artist} – ${item.metadata.title}`}
          </small>
        </span>
        {isLink ? null : <span className="candidate-score">{Math.round(item.score * 100)}%</span>}
      </label>
    );
  };

  const renderRow = (field: FieldDef) => {
    const before = textOf(fromLink, field.key);
    const after = textOf(fields, field.key);
    return (
      <tr key={field.key} className={before !== after ? "is-changed" : undefined}>
        <th scope="row">{field.label}</th>
        <td className="from-video" title={before}>{before || <span className="none">none</span>}</td>
        <td>
          <input
            id={`field-${field.key}`}
            aria-label={field.label}
            value={after}
            spellCheck={false}
            inputMode={field.digits === undefined ? undefined : "numeric"}
            onChange={(event) => updateField(field, event.target.value)}
          />
        </td>
      </tr>
    );
  };

  return (
    <form className="review" onSubmit={(event) => void save(event)}>
      {mode === "review" && candidate ? <Confidence job={job} candidate={candidate} threshold={threshold} /> : null}

      {candidates.length > 1 ? (
        <fieldset className="candidates">
          <legend>Matches</legend>
          {shownMatches.map(renderMatch)}
          {hiddenCount > 0 ? (
            <button type="button" className="link-button" onClick={() => setShowAllMatches(true)}>
              Show {hiddenCount} more
            </button>
          ) : null}
        </fieldset>
      ) : null}

      <table className="diff">
        <thead>
          <tr>
            <td />
            <th scope="col">From the link</th>
            <th scope="col">Will be saved as</th>
          </tr>
        </thead>
        <tbody>
          {MAIN_FIELDS.map(renderRow)}
          {showMore ? MORE_FIELDS.map(renderRow) : null}
        </tbody>
      </table>
      <button type="button" className="link-button" onClick={() => setShowMore((value) => !value)}>
        {showMore ? "Fewer fields" : "More fields"}
      </button>

      {job.request.embedArtwork ? (
        <div className="artwork">
          <span className="field-label">Cover</span>
          <div className="artwork-options" role="radiogroup" aria-label="Cover art" onKeyDown={handleRadioKeys}>
            {mode === "edit" ? <ArtOption label="Current" placeholder="Keep" checked={artwork === "keep"} onChoose={() => change({ artwork: "keep" })} /> : null}
            {albumCover ? <ArtOption label="Album cover" image={albumCover} checked={artwork === "match"} onChoose={() => change({ artwork: "match" })} /> : null}
            {thumbnail ? <ArtOption label="Thumbnail" image={thumbnail} checked={artwork === "video"} onChoose={() => change({ artwork: "video" })} /> : null}
            <ArtOption
              label={customArt ? "Your image" : "Choose…"}
              image={customArt}
              checked={artwork === "custom"}
              opensPicker
              onChoose={() => (customArt && artwork !== "custom" ? change({ artwork: "custom" }) : fileInput.current?.click())}
            />
            <ArtOption label="No cover" placeholder="None" checked={artwork === "none"} onChoose={() => change({ artwork: "none" })} />
          </div>
          <input ref={fileInput} className="visually-hidden" type="file" accept={IMAGE_TYPES.join(",")} tabIndex={-1} aria-hidden="true" onChange={(event) => void handleFile(event)} />
        </div>
      ) : null}

      <div className="review-foot">
        <p className="destination" title={destination}>
          {metadata.title ? `Saves as ${mode === "edit" ? songFile : destination}` : "Give the song a title to save it."}
        </p>
        <div className="actions">
          <button type="button" className="button" disabled={saving} onClick={onCancel}>
            {mode === "review" ? "Cancel download" : "Cancel"}
          </button>
          <button type="submit" className="button primary" disabled={!canSave}>
            {saving ? "Saving…" : mode === "review" ? "Save to library" : "Save tags"}
          </button>
        </div>
      </div>
    </form>
  );
}
