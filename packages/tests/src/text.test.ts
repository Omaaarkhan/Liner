import { describe, expect, it } from "vitest";
import { isNewerVersion, sanitizePathSegment } from "@audio-ripper/core";
import { asFileName, errorText, findLink } from "../../../apps/desktop/src/lib/text.js";

describe("findLink", () => {
  it("takes a plain link as it is", () => {
    expect(findLink(" https://www.youtube.com/watch?v=abc123&t=5s ")).toBe("https://www.youtube.com/watch?v=abc123&t=5s");
  });

  it("adds https:// to a known site", () => {
    expect(findLink("youtu.be/abc123")).toBe("https://youtu.be/abc123");
    expect(findLink("music.youtube.com/watch?v=abc123")).toBe("https://music.youtube.com/watch?v=abc123");
  });

  it("finds a link inside a sentence, without the sentence's punctuation", () => {
    expect(findLink("Listen to this (https://soundcloud.com/fern-hollow/glasswork).")).toBe("https://soundcloud.com/fern-hollow/glasswork");
  });

  it("ignores text without a link", () => {
    expect(findLink("Fern Hollow - Glasswork")).toBeUndefined();
    expect(findLink("notyoutube.com/watch?v=abc123")).toBeUndefined();
    expect(findLink("")).toBeUndefined();
  });
});

describe("errorText", () => {
  it("removes the wrapper Electron adds", () => {
    const error = new Error("Error invoking remote method 'metadata:chooseCandidate': Error: The disk is full.");
    expect(errorText(error, "Fallback")).toBe("The disk is full.");
  });

  it("uses the fallback when there is no message", () => {
    expect(errorText("nope", "Fallback")).toBe("Fallback");
  });
});

describe("isNewerVersion", () => {
  it("compares numbers, not text", () => {
    expect(isNewerVersion("0.2.10", "0.2.9")).toBe(true);
    expect(isNewerVersion("0.2.9", "0.2.10")).toBe(false);
    expect(isNewerVersion("0.2.9", "0.2.9")).toBe(false);
  });

  it("puts a test build before its release", () => {
    expect(isNewerVersion("0.2.10", "0.2.10-test.4")).toBe(true);
    expect(isNewerVersion("0.2.9", "0.2.10-test.4")).toBe(false);
  });
});

describe("asFileName", () => {
  it("shows the same name the core writes", () => {
    const titles = ["Glasswork", "Bunny / Clip: One?", "...And  Then", "What?", "A\tB", "???", "Slow Rooms."];
    for (const title of titles) {
      expect(asFileName(title, "Untitled")).toBe(sanitizePathSegment(title, "Untitled"));
    }
  });
});
