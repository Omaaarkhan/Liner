import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CommandExecutionError,
  describeError,
  findChecksum,
  HistoryStore,
  moveToFreePath,
  normalizeSettings,
  pruneYtDlpVersions,
  readInstalledYtDlp,
  removeLeftoverTempDirs,
  runCommand,
  sanitizePathSegment,
  SettingsStore
} from "@audio-ripper/core";
import { carryCoverAlong, removeOldCover } from "../../core/src/services/library.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "liner-files-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("sanitizePathSegment", () => {
  it("never makes a name that hides, escapes the library or is refused by a file system", () => {
    expect(sanitizePathSegment("...")).toBe("Unknown");
    expect(sanitizePathSegment("..")).toBe("Unknown");
    expect(sanitizePathSegment(".hidden song")).toBe("hidden song");
    expect(sanitizePathSegment("a/b\\c:d")).toBe("abcd");
    expect(sanitizePathSegment("Wait...")).toBe("Wait");
    expect(sanitizePathSegment("CON")).toBe("_CON");
    expect(sanitizePathSegment("nul.live")).toBe("_nul.live");
    expect(Buffer.byteLength(sanitizePathSegment("夜".repeat(300)))).toBeLessThanOrEqual(200);
  });
});

describe("moveToFreePath", () => {
  it("gives files that arrive together different names", async () => {
    const target = path.join(root, "song.m4a");
    const moves: Array<Promise<string>> = [];
    for (let index = 0; index < 8; index += 1) {
      const source = path.join(root, `source-${index}`);
      await writeFile(source, `song ${index}`);
      moves.push(moveToFreePath(source, target));
    }

    const paths = await Promise.all(moves);
    expect(new Set(paths).size).toBe(8);
    const contents = new Set<string>();
    for (const filePath of paths) {
      contents.add(await readFile(filePath, "utf8"));
    }
    expect(contents.size).toBe(8);
  });

  it("replaces the older copy, also when only the capitals changed", async () => {
    const old = path.join(root, "glasswork.m4a");
    const source = path.join(root, "source");
    await writeFile(old, "old");
    await writeFile(source, "new");

    const moved = await moveToFreePath(source, path.join(root, "Glasswork.m4a"), { replacePath: old });

    expect(await readFile(moved, "utf8")).toBe("new");
    expect(path.basename(moved)).toBe("Glasswork.m4a");
    expect(await readdir(root)).toContain("Glasswork.m4a");
    expect(await readdir(root)).not.toContain("Glasswork (2).m4a");
  });
});

describe("removeLeftoverTempDirs", () => {
  it("removes only the app's own folders", async () => {
    await mkdir(path.join(root, "audio-ripper-abc123"));
    await mkdir(path.join(root, "someone-else"));
    await writeFile(path.join(root, "audio-ripper-notes.txt"), "a file, not a folder");

    await removeLeftoverTempDirs(root);

    expect((await readdir(root)).sort()).toEqual(["audio-ripper-notes.txt", "someone-else"]);
  });
});

describe("settings and history files", () => {
  it("replaces settings that make no sense and keeps the rest", () => {
    const settings = normalizeSettings({ outputRoot: "relative/folder", qualityMode: "flac", theme: "dark", metadataAutoSelectThreshold: 7 });
    expect(path.isAbsolute(settings.outputRoot)).toBe(true);
    expect(settings.qualityMode).toBe("source_fidelity");
    expect(settings.theme).toBe("dark");
    expect(settings.metadataAutoSelectThreshold).toBeLessThanOrEqual(1);
  });

  it("starts with defaults when the file is damaged, and keeps a copy of it", async () => {
    await writeFile(path.join(root, "settings.json"), '{"theme": "da');
    const settings = await new SettingsStore(root).load();
    expect(settings.theme).toBe("system");
    expect(await readFile(path.join(root, "settings.json.bak"), "utf8")).toBe('{"theme": "da');
  });

  it("skips history entries that aren't jobs", async () => {
    await writeFile(path.join(root, "history.json"), JSON.stringify([null, { jobId: "x" }, "text"]));
    expect(await new HistoryStore(root).list()).toEqual([]);
  });
});

describe("yt-dlp copies", () => {
  it("finds a file's hash in the published list", () => {
    const hash = "a".repeat(64);
    const list = `${"b".repeat(64)}  yt-dlp\n${hash}  yt-dlp_macos.zip\n`;
    expect(findChecksum(list, "yt-dlp_macos.zip")).toBe(hash);
    expect(findChecksum(list, "yt-dlp_linux")).toBeUndefined();
  });

  it("keeps the installed copy and removes the others", async () => {
    for (const name of ["2026.01.01", "2026.02.02", "incoming-2026.03.03"]) {
      await mkdir(path.join(root, name));
      await writeFile(path.join(root, name, "yt-dlp"), "");
    }
    const executable = path.join(root, "2026.02.02", "yt-dlp");
    await writeFile(path.join(root, "current.json"), JSON.stringify({ version: "2026.02.02", executable }));

    await pruneYtDlpVersions(root);

    expect((await readdir(root)).sort()).toEqual(["2026.02.02", "current.json"]);
    expect(await readInstalledYtDlp(root)).toEqual({ version: "2026.02.02", executable });
  });
});

describe("runCommand", () => {
  it("keeps characters that arrive in two pieces intact", async () => {
    const script = "const b = Buffer.from('夜\\n'); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 50);";
    const lines: string[] = [];
    const result = await runCommand(process.execPath, ["-e", script], { onStdout: (line) => lines.push(line) });
    expect(result.stdout).toBe("夜\n");
    expect(lines).toEqual(["夜"]);
  });

  it("only settles a cancelled command once the tool has stopped", async () => {
    const controller = new AbortController();
    const marker = path.join(root, "started");
    const script = `require("fs").writeFileSync(${JSON.stringify(marker)}, ""); setInterval(() => {}, 1000);`;
    const running = runCommand(process.execPath, ["-e", script], { signal: controller.signal });
    const outcome = expect(running).rejects.toThrow(/abort/i);
    while (!(await stat(marker).catch(() => undefined))) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    controller.abort();
    await outcome;
  });
});

describe("describeError", () => {
  function ytdlp(stderr: string): CommandExecutionError {
    return new CommandExecutionError("/tools/yt-dlp", [], stderr, 1);
  }

  it("translates common failures and tidies up the rest", () => {
    expect(describeError(ytdlp("WARNING: x\nERROR: [youtube] abc: Sign in to confirm you're not a bot"))).toMatch(/isn't a bot/);
    expect(describeError(ytdlp("ERROR: [youtube] abc: Failed to resolve 'www.youtube.com'"))).toMatch(/internet connection/);
    expect(describeError(ytdlp("ERROR: [soundcloud] abc: Something odd; please report this issue on https://example.com"))).toBe("Something odd");
    expect(describeError(Object.assign(new Error("write"), { code: "ENOSPC" }))).toBe("The disk is full.");
  });
});

describe("covers next to songs", () => {
  const unknown = "Unknown Album";

  async function put(name: string, content: string): Promise<void> {
    await writeFile(path.join(root, name), content);
  }

  function song(name: string, album = unknown): { songPath: string; album: string } {
    return { songPath: path.join(root, name), album };
  }

  it("moves a song's own cover when the song is renamed", async () => {
    await put("Intro.jpg", "intro");
    await carryCoverAlong(song("Intro.webm"), song("Intro Live.webm"));
    expect(await readdir(root)).toEqual(["Intro Live.jpg"]);
  });

  it("copies an album's cover, which the other songs still need", async () => {
    await put("cover.jpg", "album");
    await carryCoverAlong(song("Intro.webm", "Shoreline"), song("Intro.webm"));
    expect((await readdir(root)).sort()).toEqual(["Intro.jpg", "cover.jpg"]);
  });

  it("removes the old cover when the song gets another one or none", async () => {
    await put("Intro.jpg", "old");
    await put("Outro.jpg", "new");
    await removeOldCover(song("Intro.webm"), song("Outro.webm"), true);
    expect(await readdir(root)).toEqual(["Outro.jpg"]);
    await removeOldCover(song("Outro.webm"), song("Outro.webm"), true);
    expect(await readdir(root)).toEqual(["Outro.jpg"]);
    await removeOldCover(song("Outro.webm"), song("Outro.webm"), false);
    expect(await readdir(root)).toEqual([]);
  });
});
