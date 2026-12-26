<p align="center"><img src="apps/desktop/build/icon.png" width="128" alt="Liner app icon: a record with a download arrow on its label"></p>

# Liner

A desktop app for macOS and Windows that saves a YouTube video or a SoundCloud track as high-quality audio (or a YouTube video as an MP4), finds the right song tags on MusicBrainz, adds cover art, and files everything into a tidy music folder. The name comes from liner notes: the credits and artwork that come with an album, which is the part Liner fills in for you.

![Liner reviewing a match: the video title on the left, the MusicBrainz tags that will be saved on the right](docs/screenshots/review-light.png)

<details>
<summary>Dark mode and a finished download</summary>

![Liner in dark mode](docs/screenshots/review-dark.png)
![A finished download with its details](docs/screenshots/finished-light.png)

</details>

Screenshots use made-up artists and songs.

## What it does

- **Paste a link and go.** Paste anywhere in the window, drop a link on it, or press ⌘⇧V (Ctrl+Shift+V on Windows) to paste and start in one step.
- **Pick the format per download.** Original (the best audio the site has, untouched; AAC for SoundCloud), MP3 320, or Video (MP4, for links that have video).
- **Live progress.** Each download shows its step (fetch, download, match, tag), size and time left. Three run at a time; any more wait their turn.
- **Tags you can trust.** Matches come from MusicBrainz. When the best match is below your threshold, the download waits in **Needs review**, where you see what the link's title says next to what will be saved, and can fix any field.
- **Cover art.** Album covers from the Cover Art Archive, the video frame or SoundCloud artwork, or your own image.
- **An organised library.** Audio goes to `Artist/Album/NN - Title.ext`, videos to `Videos/Title.mp4`, under a folder you choose.
- **Stays working.** Sites change often, so the app checks for a new yt-dlp once a day, verifies the download and updates it for you. When there is a newer Liner, it shows a link to it in the sidebar.
- **Light and dark**, native window styles on macOS and Windows 11.

Works with YouTube and SoundCloud links. Single videos and tracks only for now: YouTube playlists and channels, and SoundCloud sets, are not supported yet.

## Install

Download the latest `.dmg` (macOS) or `.exe` (Windows) from [Releases](https://github.com/Omaaarkhan/Liner/releases).

The builds are not signed with an Apple Developer ID or a Windows certificate yet, so the first launch needs one extra step:

- **macOS:** drag Liner to Applications and open it. When macOS says it can't verify the app, click **Done**, then go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway** next to Liner. On macOS 14 and earlier you can instead right-click the app and choose **Open**, then **Open** again.
- **macOS, if it says "Liner is damaged and can't be opened":** this comes from the quarantine flag your browser adds to downloads (the first 0.2.1 Mac builds also had an incomplete signature). Clear it in Terminal, then open the app normally:

  ```bash
  xattr -cr /Applications/Liner.app
  ```
- **Windows:** if SmartScreen appears, choose **More info**, then **Run anyway**.

## Build from source

You need Node.js 20 or newer.

```bash
npm install
npm run dev
```

`npm run dev` downloads yt-dlp, prepares ffmpeg, and opens the app with live reload.

| Command | What it does |
| --- | --- |
| `npm run dev` | Run the app in development |
| `npm run dev:ui` | Run only the interface in a browser with sample data (no Electron needed) |
| `npm test` | Run the tests |
| `npm run lint` | Type-check everything |
| `npm run package:mac` | Build a `.dmg` and `.zip` for this Mac's architecture into `apps/desktop/release/` |
| `npm run package:win` | Build a Windows installer (run on Windows) |

Installers for every platform are built by the Release workflow on GitHub Actions (see `.github/workflows/release.yml`): weekly from `main`, or when a `v*` tag is pushed. To try out a branch, run the workflow by hand on it; it builds the installers and attaches them to the run without releasing anything.

Each platform builds on its own OS because the bundled tools are prepared for the machine doing the build. An Intel Mac can also build the Apple Silicon version: `YAR_TARGET_ARCH=arm64 npm run package:mac -w apps/desktop -- --arm64`.

### Using your own yt-dlp or ffmpeg

The app bundles both. To use other copies, set these before launching:

```bash
YAR_FFMPEG_PATH=/path/to/ffmpeg
YAR_YTDLP_PATH=/path/to/yt-dlp
```

## How it works

1. yt-dlp fetches the link's details once and saves them, so the download step doesn't repeat the work.
2. The best audio stream (or video and audio for MP4) downloads with progress reported back to the window.
3. While the file downloads, the song is searched on MusicBrainz, using the track and artist the site publishes or, failing that, the title parsed into artist and title.
4. If the best match clears your threshold it's applied automatically; otherwise the download waits for you.
5. ffmpeg writes the tags and cover art, and the file moves into your library.

Settings and history live in the app's data folder (`~/Library/Application Support/@audio-ripper/desktop` on macOS, `%APPDATA%\@audio-ripper\desktop` on Windows).

## Repository layout

- `apps/desktop`: Electron main process, preload bridge, React interface, packaging config and icons.
- `packages/core`: download pipeline, tag matching, tagging, library placement, history.
- `packages/shared`: shared TypeScript types.
- `packages/tests`: Vitest tests.

See [CONTRIBUTING.md](CONTRIBUTING.md) to get involved.

## License

MIT for this project's code. The bundled yt-dlp and FFmpeg keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Use it responsibly

Only download media you have the right to save. You're responsible for following the terms of service of YouTube, SoundCloud or any other site you download from, and the copyright law where you live. This project is not affiliated with or endorsed by YouTube, Google or SoundCloud.
