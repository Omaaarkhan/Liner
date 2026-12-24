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
    expect(videoHints(video({ title: "Unstructured song title" }))).toMatchObject({ artist: "JuniperStatic", confident: false });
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
    const queries: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      queries.push(new URL(String(input)).searchParams.get("query") ?? "");
      return json({ recordings: [] });
    });

    await settle(resolveCandidates({ title: 'Say "Hello" Again', artistHint: "Fern Hollow" }));

    expect(queries[0]).toBe('recording:"Say Hello Again" AND artist:"Fern Hollow"');
    // The artist may only be a channel name, so a search without it follows.
    expect(queries[1]).toBe('recording:"Say Hello Again"');
  });

  /** Answers searches by their query, and remembers the queries. */
  function stubSearches(answers: Record<string, unknown[]>): string[] {
    const queries: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname !== "musicbrainz.org") {
        return json({}, 404);
      }
      const query = url.searchParams.get("query") ?? "";
      queries.push(query);
      return json({ recordings: answers[query] ?? [] });
    });
    return queries;
  }

  it("offers another artist's song of the same name, but never picks it by itself", async () => {
    const other = { ...recording(0, "rel-a"), "artist-credit": [{ name: "The Static" }] };
    stubSearches({ 'recording:"Low Tide Radio"': [other] });

    for (const title of ["The Lanterns - Low Tide Radio", "Low Tide Radio"]) {
      const result = await settle(resolveCandidatesFromVideo(video({ title })));
      expect(result.candidates.map((item) => item.source)).toEqual(["youtube", "musicbrainz"]);
    }
  });

  it("tries the first name when a list of artists finds nothing", async () => {
    const found = { ...recording(0, "rel-a"), "artist-credit": [{ name: "Fern Hollow" }, { name: "Marlowe" }] };
    const queries = stubSearches({ 'recording:"Low Tide Radio" AND artist:"Fern Hollow"': [found] });

    const link = video({ title: "Low Tide Radio", track: "Low Tide Radio", artist: "Fern Hollow, Marlowe", artists: ["Fern Hollow, Marlowe"] });
    const result = await settle(resolveCandidatesFromVideo(link));

    expect(queries).toEqual(['recording:"Low Tide Radio" AND artist:"Fern Hollow, Marlowe"', 'recording:"Low Tide Radio" AND artist:"Fern Hollow"']);
    expect(result.candidates[0]?.score).toBeGreaterThanOrEqual(0.86);
  });

  it("leaves guests out of the search, but not a height in feet", async () => {
    const queries = stubSearches({});
    await settle(resolveCandidates({ title: "Glasswork ft. Marlowe" }));
    await settle(resolveCandidates({ title: "Glasswork ft Marlowe" }));
    await settle(resolveCandidates({ title: "20 Ft Tall" }));
    expect(queries).toEqual(['recording:"Glasswork"', 'recording:"Glasswork"', 'recording:"20 Ft Tall"']);
  });

  /** Answers every search with these recordings and says no release has a cover. */
  function stubRecordings(recordings: unknown[]): void {
    vi.stubGlobal("fetch", async (input: string | URL) =>
      String(input).includes("musicbrainz.org") ? json({ recordings }) : json({}, 404)
    );
  }

  it("takes album, year and track number from the original album, not a compilation", async () => {
    stubRecordings([
      {
        ...recording(0, "unused"),
        releases: [
          { id: "hits", title: "Radio Hits 40", status: "Official", date: "2001", "release-group": { "primary-type": "Album", "secondary-types": ["Compilation"] } },
          { id: "late", title: "Shoreline (Deluxe)", status: "Official", date: "2012", "release-group": { "primary-type": "Album" } },
          {
            id: "first",
            title: "Shoreline",
            status: "Official",
            date: "1998-05-02",
            count: 2,
            "release-group": { "primary-type": "Album" },
            media: [{ position: 2, track: [{ number: "7" }] }]
          }
        ]
      }
    ]);

    const result = await settle(resolveCandidates({ title: "Low Tide Radio", artistHint: "Juniper Static" }));

    expect(result.candidates[0]?.metadata).toMatchObject({ album: "Shoreline", year: 1998, trackNumber: 7, discNumber: 2 });
  });

  it("asks instead of choosing by itself when only a compilation or another version matches", async () => {
    const compilation = {
      ...recording(0, "unused"),
      releases: [{ id: "hits", title: "Radio Hits 40", status: "Official", "release-group": { "primary-type": "Album", "secondary-types": ["Compilation"] } }]
    };
    const live = { ...recording(0, "rel-live"), disambiguation: "live, 2004-06-01: Harbour Hall" };
    const remix = { ...recording(0, "rel-remix"), title: "Low Tide Radio (Night Remix)" };
    stubRecordings([compilation, live, remix]);

    const result = await settle(resolveCandidates({ title: "Low Tide Radio", artistHint: "Juniper Static" }));

    expect(result.candidates).toHaveLength(3);
    for (const candidate of result.candidates) {
      expect(candidate.score).toBeLessThan(0.86);
    }
  });

  it("does not take a similar name for the artist", async () => {
    stubRecordings([{ ...recording(0, "rel-a"), "artist-credit": [{ name: "Marlow" }] }]);

    const result = await settle(resolveCandidatesFromVideo(video({ title: "Low Tide Radio", track: "Low Tide Radio", artist: "Marlow, The Lantern Maker" })));

    expect(result.candidates[0]?.score).toBeLessThan(0.86);
  });

  it("matches accents and other scripts", async () => {
    stubRecordings([{ ...recording(0, "rel-a"), title: "夜の海", "artist-credit": [{ name: "Élodie Marée" }] }]);

    const result = await settle(resolveCandidates({ title: "夜の海", artistHint: "Elodie Maree" }));

    expect(result.candidates[0]?.score).toBeGreaterThanOrEqual(0.86);
  });

  it("always offers the link's own details, and covers over https", async () => {
    const many: unknown[] = [];
    for (let index = 0; index < 20; index += 1) {
      many.push(recording(index, `rel-${index}`));
    }
    vi.stubGlobal("fetch", async (input: string | URL) =>
      String(input).includes("musicbrainz.org")
        ? json({ recordings: many })
        : json({ images: [{ front: true, thumbnails: { large: "http://covers.example/front.jpg" } }] })
    );

    const result = await settle(resolveCandidatesFromVideo(video({})));

    expect(result.candidates).toHaveLength(8);
    expect(result.candidates.some((item) => item.source === "youtube")).toBe(true);
    expect(result.candidates[0]?.coverArtUrl).toBe("https://covers.example/front.jpg");
  });
});
