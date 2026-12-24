// Stands in for yt-dlp in the pipeline tests. What it does depends on the link:
// ".../private" is refused, ".../slow" never finishes, anything else gives a short song.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);

function valueOf(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function describe(url) {
  const id = url.split("/").pop();
  return {
    id,
    title: "Juniper Static - Low Tide Radio (Official Video)",
    uploader: "JuniperStaticVEVO",
    webpage_url: url,
    duration: 4,
    format_id: "140",
    ext: "m4a",
    acodec: "mp4a.40.2",
    vcodec: "none",
    abr: 128,
    formats: [{ format_id: "22", ext: "mp4", acodec: "mp4a.40.2", vcodec: "avc1", tbr: 500 }]
  };
}

if (args.includes("--version")) {
  console.log("2026.01.01");
} else if (args.includes("--dump-single-json")) {
  const url = args[args.length - 1];
  if (url.endsWith("/private")) {
    console.error("WARNING: something unrelated");
    console.error("ERROR: [youtube] private: Private video. Sign in if you've been granted access to this video");
    process.exit(1);
  }
  console.log(JSON.stringify(describe(url)));
} else {
  const { id } = JSON.parse(readFileSync(valueOf("--load-info-json"), "utf8"));
  const video = args.includes("--merge-output-format");
  const target = valueOf("-o").replace("%(id)s", id).replace("%(ext)s", video ? "mp4" : "m4a");
  console.log("yar-progress 50 100 NA 1 50");
  if (id === "slow") {
    writeFileSync(`${target}.part`, "half");
    writeFileSync(process.env.FAKE_YTDLP_PID_FILE, String(process.pid));
    setInterval(() => undefined, 1000);
  } else {
    copyFileSync(process.env.FAKE_YTDLP_SAMPLE, target);
    console.log("yar-progress 100 100 NA 0 50");
  }
}
