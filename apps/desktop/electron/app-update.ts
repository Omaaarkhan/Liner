import { app } from "electron/main";
import { isNewerVersion } from "@audio-ripper/core";

const LATEST_RELEASE_URL = "https://api.github.com/repos/Omaaarkhan/Liner/releases/latest";
export const RELEASES_PAGE_URL = "https://github.com/Omaaarkhan/Liner/releases/latest";
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * The version of the newest Liner release when it is newer than this one. Installing
 * it is up to the user: updating by itself would need a signed build.
 */
export async function findNewerRelease(): Promise<string | undefined> {
  const response = await fetch(LATEST_RELEASE_URL, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status}.`);
  }
  const release = (await response.json()) as { tag_name?: string };
  const latest = release.tag_name?.replace(/^v/, "");
  return latest && isNewerVersion(latest, app.getVersion()) ? latest : undefined;
}
