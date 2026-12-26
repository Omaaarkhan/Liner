import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReadStream, existsSync } from "node:fs";
import { Readable } from "node:stream";
import { mkdir, stat } from "node:fs/promises";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  powerMonitor,
  protocol,
  type BrowserWindowConstructorOptions,
  type MenuItemConstructorOptions
} from "electron/main";
import { shell } from "electron/common";
import { DownloadOrchestrator, removeLeftoverTempDirs, setYtDlpJsRuntime, ytDlpAssetName } from "@audio-ripper/core";
import type {
  ApplyTrimInput,
  ChooseMetadataInput,
  CreateJobInput,
  JobEvent,
  ResolveCandidatesInput,
  Settings,
  ThemePreference
} from "@audio-ripper/shared";
import { findNewerRelease, RELEASES_PAGE_URL } from "./app-update.js";
import { loadWindowState, rememberWindowState } from "./window-state.js";
import { YtDlpTool } from "./ytdlp-tool.js";

// The app is called Liner, but its data folder keeps the original package name so
// existing settings and history carry over (~/Library/Application Support/@audio-ripper/desktop).
app.setName("Liner");
app.setPath("userData", path.join(app.getPath("appData"), "@audio-ripper", "desktop"));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const platformArch = `${process.platform}-${process.arch}`;
const isMac = process.platform === "darwin";
const isWindows = process.platform === "win32";
const ISSUES_URL = "https://github.com/Omaaarkhan/Liner/issues";
/** How often to see whether a daily check is due. The app can stay open for weeks. */
const UPDATE_POLL_MS = 60 * 60 * 1000;
const APP_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Mica, which shows through the sidebar, arrived in this build (Windows 11 22H2). */
const hasMica = isWindows && Number(os.release().split(".")[2]) >= 22621;

function bundledBinRoot(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "bin", platformArch)
    : path.join(__dirname, "..", "vendor", "bin", platformArch);
}

function bundledYtDlpPath(): string {
  return path.join(bundledBinRoot(), "yt-dlp", ytDlpAssetName().executable);
}

/** Points the core at the bundled tools. Environment overrides set by the user win. */
function configureBundledBinaries(): void {
  const ffmpegPath = path.join(bundledBinRoot(), isWindows ? "ffmpeg.exe" : "ffmpeg");
  if (!process.env.YAR_FFMPEG_PATH && existsSync(ffmpegPath)) {
    process.env.YAR_FFMPEG_PATH = ffmpegPath;
  }
  if (!process.env.YAR_YTDLP_PATH && existsSync(bundledYtDlpPath())) {
    process.env.YAR_YTDLP_PATH = bundledYtDlpPath();
  }
}

const usesOwnYtDlp = Boolean(process.env.YAR_YTDLP_PATH);
configureBundledBinaries();

/**
 * The Electron binary to run as plain Node. On macOS that is the helper inside the
 * app bundle ("Liner Helper", or "Electron Helper" in development), because it
 * never shows in the Dock; everywhere else it is the app's own executable.
 */
function nodeCapableBinary(): string {
  if (isMac) {
    const name = `${path.basename(process.execPath)} Helper`;
    const helper = path.join(path.dirname(process.execPath), "..", "Frameworks", `${name}.app`, "Contents", "MacOS", name);
    if (existsSync(helper)) {
      return helper;
    }
  }
  return process.execPath;
}

// yt-dlp needs a JavaScript runtime for YouTube and only finds Deno on the PATH,
// which an app opened from the Finder or Start menu does not have. Electron can
// stand in as Node, so nothing extra is bundled.
setYtDlpJsRuntime({
  name: "node",
  path: nodeCapableBinary(),
  env: { ELECTRON_RUN_AS_NODE: "1" }
});

// The trim editor plays downloads that are still in the temp folder through this scheme.
// It must be registered before the app is ready; stream support lets media elements seek.
const MEDIA_SCHEME = "liner-media";
protocol.registerSchemesAsPrivileged([
  { scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } }
]);

const orchestrator = new DownloadOrchestrator({
  appDataDir: app.getPath("userData")
});
const ytDlp = new YtDlpTool(orchestrator, path.join(app.getPath("userData"), "tools", "yt-dlp"), usesOwnYtDlp);

let mainWindow: BrowserWindow | null = null;
/** Windows (by webContents id) that receive job events. */
const subscribers = new Set<number>();
/** A menu command chosen while there was no window to receive it. */
let pendingCommand: string | undefined;

interface ActionResult {
  ok: boolean;
  message?: string;
}

function getRendererEntryPath(): string {
  return path.join(__dirname, "..", "dist-renderer", "index.html");
}

async function revealItem(targetPath: string): Promise<ActionResult> {
  const normalized = targetPath?.trim();
  if (!normalized) {
    return { ok: false, message: "This download has no file yet." };
  }

  try {
    await stat(normalized);
    shell.showItemInFolder(normalized);
    return { ok: true };
  } catch {
    const parentDir = path.dirname(normalized);
    try {
      await stat(parentDir);
      await shell.openPath(parentDir);
      return { ok: false, message: "The file was moved or renamed, so its folder was opened instead." };
    } catch {
      return { ok: false, message: "The file and its folder no longer exist." };
    }
  }
}

/** Opens the folder downloads go to, making it first if nothing was saved yet. */
async function openFolder(folder: string): Promise<ActionResult> {
  try {
    await mkdir(folder, { recursive: true });
  } catch {
    return { ok: false, message: "That folder can't be opened. If it's on an external drive, check that it's connected." };
  }
  const error = await shell.openPath(folder);
  return error ? { ok: false, message: error } : { ok: true };
}

async function openDownloadFolder(): Promise<void> {
  const result = await openFolder(orchestrator.getSettings().outputRoot);
  if (!result.ok) {
    await showMessage({ type: "warning", message: "The download folder can't be opened", detail: result.message });
  }
}

/** Shows a dialog on the window, or on its own when the window is closed. */
function showMessage(options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  return mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options);
}

// ---------- Trim preview media ----------

const MEDIA_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "audio/webm",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".opus": "audio/ogg",
  ".ogg": "audio/ogg"
};

/**
 * Serves liner-media://<jobId>/ from the file waiting to be trimmed. Only job ids
 * with a pending trim resolve, so the window can't read arbitrary paths. Range
 * requests are answered by hand because media elements need them to seek.
 */
async function serveTrimMedia(request: Request): Promise<Response> {
  const jobId = new URL(request.url).hostname;
  const filePath = orchestrator.getTrimFilePath(jobId);
  if (!filePath) {
    return new Response("Not found", { status: 404 });
  }

  const { size } = await stat(filePath);
  const type = MEDIA_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
  let start = 0;
  let end = size - 1;
  if (range) {
    if (range[1]) {
      start = Number(range[1]);
      end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    } else if (range[2]) {
      start = Math.max(0, size - Number(range[2]));
    }
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    }
  }

  const body = Readable.toWeb(createReadStream(filePath, { start, end })) as ReadableStream<Uint8Array>;
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      "Content-Type": type,
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {})
    }
  });
}

// ---------- Updates ----------

/** The newest Liner version, when it is newer than this one. */
let newerVersion: string | undefined;
let lastAppCheck = 0;

async function checkForAppUpdate(): Promise<void> {
  newerVersion = await findNewerRelease();
  lastAppCheck = Date.now();
  if (newerVersion) {
    mainWindow?.webContents.send("app:update-available", newerVersion);
  }
}

/** Runs the daily checks that are due. Being offline is fine: the next round tries again. */
async function runDueChecks(): Promise<void> {
  await ytDlp.updateIfStale().catch((error: unknown) => console.error("yt-dlp update check failed", error));
  // A development build has no meaningful version to compare.
  if (app.isPackaged && Date.now() - lastAppCheck >= APP_UPDATE_INTERVAL_MS) {
    await checkForAppUpdate().catch(() => undefined);
  }
}

/** "Check for Updates…" in the menu, which always answers. */
async function checkForAppUpdateNow(): Promise<void> {
  try {
    await checkForAppUpdate();
  } catch {
    await showMessage({ type: "warning", message: "Couldn't check for updates", detail: "GitHub couldn't be reached. Check your internet connection and try again." });
    return;
  }
  if (!newerVersion) {
    await showMessage({ type: "info", message: "You're up to date", detail: `Liner ${app.getVersion()} is the newest version.` });
    return;
  }
  const { response } = await showMessage({
    type: "info",
    message: `Liner ${newerVersion} is available`,
    detail: `You have ${app.getVersion()}. Download the new version from GitHub and install it over this one. Your settings and history stay.`,
    buttons: ["Open Download Page", "Later"],
    defaultId: 0,
    cancelId: 1
  });
  if (response === 0) {
    await shell.openExternal(RELEASES_PAGE_URL);
  }
}

// ---------- Window ----------

function overlayColors(): { color: string; symbolColor: string } {
  return nativeTheme.shouldUseDarkColors
    ? { color: "#00000000", symbolColor: "#e8e8ea" }
    : { color: "#00000000", symbolColor: "#1d1d1f" };
}

/** Behind the page while it loads, and behind the sidebar where the system has no see-through material. */
function solidBackground(): string {
  return nativeTheme.shouldUseDarkColors ? "#28282c" : "#f1f1f3";
}

function windowChrome(): BrowserWindowConstructorOptions {
  if (isMac) {
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 18, y: 20 },
      vibrancy: "sidebar",
      visualEffectState: "followWindow",
      backgroundColor: "#00000000"
    };
  }
  if (isWindows) {
    return {
      titleBarStyle: "hidden",
      titleBarOverlay: { ...overlayColors(), height: 52 },
      ...(hasMica ? { backgroundMaterial: "mica" as const } : { backgroundColor: solidBackground() })
    };
  }
  return { backgroundColor: solidBackground() };
}

async function createMainWindow(): Promise<void> {
  const state = await loadWindowState();
  if (mainWindow) {
    return;
  }

  const window = new BrowserWindow({
    ...state.bounds,
    minWidth: 900,
    minHeight: 560,
    show: false,
    ...windowChrome(),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Tells the page whether the sidebar may be see-through.
      additionalArguments: isMac || hasMica ? [] : ["--solid-sidebar"]
    }
  });
  mainWindow = window;

  window.once("ready-to-show", () => {
    if (state.maximized) {
      window.maximize();
    }
    window.show();
  });
  rememberWindowState(window);

  // On Windows and Linux closing the window quits the app, so ask before it is gone.
  window.on("close", (event) => {
    if (!isMac && !quitConfirmed && orchestrator.countUnfinished() > 0) {
      event.preventDefault();
      void askToQuit();
    }
  });
  window.on("closed", () => {
    mainWindow = null;
  });

  const contents = window.webContents;
  contents.on("preload-error", (_event, preloadPath, error) => {
    console.error("Preload failed", { preloadPath, error: error?.message ?? String(error) });
  });

  contents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  // Links dropped on the window should become downloads, not navigate away.
  contents.on("will-navigate", (event) => event.preventDefault());

  contents.on("context-menu", (_event, { isEditable, editFlags, selectionText }) => {
    const items: MenuItemConstructorOptions[] = [];
    if (isEditable) {
      items.push(
        { role: "cut", enabled: editFlags.canCut },
        { role: "copy", enabled: editFlags.canCopy },
        { role: "paste", enabled: editFlags.canPaste },
        { type: "separator" },
        { role: "selectAll", enabled: editFlags.canSelectAll }
      );
    } else if (selectionText.trim()) {
      items.push({ role: "copy" });
    }
    if (items.length > 0) {
      Menu.buildFromTemplate(items).popup({ window });
    }
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    await window.loadURL(devUrl);
  } else {
    await window.loadFile(getRendererEntryPath());
  }
}

/** Brings the window to the front, opening it again if it was closed. */
function showMainWindow(): void {
  if (!mainWindow) {
    createMainWindow().catch((error: unknown) => console.error("The window could not be opened", error));
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function applyTheme(theme: ThemePreference | undefined): void {
  nativeTheme.themeSource = theme ?? "system";
}

/** Passes a menu command to the page, waiting for the page to load if the window was closed. */
function sendCommand(channel: string): void {
  if (mainWindow && subscribers.has(mainWindow.webContents.id)) {
    mainWindow.webContents.send(channel);
  } else {
    pendingCommand = channel;
  }
  showMainWindow();
}

function buildMenu(): void {
  const settingsItem: MenuItemConstructorOptions = {
    label: isMac ? "Settings…" : "Settings",
    accelerator: "CmdOrCtrl+,",
    click: () => sendCommand("app:open-settings")
  };
  const updateItem: MenuItemConstructorOptions = {
    label: "Check for Updates…",
    click: () => void checkForAppUpdateNow()
  };
  const openFolderItem: MenuItemConstructorOptions = {
    label: "Open Download Folder",
    accelerator: "CmdOrCtrl+Shift+O",
    click: () => void openDownloadFolder()
  };

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [{
          label: app.name,
          submenu: [
            { role: "about" },
            updateItem,
            { type: "separator" },
            settingsItem,
            { type: "separator" },
            { role: "services" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit" }
          ]
        } satisfies MenuItemConstructorOptions]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "Paste Link and Download",
          accelerator: "CmdOrCtrl+Shift+V",
          click: () => sendCommand("app:paste-and-rip")
        },
        openFolderItem,
        ...(isMac ? [] : [{ type: "separator" } as const, settingsItem, { type: "separator" } as const, { role: "quit" } as const])
      ]
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" }
      ]
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        ...(isMac ? [] : [updateItem]),
        { label: "Report an Issue", click: () => void shell.openExternal(ISSUES_URL) }
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- IPC ----------

function bindIpc(): void {
  ipcMain.handle("system:preflight", async (_event, force?: boolean) => orchestrator.getPreflight(Boolean(force)));
  ipcMain.handle("system:updateYtDlp", async () => ytDlp.update());
  ipcMain.handle("system:showItem", async (_event, targetPath: string) => revealItem(targetPath));
  ipcMain.handle("system:openFolder", async (_event, folder: string) => openFolder(folder));
  ipcMain.handle("system:chooseFolder", async (event, current?: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: "Choose where downloads are saved",
      defaultPath: current,
      properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled ? undefined : result.filePaths[0];
  });
  ipcMain.handle("system:readClipboard", async () => (await clipboard.readText()).trim());
  ipcMain.handle("app:info", async () => ({ version: app.getVersion(), platform: process.platform, newerVersion }));
  ipcMain.handle("app:openReleases", async () => shell.openExternal(RELEASES_PAGE_URL));

  ipcMain.handle("job:create", async (_event, payload: CreateJobInput) => orchestrator.createJob(payload));
  ipcMain.handle("job:list", async () => orchestrator.listJobs());
  ipcMain.handle("job:cancel", async (_event, jobId: string) => orchestrator.cancelJob(jobId));
  ipcMain.handle("job:delete", async (_event, jobId: string) => {
    await orchestrator.deleteJob(jobId);
    return orchestrator.listJobs();
  });
  ipcMain.handle("job:trimSource", async (_event, jobId: string) => orchestrator.getTrimSource(jobId));
  ipcMain.handle("job:applyTrim", async (_event, payload: ApplyTrimInput) => orchestrator.applyTrim(payload));
  ipcMain.handle("job:clearFinished", async (_event, jobIds: string[]) => {
    await orchestrator.clearFinished(jobIds);
    return orchestrator.listJobs();
  });
  ipcMain.handle("job:clearHistory", async () => {
    await orchestrator.clearHistory();
    return orchestrator.listJobs();
  });

  ipcMain.handle("metadata:resolveCandidates", async (_event, payload: ResolveCandidatesInput) =>
    orchestrator.resolveMetadataCandidates(payload)
  );
  ipcMain.handle("metadata:chooseCandidate", async (_event, payload: ChooseMetadataInput) =>
    orchestrator.chooseMetadata(payload)
  );

  ipcMain.handle("settings:get", async () => orchestrator.getSettings());
  ipcMain.handle("settings:update", async (_event, payload: Settings) => {
    await orchestrator.updateSettings(payload);
    const saved = orchestrator.getSettings();
    applyTheme(saved.theme);
    return saved;
  });

  ipcMain.handle("window:toggleMaximize", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) {
      return false;
    }
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return win.isMaximized();
  });

  // The page subscribes once its listeners are in place, and again after a reload.
  ipcMain.handle("job:subscribeStatus", async (event) => {
    const { sender } = event;
    if (!subscribers.has(sender.id)) {
      const senderId = sender.id;
      const handler = (jobEvent: JobEvent): void => {
        if (!sender.isDestroyed()) {
          sender.send("job:event", jobEvent);
        }
      };
      subscribers.add(senderId);
      orchestrator.on("event", handler);
      sender.once("destroyed", () => {
        orchestrator.off("event", handler);
        subscribers.delete(senderId);
      });
    }

    if (pendingCommand) {
      sender.send(pendingCommand);
      pendingCommand = undefined;
    }
    return true;
  });
}

// ---------- Quitting ----------

let quitConfirmed = false;
let askingToQuit = false;
let shutDown = false;

/** Quitting throws away downloads that aren't saved yet, so check first. */
async function askToQuit(): Promise<void> {
  if (askingToQuit) {
    return;
  }
  askingToQuit = true;
  const count = orchestrator.countUnfinished();
  const { response } = await showMessage({
    type: "question",
    message: count === 1 ? "One download isn't finished" : `${count} downloads aren't finished`,
    detail: "If you quit now they stop, including any that are waiting for you to review or trim. You can start them again from the list later.",
    buttons: ["Quit", "Keep Liner Open"],
    defaultId: 1,
    cancelId: 1
  });
  askingToQuit = false;
  if (response === 0) {
    quitConfirmed = true;
    app.quit();
  }
}

function onBeforeQuit(event: Electron.Event): void {
  const unfinished = orchestrator.countUnfinished();
  if (unfinished > 0 && !quitConfirmed) {
    event.preventDefault();
    void askToQuit();
    return;
  }
  // Holding up a quit also holds up the computer shutting down, so only do it when needed.
  if (shutDown || (unfinished === 0 && !orchestrator.hasUnsavedChanges())) {
    return;
  }
  event.preventDefault();
  quitConfirmed = true;
  mainWindow?.hide();
  void orchestrator.shutdown().finally(() => {
    shutDown = true;
    app.quit();
  });
}

// ---------- Lifecycle ----------

async function start(): Promise<void> {
  // Safe only here: this is the one running copy, and no download has started yet.
  await Promise.all([orchestrator.initialize(), removeLeftoverTempDirs(os.tmpdir())]);
  applyTheme(orchestrator.getSettings().theme);
  protocol.handle(MEDIA_SCHEME, (request) => serveTrimMedia(request));
  bindIpc();
  // From here on a window works. Opening Liner again before that needs nothing: its window is on the way.
  app.on("second-instance", showMainWindow);
  buildMenu();
  await createMainWindow();

  nativeTheme.on("updated", () => {
    if (isWindows) {
      mainWindow?.setTitleBarOverlay({ ...overlayColors(), height: 52 });
    }
    if (!isMac && !hasMica) {
      mainWindow?.setBackgroundColor(solidBackground());
    }
  });
  app.on("activate", () => {
    if (!mainWindow) {
      showMainWindow();
    }
  });

  await ytDlp.start().catch((error: unknown) => console.error("The updated yt-dlp could not be used", error));
  await runDueChecks();
  setInterval(() => void runDueChecks(), UPDATE_POLL_MS);
  powerMonitor.on("resume", () => void runDueChecks());
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("before-quit", onBeforeQuit);
  app.on("window-all-closed", () => {
    if (!isMac) {
      app.quit();
    }
  });

  app.whenReady()
    .then(start)
    .catch((error: unknown) => {
      console.error("Liner could not start", error);
      dialog.showErrorBox("Liner could not start", error instanceof Error ? error.message : String(error));
      app.quit();
    });
}
