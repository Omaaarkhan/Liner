import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ExtractionJobRecord, JobEvent, PreflightReport, QualityMode, Settings } from "@audio-ripper/shared";
import type { RipperBridge } from "../vite-env";
import { isFinished, needsReview } from "./jobs";
import { errorText } from "./text";

export interface Toast {
  id: number;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

const UNDO_WINDOW_MS = 5000;
let lastToastId = 0;

function sortJobs(list: ExtractionJobRecord[]): ExtractionJobRecord[] {
  return [...list].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

/** Adds or replaces a job. The record always carries its whole log, so nothing needs merging. */
function upsert(list: ExtractionJobRecord[], job: ExtractionJobRecord): ExtractionJobRecord[] {
  return sortJobs([job, ...list.filter((item) => item.jobId !== job.jobId)]);
}

/** All app state that comes from the main process, plus the actions that change it. */
export function useRipper(bridge: RipperBridge | undefined) {
  const [jobs, setJobs] = useState<ExtractionJobRecord[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [preflight, setPreflight] = useState<PreflightReport | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [newerVersion, setNewerVersion] = useState<string | undefined>();
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const toastTimer = useRef<number | undefined>(undefined);
  const settingsTimer = useRef<number | undefined>(undefined);

  const showToast = useCallback((message: string, action?: { label: string; run: () => void }) => {
    window.clearTimeout(toastTimer.current);
    lastToastId += 1;
    const next: Toast = { id: lastToastId, message, actionLabel: action?.label, onAction: action?.run };
    setToast(next);
    toastTimer.current = window.setTimeout(() => setToast((current) => (current?.id === next.id ? null : current)), UNDO_WINDOW_MS);
  }, []);

  const dismissToast = useCallback(() => setToast(null), []);

  useEffect(() => {
    if (!bridge) {
      return undefined;
    }
    let disposed = false;
    let unsubscribe: (() => void) | undefined;

    const handleEvent = (event: JobEvent): void => {
      if (event.type === "job-status") {
        setJobs((current) => upsert(current, event.job));
      } else if (event.type === "job-log") {
        setJobs((current) =>
          current.map((job) => (job.jobId === event.jobId ? { ...job, logs: [...job.logs, ...event.lines].slice(-250) } : job))
        );
      } else if (event.type === "job-progress") {
        setJobs((current) => current.map((job) => (job.jobId === event.jobId ? { ...job, progress: event.progress } : job)));
      }
    };

    void bridge.subscribeJobEvents(handleEvent).then((handler) => {
      if (disposed) {
        handler();
      } else {
        unsubscribe = handler;
      }
    });
    const onLoadError = (error: unknown): void => showToast(errorText(error, "Something didn't load. Quit Liner and open it again."));
    bridge.listJobs().then((list) => !disposed && setJobs(sortJobs(list)), onLoadError);
    bridge.getSettings().then((loaded) => !disposed && setSettings(loaded), onLoadError);
    bridge.preflight().then((report) => !disposed && setPreflight(report), onLoadError);
    bridge.appInfo().then((info) => !disposed && setNewerVersion(info.newerVersion), onLoadError);
    const offUpdate = bridge.onUpdateAvailable(setNewerVersion);

    return () => {
      disposed = true;
      unsubscribe?.();
      offUpdate();
    };
  }, [bridge, showToast]);

  const visibleJobs = useMemo(() => jobs.filter((job) => !hidden.has(job.jobId)), [jobs, hidden]);

  const startDownload = useCallback(
    async (url: string, qualityMode: QualityMode, trim = false): Promise<ExtractionJobRecord | undefined> => {
      if (!bridge || !settings) {
        return undefined;
      }
      try {
        const job = await bridge.createJob({
          url,
          outputRoot: settings.outputRoot,
          qualityMode,
          embedArtwork: settings.embedArtwork,
          downloadSpeedProfile: settings.downloadSpeedProfile,
          trim
        });
        setJobs((current) => upsert(current, job));
        return job;
      } catch (error) {
        showToast(errorText(error, "Could not start the download."));
        return undefined;
      }
    },
    [bridge, settings, showToast]
  );

  /** Settings save on their own, shortly after the last change. */
  const changeSettings = useCallback(
    (patch: Partial<Settings>) => {
      setSettings((current) => {
        if (!current) {
          return current;
        }
        const next = { ...current, ...patch };
        window.clearTimeout(settingsTimer.current);
        settingsTimer.current = window.setTimeout(() => {
          void bridge?.updateSettings(next).catch(() => showToast("Settings could not be saved."));
        }, 300);
        return next;
      });
    },
    [bridge, showToast]
  );

  const unhide = useCallback((ids: string[]) => {
    setHidden((current) => {
      const next = new Set(current);
      for (const id of ids) {
        next.delete(id);
      }
      return next;
    });
  }, []);

  /** Hides jobs right away and removes them for real unless the user presses Undo. */
  const removeWithUndo = useCallback(
    (ids: string[], message: string, commit: () => Promise<ExtractionJobRecord[]>) => {
      setHidden((current) => new Set([...current, ...ids]));
      const timer = window.setTimeout(() => {
        commit()
          .then((list) => setJobs(sortJobs(list)))
          .catch((error: unknown) => showToast(errorText(error, "That could not be removed.")))
          .finally(() => unhide(ids));
      }, UNDO_WINDOW_MS);
      showToast(message, {
        label: "Undo",
        run: () => {
          window.clearTimeout(timer);
          unhide(ids);
          setToast(null);
        }
      });
    },
    [showToast, unhide]
  );

  const removeJob = useCallback(
    (job: ExtractionJobRecord) => {
      if (!bridge) {
        return;
      }
      let message = "Removed from the list.";
      if (job.outputPath) {
        message = "Removed from the list. The file stays on disk.";
      } else if (needsReview(job)) {
        message = "Download discarded. It wasn't saved to your library yet.";
      }
      removeWithUndo([job.jobId], message, () => bridge.deleteJob(job.jobId));
    },
    [bridge, removeWithUndo]
  );

  /** Clears the finished jobs among these, which are the ones on screen. */
  const clearFinished = useCallback(
    (shown: ExtractionJobRecord[]) => {
      const ids: string[] = [];
      for (const job of shown) {
        if (isFinished(job)) {
          ids.push(job.jobId);
        }
      }
      if (!bridge || ids.length === 0) {
        return;
      }
      const count = ids.length === 1 ? "1 download" : `${ids.length} downloads`;
      removeWithUndo(ids, `Cleared ${count} from the list. Saved files stay on disk.`, () => bridge.clearFinished(ids));
    },
    [bridge, removeWithUndo]
  );

  /** Drops a job without asking, because a new try has taken its place. */
  const replaceJob = useCallback(
    async (jobId: string) => {
      if (bridge) {
        setJobs(sortJobs(await bridge.deleteJob(jobId)));
      }
    },
    [bridge]
  );

  const refreshPreflight = useCallback(
    async (force = false) => {
      if (bridge) {
        setPreflight(await bridge.preflight(force));
      }
    },
    [bridge]
  );

  return {
    jobs: visibleJobs,
    settings,
    preflight,
    toast,
    showToast,
    dismissToast,
    startDownload,
    changeSettings,
    removeJob,
    clearFinished,
    replaceJob,
    refreshPreflight,
    newerVersion
  };
}
