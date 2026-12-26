import path from "node:path";
import { CommandExecutionError } from "./process.js";

/** What yt-dlp says when something goes wrong, and what that means to a person. */
const YTDLP_EXPLANATIONS: Array<{ pattern: RegExp; message: string }> = [
  { pattern: /private video|video is private/i, message: "This video is private." },
  { pattern: /confirm your age|age.restricted/i, message: "This video is age-restricted, so it can't be downloaded without signing in." },
  { pattern: /members.only|join this channel/i, message: "This video is only for the channel's members." },
  { pattern: /confirm you.?re not a bot/i, message: "YouTube is asking this connection to prove it isn't a bot. Wait a while, then try again." },
  {
    pattern: /getaddrinfo|failed to resolve|name or service not known|network is unreachable|no route to host|connection refused|timed out/i,
    message: "The site couldn't be reached. Check your internet connection and try again."
  },
  { pattern: /http error 429|too many requests/i, message: "The site is limiting downloads from this connection. Wait a while, then try again." },
  { pattern: /unsupported url|is not a valid url/i, message: "Liner can't download from this link. Use a link to a YouTube video or a SoundCloud track." },
  { pattern: /no space left/i, message: "The disk is full." }
];

/** Failures that trying another way can't fix, because the site itself refuses. */
const PERMANENT_REFUSAL =
  /private video|video is private|confirm your age|members.only|join this channel|video unavailable|has been removed|account.*terminated|copyright|unsupported url|is not a valid url/i;

export function isPermanentRefusal(error: unknown): boolean {
  return error instanceof CommandExecutionError && PERMANENT_REFUSAL.test(error.stderr);
}

function nonEmptyLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function describeCommandError(error: CommandExecutionError): string {
  const lines = nonEmptyLines(error.stderr);
  // yt-dlp prints warnings before the line that says what went wrong.
  const reported = lines.find((line) => line.startsWith("ERROR:"));
  if (reported) {
    for (const { pattern, message } of YTDLP_EXPLANATIONS) {
      if (pattern.test(reported)) {
        return message;
      }
    }
    return reported
      .replace(/^ERROR:\s*(?:\[[^\]]+\]\s*(?:[^\s:]+:\s+)?)?/, "")
      .replace(/;?\s*please report this issue on.*$/i, "");
  }

  // ffmpeg prints the cause last.
  const tool = path.basename(error.command).replace(/\.exe$/i, "");
  const last = lines[lines.length - 1];
  return last ? `${tool} stopped: ${last}` : `${tool} stopped with code ${error.exitCode}.`;
}

const FILE_IN_USE = "The file is open in another app. Close it there and try again.";

/**
 * The error for a saved file that could not be replaced. Windows reports "not
 * permitted" when a player has the file open, which says nothing about the folder.
 */
export function describeReplaceError(error: unknown): unknown {
  const { code } = (error ?? {}) as NodeJS.ErrnoException;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY" ? new Error(FILE_IN_USE) : error;
}

/** The message for a failure, written for the person using the app rather than for a log. */
export function describeError(error: unknown): string {
  if (error instanceof CommandExecutionError) {
    return describeCommandError(error);
  }

  const { code, message } = (error ?? {}) as NodeJS.ErrnoException;
  switch (code) {
    case "EBUSY":
      return FILE_IN_USE;
    case "ENOSPC":
      return "The disk is full.";
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return "Liner isn't allowed to write to the download folder. Choose another folder in Settings.";
    default:
      return message || "Something went wrong.";
  }
}
