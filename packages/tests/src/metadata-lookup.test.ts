import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isYouTubeUrl, resolveCandidates, resolveCandidatesFromVideo, videoHints } from "@audio-ripper/core";
import type { YouTubeVideoInfo } from "@audio-ripper/shared";

function video(patch: Partial<YouTubeVideoInfo>): YouTubeVideoInfo {
  return {
    id: "abc",
    title: "Juniper Static - Low Tide Radio (Official Video)",
    uploader: "JuniperStaticVEVO",
    webpageUrl: "https://example.com/watch?v=abc",
    selectedFormat: { formatId: "251", audioQualityScore: 128 },
    ...patch
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function recording(index: number, releaseId: string) {
  return {
    id: `rec-${index}`,
    title: "Low Tide Radio",
    score: 100 - index,
    "artist-credit": [{ name: "Juniper Static" }],
    releases: [{ id: releaseId, title: `Release ${releaseId}`, date: "2019-04-01" }]
  };
}

describe("videoHints", () => {
  it("parses the title when the site publishes no song details", () => {
    expect(videoHints(video({}))).toMatchObject({ title: "Low Tide Radio", artist: "Juniper Static", confident: true });
  });

  it("uses the track and artist the site publishes", () => {
    const hints = videoHints(
      video({ title: "Glasswork", uploader: "fernhollow", track: "Glasswork", artist: "Fern Hollow", album: "Slow Rooms", releaseYear: 2021, genre: "Ambient" })
    );
    expect(hints).toEqual({ title: "Glasswork", artist: "Fern Hollow", album: "Slow Rooms", year: 2021, genre: "Ambient", confident: true });
  });

  it("prefers the parsed title when the site only echoes an 'Artist - Title' upload", () => {
    const title = "Fern Hollow - Glasswork";
    const hints = videoHints(video({ title, track: title, artist: "Some Label" }));
    expect(hints).toMatchObject({ title: "Glasswork", artist: "Fern Hollow" });
  });

  it("falls back to the uploader as a low-confidence artist", () => {
    expect(videoHints(video({ title: "Unstructured song title" }))).toMatchObject({ artist: "JuniperStaticVEVO", confident: false });
  });
});

describe("isYouTubeUrl", () => {
  it("recognises YouTube's hosts and nothing else", () => {
    expect(isYouTubeUrl("https://www.youtube.com/watch?v=abc")).toBe(true);
    expect(isYouTubeUrl("https://youtu.be/abc")).toBe(true);
    expect(isYouTubeUrl("https://music.youtube.com/watch?v=abc")).toBe(true);
    expect(isYouTubeUrl("https://soundcloud.com/fern-hollow/glasswork")).toBe(false);
    expect(isYouTubeUrl("https://notyoutube.com/watch")).toBe(false);
    expect(isYouTubeUrl("not a link")).toBe(false);
  });
});

describe("tag search", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Lets the rate-limit and retry waits pass without the test waiting for them. */
  async function settle<T>(work: Promise<T>): Promise<T> {
    await vi.runAllTimersAsync();
    return work;
  }

  it("looks up covers together and once per release", async () => {
    let coverInFlight = 0;
    let coverPeak = 0;
    const coverRequests: string[] = [];

    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      if (url.includes("musicbrainz.org")) {
        return json({ recordings: [recording(0, "rel-a"), recording(1, "rel-b"), recording(2, "rel-a"), recording(3, "rel-c")] });
      }
      coverRequests.push(url);
      coverInFlight += 1;
      coverPeak = Math.max(coverPeak, coverInFlight);
      await new Promise((resolve) => setTimeout(resolve, 500));
      coverInFlight -= 1;
      return json({ images: [{ front: true, thumbnails: { large: `${url}/front-500.jpg` } }] });
    });

    const result = await settle(resolveCandidates({ title: "Low Tide Radio", artistHint: "Juniper Static" }));

    expect(result.candidates).toHaveLength(4);
    expect(coverRequests).toHaveLength(3);
    expect(coverPeak).toBe(3);
    expect(result.candidates.every((item) => item.coverArtUrl?.endsWith("front-500.jpg"))).toBe(true);
  });

  it("tries again when MusicBrainz is busy", async () => {
    const statuses = [503, 503, 200];
    let searches = 0;
    vi.stubGlobal("fetch", async (input: string | URL) => {
      if (String(input).includes("musicbrainz.org")) {
        const status = statuses[searches] ?? 200;
        searches += 1;
        return status === 200 ? json({ recordings: [recording(0, "rel-a")] }) : json({ error: "busy" }, status);
      }
      return json({}, 404);
    });

    const result = await settle(resolveCandidates({ title: "Low Tide Radio", artistHint: "Juniper Static" }));

    expect(searches).toBe(3);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.coverArtUrl).toBeUndefined();
  });

  it("offers the link's own details and says why when the search keeps failing", async () => {
    vi.stubGlobal("fetch", async () => json({ error: "busy" }, 503));

    const result = await settle(resolveCandidatesFromVideo(video({})));

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({ source: "youtube", metadata: { title: "Low Tide Radio", artist: "Juniper Static" } });
    expect(result.lookupError).toMatch(/503/);
  });

  it("keeps quotes in a title from breaking the search query", async () => {
    let query = "";
    vi.stubGlobal("fetch", async (input: string | URL) => {
      query = new URL(String(input)).searchParams.get("query") ?? "";
      return json({ recordings: [] });
    });

    await settle(resolveCandidates({ title: 'Say "Hello" Again', artistHint: "Fern Hollow" }));

    expect(query).toBe('recording:"Say Hello Again" AND artist:"Fern Hollow"');
  });
});
