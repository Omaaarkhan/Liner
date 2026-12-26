import os from "node:os";
import path from "node:path";
import type { DownloadSpeedProfile, QualityMode, Settings, ThemePreference } from "@audio-ripper/shared";
import { readJsonFile, writeJsonFile } from "./json-file.js";

export const DEFAULT_SETTINGS: Settings = {
  outputRoot: path.join(os.homedir(), "Music", "Liner"),
  qualityMode: "source_fidelity",
  embedArtwork: true,
  downloadSpeedProfile: "balanced",
  metadataAutoSelectThreshold: 0.86,
  filenameTemplate: "{trackNumber:02} - {title}",
  theme: "system"
};

export const QUALITY_MODES: QualityMode[] = ["source_fidelity", "mp3_320_export", "video_mp4"];
export const SPEED_PROFILES: DownloadSpeedProfile[] = ["safe", "balanced", "aggressive"];
const THEMES: ThemePreference[] = ["system", "light", "dark"];

function oneOf<T extends string>(value: unknown, allowed: T[], fallback: T): T {
  return allowed.find((item) => item === value) ?? fallback;
}

/** Fills in defaults and replaces values that make no sense, one setting at a time. */
export function normalizeSettings(input: unknown): Settings {
  const raw = (input && typeof input === "object" ? input : {}) as Partial<Record<keyof Settings, unknown>>;
  const threshold = raw.metadataAutoSelectThreshold;

  return {
    outputRoot: typeof raw.outputRoot === "string" && path.isAbsolute(raw.outputRoot) ? raw.outputRoot : DEFAULT_SETTINGS.outputRoot,
    qualityMode: oneOf(raw.qualityMode, QUALITY_MODES, DEFAULT_SETTINGS.qualityMode),
    embedArtwork: typeof raw.embedArtwork === "boolean" ? raw.embedArtwork : DEFAULT_SETTINGS.embedArtwork,
    downloadSpeedProfile: oneOf(raw.downloadSpeedProfile, SPEED_PROFILES, DEFAULT_SETTINGS.downloadSpeedProfile),
    metadataAutoSelectThreshold:
      typeof threshold === "number" && threshold >= 0 && threshold <= 1 ? threshold : DEFAULT_SETTINGS.metadataAutoSelectThreshold,
    filenameTemplate: typeof raw.filenameTemplate === "string" ? raw.filenameTemplate : DEFAULT_SETTINGS.filenameTemplate,
    theme: oneOf(raw.theme, THEMES, DEFAULT_SETTINGS.theme)
  };
}

export class SettingsStore {
  private readonly filePath: string;
  private writing: Promise<void> = Promise.resolve();

  constructor(baseDir: string) {
    this.filePath = path.join(baseDir, "settings.json");
  }

  async load(): Promise<Settings> {
    return normalizeSettings(await readJsonFile(this.filePath));
  }

  /** Saves run one after another, so two quick changes can't mix in the file. */
  async save(settings: Settings): Promise<void> {
    const write = (): Promise<void> => writeJsonFile(this.filePath, JSON.stringify(settings, null, 2));
    const saved = this.writing.then(write);
    this.writing = saved.catch(() => undefined);
    await saved;
  }

  /** Resolves when no save is still running. */
  async flush(): Promise<void> {
    await this.writing;
  }
}
