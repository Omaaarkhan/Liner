import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type JSX } from "react";
import type { ExtractionJobRecord, MetadataCandidate, QualityMode, TrimRange } from "@audio-ripper/shared";
import { Inspector } from "./components/Inspector";
import { JobList } from "./components/JobList";
import { SettingsSheet } from "./components/SettingsSheet";
import { Sidebar } from "./components/Sidebar";
import { Toolbar } from "./components/Toolbar";
import { Drafts } from "./lib/drafts";
import { inView, needsReview, type ViewId } from "./lib/jobs";
import { errorText, findLink } from "./lib/text";
import { useRipper } from "./lib/useRipper";

const bridge = window.audioRipper;
const platform = bridge?.platform ?? "darwin";
const isMac = platform === "darwin";
const PASTE_SHORTCUT = isMac ? "⌘⇧V" : "Ctrl+Shift+V";
const REVEAL_LABEL = isMac ? "Show in Finder" : platform === "win32" ? "Show in Explorer" : "Show in folder";

/** Inputs that hold no text, where a paste means the window rather than the control. */
const NON_TEXT_INPUTS = new Set(["radio", "checkbox", "range", "button", "file"]);

function isTypingTarget(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement) {
    return !NON_TEXT_INPUTS.has(target.type);
  }
  return target instanceof HTMLTextAreaElement;
}

/** True for a dragged link or text; files have nothing to download. */
function carriesLink(event: DragEvent): boolean {
  const { types } = event.dataTransfer;
  return !types.includes("Files") && (types.includes("text/uri-list") || types.includes("text/plain"));
}

interface SubmitOptions {
  format?: QualityMode;
  trim?: boolean;
  /** True when the link comes from the toolbar, which is emptied once the download starts. */
  fromToolbar?: boolean;
}

export function App(): JSX.Element {
  const ripper = useRipper(bridge);
  const { jobs, settings, preflight, toast, showToast, dismissToast, startDownload, changeSettings, replaceJob, refreshPreflight } = ripper;
  const [view, setView] = useState<ViewId>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [trim, setTrim] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** True from choosing Paste Link and Download until the download starts. */
  const [pasteRequested, setPasteRequested] = useState(false);
  const [dragging, setDragging] = useState(false);
  const urlInput = useRef<HTMLInputElement>(null);
  /** Dragging something from the app itself must not offer to download it. */
  const draggingFromApp = useRef(false);
  const drafts = useRef(new Drafts()).current;
  const format = settings?.qualityMode ?? "source_fidelity";

  useEffect(() => {
    const { dataset } = document.documentElement;
    dataset.platform = platform;
    if (bridge?.solidSidebar) {
      dataset.solidSidebar = "";
    }
  }, []);

  const visible = useMemo(() => jobs.filter((job) => inView(job, view)), [jobs, view]);
  const selected = useMemo(
    () =>
      visible.find((job) => job.jobId === selectedId) ??
      visible.find(needsReview) ??
      visible[0] ??
      null,
    [visible, selectedId]
  );

  // Hold on to the job on screen. Otherwise another download reaching review would
  // take over the panel while someone is typing in it.
  const shownId = selected?.jobId;
  useEffect(() => {
    if (shownId && shownId !== selectedId) {
      setSelectedId(shownId);
    }
  }, [shownId, selectedId]);

  // If the failed view empties, go back to all downloads.
  useEffect(() => {
    if (view === "failed" && !jobs.some((job) => inView(job, "failed"))) {
      setView("all");
    }
  }, [jobs, view]);

  const submit = useCallback(
    async (text: string, options: SubmitOptions = {}): Promise<boolean> => {
      const link = findLink(text);
      if (!link) {
        showToast("That doesn't look like a link. Copy the address from YouTube or SoundCloud and paste it here.");
        return false;
      }

      const mode = options.format ?? format;
      const running = jobs.find((job) => job.request.url === link && job.request.qualityMode === mode && (inView(job, "active") || needsReview(job)));
      if (running) {
        showToast(needsReview(running) ? "That link is already waiting for you." : "That link is already downloading.");
        setView("all");
        setSelectedId(running.jobId);
        return false;
      }

      const job = await startDownload(link, mode, options.trim ?? trim);
      if (!job) {
        return false;
      }
      if (options.fromToolbar) {
        // Leave anything typed while the download was starting.
        setUrl((current) => (current === text ? "" : current));
      }
      if (selected && needsReview(selected)) {
        // Someone reviewing or trimming stays where they are.
        showToast("Download started. It's in the list.");
      } else {
        setView((current) => (current === "all" || current === "active" ? current : "all"));
        setSelectedId(job.jobId);
      }
      return true;
    },
    [format, trim, jobs, selected, showToast, startDownload]
  );

  const changeFormat = useCallback((mode: QualityMode) => changeSettings({ qualityMode: mode }), [changeSettings]);

  // Paste a link anywhere in the window to fill the link field.
  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      if (isTypingTarget(event.target) || settingsOpen) {
        return;
      }
      const link = findLink(event.clipboardData?.getData("text/plain") ?? "");
      if (link) {
        event.preventDefault();
        setUrl(link);
        urlInput.current?.focus();
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [settingsOpen]);

  // Menu commands from the main process.
  useEffect(() => {
    if (!bridge) {
      return undefined;
    }
    const offSettings = bridge.onOpenSettings(() => setSettingsOpen(true));
    const offPaste = bridge.onPasteAndRip(() => setPasteRequested(true));
    return () => {
      offSettings();
      offPaste();
    };
  }, []);

  // The menu command can open the window, so wait until the settings a download needs have loaded.
  const isReady = settings !== null;
  useEffect(() => {
    if (!bridge || !pasteRequested || !isReady) {
      return;
    }
    setPasteRequested(false);
    void bridge.readClipboard().then((text) => {
      if (findLink(text)) {
        void submit(text);
      } else {
        showToast("Your clipboard doesn't have a link in it.");
      }
    });
  }, [pasteRequested, isReady, submit, showToast]);

  const onDragOver = (event: DragEvent): void => {
    event.preventDefault();
    const accepts = !draggingFromApp.current && !settingsOpen && carriesLink(event);
    event.dataTransfer.dropEffect = accepts ? "copy" : "none";
    setDragging(accepts);
  };

  const onDragLeave = (event: DragEvent): void => {
    // Moving between parts of the window also counts as leaving one of them.
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragging(false);
    }
  };

  const onDrop = (event: DragEvent): void => {
    event.preventDefault();
    setDragging(false);
    void submit(event.dataTransfer.getData("text/uri-list") || event.dataTransfer.getData("text/plain"));
  };

  /** Saves the chosen tags. Returns false when that failed, so the form can stay open. */
  const applyMetadata = useCallback(
    async (job: ExtractionJobRecord, candidate: MetadataCandidate, keepArtwork: boolean): Promise<boolean> => {
      if (!bridge) {
        return false;
      }
      try {
        const saved = await bridge.chooseMetadata({ jobId: job.jobId, candidate, keepArtwork });
        drafts.forget(job.jobId);
        if (saved.status === "completed") {
          showToast(job.status === "completed" ? "Tags updated." : "Saved to your library.");
        }
        return true;
      } catch (error) {
        showToast(errorText(error, "The tags could not be saved."));
        return false;
      }
    },
    [drafts, showToast]
  );

  const loadTrimSource = useCallback((jobId: string) => bridge!.trimSource(jobId), []);

  const applyTrim = useCallback(
    async (job: ExtractionJobRecord, range: TrimRange | undefined) => {
      if (!bridge) {
        return;
      }
      try {
        await bridge.applyTrim({ jobId: job.jobId, range });
        drafts.forget(job.jobId);
      } catch (error) {
        showToast(errorText(error, "The clip could not be saved."));
      }
    },
    [drafts, showToast]
  );

  const reveal = useCallback(
    async (job: ExtractionJobRecord) => {
      if (!bridge || !job.outputPath) {
        return;
      }
      const result = await bridge.showItem(job.outputPath);
      if (!result.ok && result.message) {
        showToast(result.message);
      }
    },
    [showToast]
  );

  const cancelJob = useCallback(
    (job: ExtractionJobRecord) => {
      drafts.forget(job.jobId);
      void bridge?.cancelJob(job.jobId).catch((error: unknown) => showToast(errorText(error, "That could not be cancelled.")));
    },
    [drafts, showToast]
  );

  const retryJob = useCallback(
    async (job: ExtractionJobRecord) => {
      const started = await submit(job.request.url, { format: job.request.qualityMode, trim: Boolean(job.request.trim) });
      if (started) {
        await replaceJob(job.jobId);
      }
    },
    [submit, replaceJob]
  );

  /** Removes a job and moves the selection to its neighbour, so several can go in a row. */
  const { removeJob } = ripper;
  const removeAndSelectNext = useCallback(
    (job: ExtractionJobRecord) => {
      const index = visible.findIndex((item) => item.jobId === job.jobId);
      const neighbour = visible[index + 1] ?? visible[index - 1];
      if (job.jobId === shownId && neighbour) {
        setSelectedId(neighbour.jobId);
      }
      removeJob(job);
    },
    [removeJob, shownId, visible]
  );

  const revealJob = useCallback((job: ExtractionJobRecord) => void reveal(job), [reveal]);

  const outputRoot = settings?.outputRoot;
  const openFolder = useCallback(() => {
    if (!outputRoot) {
      return;
    }
    void bridge?.openFolder(outputRoot).then((result) => {
      if (!result.ok) {
        showToast(result.message ?? "That folder can't be opened.");
      }
    });
  }, [outputRoot, showToast]);
  const openReleases = useCallback(() => void bridge?.openReleases(), []);
  const openSettings = useCallback(() => setSettingsOpen(true), []);

  if (!bridge) {
    return (
      <main className="fatal">
        <h1>The app didn't finish loading</h1>
        <p>Quit and reopen it. If this keeps happening, report it on GitHub with your operating system version.</p>
      </main>
    );
  }

  return (
    <div
      className={`app${dragging ? " is-dragging" : ""}`}
      onDragStart={() => {
        draggingFromApp.current = true;
      }}
      onDragEnd={() => {
        draggingFromApp.current = false;
      }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <Sidebar
        inert={settingsOpen}
        jobs={jobs}
        view={view}
        onViewChange={setView}
        settings={settings}
        preflight={preflight}
        newerVersion={ripper.newerVersion}
        onOpenReleases={openReleases}
        onOpenFolder={openFolder}
        onOpenSettings={openSettings}
      />

      <div className="main" inert={settingsOpen}>
        <div className="titlebar" onDoubleClick={(event) => event.target === event.currentTarget && void bridge.toggleWindowMaximize()}>
          <Toolbar
            ref={urlInput}
            url={url}
            onUrlChange={setUrl}
            format={format}
            onFormatChange={changeFormat}
            trim={trim}
            onTrimChange={setTrim}
            onSubmit={() => void submit(url, { fromToolbar: true })}
            pasteShortcut={isMac ? "⌘V" : "Ctrl+V"}
          />
        </div>
        <div className="content">
          <JobList
            view={view}
            jobs={visible}
            selectedId={selected?.jobId ?? null}
            onSelect={setSelectedId}
            onRemove={removeAndSelectNext}
            onClearFinished={ripper.clearFinished}
            pasteShortcut={PASTE_SHORTCUT}
          />
          <Inspector
            job={selected}
            drafts={drafts}
            threshold={settings?.metadataAutoSelectThreshold ?? 0.86}
            revealLabel={REVEAL_LABEL}
            onApplyMetadata={applyMetadata}
            loadTrimSource={loadTrimSource}
            onApplyTrim={applyTrim}
            onCancel={cancelJob}
            onRetry={retryJob}
            onRemove={removeAndSelectNext}
            onReveal={revealJob}
            onMessage={showToast}
          />
        </div>
      </div>

      {dragging ? <div className="drop-hint">Drop the link to download it</div> : null}

      {toast ? (
        <div className="toast" role="status">
          <span>{toast.message}</span>
          {toast.actionLabel ? (
            <button type="button" className="toast-action" onClick={toast.onAction}>
              {toast.actionLabel}
            </button>
          ) : (
            <button type="button" className="toast-close" onClick={dismissToast} aria-label="Dismiss">
              ×
            </button>
          )}
        </div>
      ) : null}

      {settingsOpen && settings ? (
        <SettingsSheet
          bridge={bridge}
          settings={settings}
          preflight={preflight}
          onChange={changeSettings}
          onRefreshPreflight={refreshPreflight}
          newerVersion={ripper.newerVersion}
          onOpenReleases={openReleases}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}
    </div>
  );
}
