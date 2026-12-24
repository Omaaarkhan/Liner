import { createRequire } from "node:module";
import { runCommand } from "@audio-ripper/core";

const require = createRequire(import.meta.url);

/** The same ffmpeg build the app ships with. */
export const FFMPEG = require("ffmpeg-static") as string;

/** Makes a short tone in the format of the output's extension. */
export async function makeTone(outputPath: string, seconds = 4): Promise<void> {
  await runCommand(FFMPEG, ["-y", "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`, outputPath]);
}

/** Makes a small picture in the format of the output's extension. */
export async function makePicture(outputPath: string): Promise<void> {
  await runCommand(FFMPEG, ["-y", "-f", "lavfi", "-i", "color=c=teal:s=64x64", "-frames:v", "1", outputPath]);
}

/** Every tag and stream ffmpeg reports for a file, as it prints them. */
export async function describeMedia(filePath: string): Promise<string> {
  const result = await runCommand(FFMPEG, ["-hide_banner", "-i", filePath, "-f", "null", "-"]);
  return result.stderr.split("Stream mapping:")[0] ?? "";
}

/** How long a file plays, in seconds, measured by playing it through. */
export async function playedSeconds(filePath: string): Promise<number> {
  const result = await runCommand(FFMPEG, ["-hide_banner", "-i", filePath, "-map", "0:a", "-f", "null", "-"]);
  const times = [...result.stderr.matchAll(/time=(\d+):(\d+):([\d.]+)/g)];
  const [, hours, minutes, seconds] = times.at(-1) ?? [];
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}
