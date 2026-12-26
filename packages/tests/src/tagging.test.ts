import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyTags } from "@audio-ripper/core";
import { describeMedia, FFMPEG, makePicture, makeTone, playedSeconds } from "./helpers/media.js";

const metadata = { title: "Glasswork", artist: "Fern Hollow", album: "Slow Rooms", trackNumber: 2, year: 2021, genre: "Ambient" };

/** Long enough to notice when ffmpeg stops early, for example after writing the cover. */
const SONG_SECONDS = 20;

async function expectWholeSong(filePath: string): Promise<void> {
  const seconds = await playedSeconds(filePath);
  expect(Math.abs(seconds - SONG_SECONDS)).toBeLessThan(0.2);
}

describe("applyTags", () => {
  let root: string;
  let outputs = 0;

  async function outputDir(): Promise<string> {
    outputs += 1;
    const dir = path.join(root, `out-${outputs}`);
    await mkdir(dir);
    return dir;
  }

  async function dataUrl(name: string): Promise<string> {
    const bytes = await readFile(path.join(root, name));
    return `data:image/${path.extname(name).slice(1)};base64,${bytes.toString("base64")}`;
  }

  beforeAll(async () => {
    vi.stubEnv("YAR_FFMPEG_PATH", FFMPEG);
    root = await mkdtemp(path.join(os.tmpdir(), "liner-tagging-"));
    await Promise.all([
      makeTone(path.join(root, "song.m4a"), SONG_SECONDS),
      makeTone(path.join(root, "song.webm"), SONG_SECONDS),
      makePicture(path.join(root, "cover.png")),
      makePicture(path.join(root, "cover.jpg")),
      makePicture(path.join(root, "cover.gif"))
    ]);
  }, 30_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("writes MP3s with a front cover that Windows and car stereos can read", async () => {
    const result = await applyTags({
      inputPath: path.join(root, "song.m4a"),
      outputDir: await outputDir(),
      metadata,
      qualityMode: "mp3_320_export",
      embedArtwork: true,
      coverArtDataUrl: await dataUrl("cover.png")
    });

    const info = await describeMedia(result.outputPath);
    await expectWholeSong(result.outputPath);
    expect(info).toMatch(/title\s+: Glasswork/);
    expect(info).toMatch(/attached pic/);
    expect(info).toMatch(/Cover \(front\)/);
    expect((await readFile(result.outputPath)).subarray(0, 4)).toEqual(Buffer.from([0x49, 0x44, 0x33, 0x03]));
    expect(result.warnings).toEqual([]);
  });

  it("keeps the whole song whatever kind of picture the cover is", async () => {
    for (const picture of ["cover.png", "cover.gif", "cover.jpg"]) {
      for (const qualityMode of ["mp3_320_export", "source_fidelity"] as const) {
        const result = await applyTags({
          inputPath: path.join(root, "song.m4a"),
          outputDir: await outputDir(),
          metadata,
          qualityMode,
          embedArtwork: true,
          coverArtDataUrl: await dataUrl(picture)
        });
        expect(result.warnings).toEqual([]);
        expect(await describeMedia(result.outputPath)).toMatch(/mjpeg.*attached pic/);
        await expectWholeSong(result.outputPath);
      }
    }
  });

  it("saves the song without a cover when the picture is damaged", async () => {
    const broken = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]).toString("base64");
    for (const picture of [broken, Buffer.from("<html>not found</html>").toString("base64")]) {
      const result = await applyTags({
        inputPath: path.join(root, "song.m4a"),
        outputDir: await outputDir(),
        metadata,
        qualityMode: "mp3_320_export",
        embedArtwork: true,
        coverArtDataUrl: `data:image/jpeg;base64,${picture}`
      });
      await expectWholeSong(result.outputPath);
      expect(await describeMedia(result.outputPath)).toMatch(/title\s+: Glasswork/);
      expect(result.warnings).toHaveLength(1);
    }
  });

  it("clears emptied tags and keeps the cover when a file is edited", async () => {
    const first = await applyTags({
      inputPath: path.join(root, "song.m4a"),
      outputDir: await outputDir(),
      metadata,
      qualityMode: "source_fidelity",
      embedArtwork: true,
      coverArtDataUrl: await dataUrl("cover.jpg")
    });
    const edited = await applyTags({
      inputPath: first.outputPath,
      outputDir: await outputDir(),
      metadata: { title: "Glasswork", artist: "Fern Hollow", album: "Slow Rooms" },
      qualityMode: "source_fidelity",
      embedArtwork: true,
      retag: true,
      keepArtwork: true
    });

    await expectWholeSong(edited.outputPath);
    const info = await describeMedia(edited.outputPath);
    expect(info).toMatch(/attached pic/);
    expect(info).not.toMatch(/genre|date\s+:|track\s+:/);
  });

  it("puts a real JPEG next to songs whose format can't hold a cover", async () => {
    const result = await applyTags({
      inputPath: path.join(root, "song.webm"),
      outputDir: await outputDir(),
      metadata,
      qualityMode: "source_fidelity",
      embedArtwork: true,
      coverArtDataUrl: await dataUrl("cover.png")
    });

    await expectWholeSong(result.outputPath);
    const cover = await readFile(result.sidecarCoverPath ?? "");
    expect(cover.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(await describeMedia(result.outputPath)).toMatch(/title\s+: Glasswork/i);
  });
});
