import path from "node:path";
import { app, screen, type BrowserWindow, type Rectangle } from "electron/main";
import { readJsonFile, writeJsonFile } from "@audio-ripper/core";

interface WindowState {
  bounds: Rectangle;
  maximized: boolean;
}

const DEFAULT_SIZE = { width: 1180, height: 760 };
const SAVE_DELAY_MS = 500;
/** How much of the window must still be on a screen to put it back where it was. */
const MIN_VISIBLE = 120;

function statePath(): string {
  return path.join(app.getPath("userData"), "window.json");
}

function isOnScreen(bounds: Rectangle): boolean {
  for (const { workArea } of screen.getAllDisplays()) {
    const width = Math.min(bounds.x + bounds.width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x);
    const height = Math.min(bounds.y + bounds.height, workArea.y + workArea.height) - Math.max(bounds.y, workArea.y);
    const titleBarVisible = bounds.y >= workArea.y - 10;
    if (width >= MIN_VISIBLE && height >= MIN_VISIBLE && titleBarVisible) {
      return true;
    }
  }
  return false;
}

function isWindowState(value: unknown): value is WindowState {
  const bounds = (value as Partial<WindowState> | undefined)?.bounds;
  return [bounds?.x, bounds?.y, bounds?.width, bounds?.height].every((number) => Number.isFinite(number));
}

/** Where the window was last time, or the default size when that place is gone. */
export async function loadWindowState(): Promise<{ bounds: Partial<Rectangle>; maximized: boolean }> {
  const saved = await readJsonFile(statePath());
  if (!isWindowState(saved)) {
    return { bounds: DEFAULT_SIZE, maximized: false };
  }
  return {
    bounds: isOnScreen(saved.bounds) ? saved.bounds : DEFAULT_SIZE,
    maximized: saved.maximized === true
  };
}

/** Remembers the window's size and place, shortly after each change. */
export function rememberWindowState(window: BrowserWindow): void {
  let timer: NodeJS.Timeout | undefined;

  const save = (): void => {
    clearTimeout(timer);
    if (window.isDestroyed()) {
      return;
    }
    const state: WindowState = { bounds: window.getNormalBounds(), maximized: window.isMaximized() };
    void writeJsonFile(statePath(), JSON.stringify(state)).catch(() => undefined);
  };
  const saveSoon = (): void => {
    clearTimeout(timer);
    timer = setTimeout(save, SAVE_DELAY_MS);
  };

  window.on("resize", saveSoon);
  window.on("move", saveSoon);
  window.on("close", save);
  window.on("closed", () => clearTimeout(timer));
}
