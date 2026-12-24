import { memo, useEffect, useRef, useState } from "react";
import type { ExtractionJobRecord, MetadataCandidate, TrimRange, TrimSource } from "@audio-ripper/shared";
import {
  audioSummary,
  displaySubtitle,
  displayTitle,
  fileName,
  formatClock,
  isCancelable,
  isVideo,
  progressLine,
  stageNames,
  statusInfo
} from "../lib/jobs";
import type { Drafts } from "../lib/drafts";
import { ChevronIcon, CopyIcon } from "./Icons";
import { Thumb } from "./JobList";
import { ReviewForm } from "./ReviewForm";
import { TrimEditor } from "./TrimEditor";

interface InspectorProps {
  job: ExtractionJobRecord | null;
  drafts: Drafts;
  threshold: number;
  revealLabel: string;
  /** Resolves to false when the tags could not be saved. */
  onApplyMetadata: (job: ExtractionJobRecord, candidate: MetadataCandidate, keepArtwork: boolean) => Promise<boolean>;
  loadTrimSource: (jobId: string) => Promise<TrimSource>;
  onApplyTrim: (job: ExtractionJobRecord, range: TrimRange | undefined) => Promise<void>;
  onCancel: (job: ExtractionJobRecord) => void;
  onRetry: (job: ExtractionJobRecord) => Promise<void>;
  onRemove: (job: ExtractionJobRecord) => void;
  onReveal: (job: ExtractionJobRecord) => void;
  onMessage: (message: string) => void;
}

function LogDisclosure({ job, onMessage }: { job: ExtractionJobRecord; onMessage: (message: string) => void }) {
  const [open, setOpen] = useState(job.status === "failed");
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      endRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [open, job.logs.length]);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(job.logs.join("\n"));
      onMessage("Log copied.");
    } catch {
      onMessage("The log could not be copied.");
    }
  }

  return (
    <div className="log">
      <div className="log-head">
        <button type="button" className="disclosure" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <ChevronIcon className="disclosure-icon" />
          Log
          <span className="muted">{job.logs.length > 0 ? `${job.logs.length} lines` : "empty"}</span>
        </button>
        {open && job.logs.length > 0 ? (
          <button type="button" className="icon-button" onClick={() => void copy()} title="Copy log">
            <CopyIcon />
            <span className="visually-hidden">Copy log</span>
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="log-lines">
          {job.logs.map((line, index) => (
            <div key={index}>{line}</div>
          ))}
          <div ref={endRef} />
        </div>
      ) : null}
    </div>
  );
}

function Progress({ job }: { job: ExtractionJobRecord }) {
  const status = statusInfo(job);
  const names = stageNames(job);
  const fraction = job.progress?.fraction;
  return (
    <div className="progress-block">
      <ol className="steps">
        {names.map((name, index) => (
          <li key={name} className={index < status.stage ? "is-done" : index === status.stage ? "is-current" : undefined}>
            {name}
          </li>
        ))}
      </ol>
      {status.stage === 1 && fraction !== undefined ? (
        <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
          <i style={{ transform: `scaleX(${fraction})` }} />
        </div>
      ) : (
        <div className="bar is-indeterminate" role="progressbar" aria-label={status.label}>
          <i />
        </div>
      )}
      <p className="muted">{progressLine(job) || `${status.label}…`}</p>
    </div>
  );
}

function Details({ job }: { job: ExtractionJobRecord }) {
  const rows: Array<[string, string]> = [];
  const summary = audioSummary(job);
  if (summary) {
    rows.push([isVideo(job) ? "Format" : "Audio", summary]);
  }
  const meta = job.selectedMetadata;
  if (meta && !isVideo(job)) {
    if (meta.album) rows.push(["Album", meta.album]);
    if (meta.trackNumber) rows.push(["Track", String(meta.trackNumber)]);
    if (meta.year) rows.push(["Year", String(meta.year)]);
    if (meta.genre) rows.push(["Genre", meta.genre]);
  }
  if (job.trimRange) {
    rows.push(["Clip", `${formatClock(job.trimRange.start)} to ${formatClock(job.trimRange.end)}`]);
  }
  if (job.outputPath) {
    rows.push(["File", fileName(job.outputPath)]);
  }
  rows.push(["Added", new Date(job.createdAt).toLocaleString()]);

  return (
    <dl className="details">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd title={value}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function InspectorView({ job, drafts, threshold, revealLabel, onApplyMetadata, loadTrimSource, onApplyTrim, onCancel, onRetry, onRemove, onReveal, onMessage }: InspectorProps) {
  /** The finished job whose tags are being edited. */
  const [editingId, setEditingId] = useState<string | null>(null);

  if (!job) {
    return (
      <aside className="inspector is-empty">
        <p className="muted">Select a download to see its details.</p>
      </aside>
    );
  }

  const status = statusInfo(job);
  const running = status.stage >= 0;
  const reviewing = job.status === "awaiting_user_choice" && !isVideo(job);
  const trimming = job.status === "awaiting_trim";
  const editing = editingId === job.jobId && !isVideo(job) && Boolean(job.outputPath);
  const canEditTags = job.status === "completed" && !isVideo(job) && Boolean(job.outputPath);
  const stopEditing = (): void => {
    drafts.forget(job.jobId);
    setEditingId(null);
  };

  return (
    <aside className="inspector" aria-label="Details">
      <header className="inspector-head">
        <Thumb job={job} size="large" />
        <div className="inspector-title">
          <h2>{displayTitle(job)}</h2>
          <p className="muted">{displaySubtitle(job)}</p>
          {job.videoInfo?.webpageUrl ? (
            <a className="source-link" href={job.videoInfo.webpageUrl} target="_blank" rel="noreferrer" title={job.videoInfo.title}>
              From “{job.videoInfo.title}”
            </a>
          ) : (
            <span className="source-link">{job.request.url}</span>
          )}
        </div>
      </header>

      <div className="inspector-body">
        {running && !editing ? <Progress job={job} /> : null}

        {job.status === "failed" ? (
          <div className="notice tone-bad">
            <strong>This download failed.</strong>
            <p>{job.error ?? "yt-dlp stopped without saying why. The log below has the details."}</p>
          </div>
        ) : null}

        {job.status === "cancelled" && job.error ? (
          <div className="notice">
            <p>{job.error}</p>
          </div>
        ) : null}

        {reviewing && job.error ? (
          <div className="notice tone-bad">
            <strong>The song couldn't be saved.</strong>
            <p>{job.error} The download is still here, so you can try again.</p>
          </div>
        ) : null}

        {trimming ? (
          <TrimEditor
            key={job.jobId}
            job={job}
            drafts={drafts}
            loadSource={loadTrimSource}
            onApply={(range) => onApplyTrim(job, range)}
            onCancel={() => onCancel(job)}
          />
        ) : null}

        {reviewing || editing ? (
          <ReviewForm
            key={`${job.jobId}-${editing ? "edit" : "review"}`}
            job={job}
            drafts={drafts}
            threshold={threshold}
            mode={reviewing ? "review" : "edit"}
            onApply={async (candidate, keepArtwork) => {
              const saved = await onApplyMetadata(job, candidate, keepArtwork);
              if (saved) {
                // Someone may have opened another song's tags meanwhile; leave those open.
                setEditingId((current) => (current === job.jobId ? null : current));
              }
            }}
            onCancel={() => (reviewing ? onCancel(job) : stopEditing())}
            onMessage={onMessage}
          />
        ) : null}

        {!running && !reviewing && !editing && !trimming && job.status !== "failed" ? <Details job={job} /> : null}

        {job.warnings.length > 0 && job.status === "completed" ? (
          <ul className="warnings">
            {job.warnings.map((warning, index) => (
              <li key={`${warning.code}-${index}`}>{warning.message}</li>
            ))}
          </ul>
        ) : null}

        <LogDisclosure key={`${job.jobId}-${job.status === "failed"}`} job={job} onMessage={onMessage} />
      </div>

      {!reviewing && !editing && !trimming ? (
        <footer className="actions">
          {running && isCancelable(job) ? (
            <button type="button" className="button" onClick={() => onCancel(job)}>
              Cancel download
            </button>
          ) : null}
          {!running ? (
            <button type="button" className="button ghost" onClick={() => onRemove(job)}>
              Remove
            </button>
          ) : null}
          {canEditTags ? (
            <button type="button" className="button" onClick={() => setEditingId(job.jobId)}>
              Edit tags
            </button>
          ) : null}
          {job.status === "failed" || job.status === "cancelled" ? (
            <button type="button" className="button primary" onClick={() => void onRetry(job)}>
              Try again
            </button>
          ) : null}
          {job.status === "completed" ? (
            <button type="button" className="button primary" onClick={() => onReveal(job)}>
              {revealLabel}
            </button>
          ) : null}
        </footer>
      ) : null}
    </aside>
  );
}

export const Inspector = memo(InspectorView);
