#!/usr/bin/env node

// Adds a video, sound or picture to a project: its length and size go in the facts file beside the edit, and what is
// said in it, word by word, in a transcript to cut from. Whisper does the listening, on this computer.

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { parseSilences, secondsToRational, SILENCE_DETECT_FILTER } from "../dist/index.js";

const run = promisify(execFile);

// Whisper leaves out false starts unless what it has heard so far holds some, and those are what gets cut.
const KEEP_FALSE_STARTS = "Um, I, I mean, uh, sorry. Again. I, um, tried to, no, let me say that again.";

const INSTALL = {
  ffmpeg: "This needs ffmpeg: brew install ffmpeg, or https://ffmpeg.org/download.html",
  ffprobe: "This needs ffprobe, which comes with ffmpeg: brew install ffmpeg, or https://ffmpeg.org/download.html",
  whisper: "This needs Whisper: brew install openai-whisper, or pip install -U openai-whisper"
};

function explainMissing(command) {
  return (cause) => {
    throw cause.code === "ENOENT" ? new Error(INSTALL[command]) : cause;
  };
}

async function probe(file) {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]).catch(explainMissing("ffprobe"));
  const { streams, format } = JSON.parse(stdout);
  const video = streams.find((stream) => stream.codec_type === "video" && !stream.disposition?.attached_pic);
  // A phone's upright video is stored on its side.
  const onItsSide = video?.side_data_list?.some(({ rotation }) => rotation !== undefined && Math.abs(rotation) % 180 === 90);
  return {
    ...(format.duration ? { duration: `${Number(format.duration)}s` } : {}),
    ...(video ? { width: onItsSide ? video.height : video.width, height: onItsSide ? video.width : video.height } : {}),
    hasAudio: streams.some((stream) => stream.codec_type === "audio")
  };
}

async function findPauses(file) {
  const { stderr } = await run("ffmpeg", ["-nostats", "-v", "info", "-i", file, "-vn", "-af", SILENCE_DETECT_FILTER, "-f", "null", "-"], { maxBuffer: 32 * 1024 * 1024 }).catch(explainMissing("ffmpeg"));
  return parseSilences(stderr);
}

async function listen(file, { model, language }) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "vml-add-"));
  try {
    const args = [file, "--model", model, "--word_timestamps", "True", "--condition_on_previous_text", "False", "--initial_prompt", KEEP_FALSE_STARTS, "--output_format", "json", "--output_dir", folder, "--verbose", "False"];
    if (language) args.push("--language", language);
    await new Promise((resolve, reject) => {
      spawn("whisper", args, { stdio: ["ignore", "ignore", "inherit"] })
        .on("error", reject)
        .on("close", (code) => (code === 0 ? resolve() : reject(new Error(`Whisper stopped with code ${code}.`))));
    }).catch(explainMissing("whisper"));
    const [result] = await readdir(folder);
    if (!result) throw new Error(`Whisper could not read ${file}.`);
    const { segments } = JSON.parse(await readFile(path.join(folder, result), "utf8"));
    // A transcript is markup, so these characters would open a tag.
    return segments.flatMap(({ words }) => words).map(({ word, start, end }) => ({ text: word.replace(/[<>{}]/g, "").trim(), start, end })).filter(({ text }) => text);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Whisper counts the pause before or after a word as part of it. A cut should start and end on the voice. */
function withoutPauses(word, pauses) {
  const long = pauses.filter((pause) => pause.end - pause.start >= 0.2);
  const start = long.find((pause) => pause.start <= word.start && word.start < pause.end)?.end ?? word.start;
  const end = Math.min(word.end, ...long.filter((pause) => pause.start > start).map((pause) => pause.start));
  return start < end ? { ...word, start, end } : word;
}

const usage = "Usage: vml-add <file> [--entry main.vml] [--no-transcript] [--again] [--model turbo] [--language en]";

async function add(argv) {
  const { positionals: [file], values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      entry: { type: "string", default: "main.vml" },
      "no-transcript": { type: "boolean", default: false },
      again: { type: "boolean", default: false },
      model: { type: "string", default: "turbo" },
      language: { type: "string" }
    }
  });
  if (!file) throw new Error(usage);
  if (!existsSync(file)) throw new Error(`There is no file at ${file}.`);

  const root = path.dirname(path.resolve(values.entry));
  const id = path.parse(file).name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "clip";
  const transcript = `./transcripts/${id}.vmlt`;
  const factsFile = `${path.resolve(values.entry)}.json`;
  const readFacts = async () => (existsSync(factsFile) ? JSON.parse(await readFile(factsFile, "utf8")) : { version: "vml/facts@2" });
  const isHere = (await readFacts()).assets?.[id] !== undefined || existsSync(path.join(root, transcript));
  if (isHere && !values.again) {
    throw new Error(`The project already has a clip called "${id}". Add --again to replace it, which writes its transcript over without your cuts, or rename the file to add it as another one.`);
  }

  // In full, so a name that starts with "-" isn't read as an option.
  const media = path.resolve(file);
  const asset = await probe(media);
  const isHeard = asset.hasAudio && !values["no-transcript"];
  const pauses = isHeard ? await findPauses(media) : [];
  const words = isHeard ? (await listen(media, values)).map((word) => withoutPauses(word, pauses)) : [];
  const times = ({ start, end }) => ({ start: secondsToRational(start), end: secondsToRational(end) });

  // Read again: another clip may have been added while Whisper was listening.
  const facts = await readFacts();
  facts.assets = { ...facts.assets, [id]: { ...asset, ...(isHeard ? { silences: pauses.map(times) } : {}) } };
  if (words.length > 0) {
    facts.transcripts = { ...facts.transcripts, [id]: { words: words.map((word) => ({ text: word.text, ...times(word) })) } };
  }
  await mkdir(root, { recursive: true });
  await writeFile(factsFile, `${JSON.stringify(facts, null, 1)}\n`);
  if (words.length > 0) {
    await mkdir(path.join(root, "transcripts"), { recursive: true });
    await writeFile(path.join(root, transcript), `${words.map(({ text }) => text).join(" ")}\n`);
  }

  const relative = path.relative(root, media).split(path.sep).join("/");
  const src = relative.startsWith("../") || path.isAbsolute(relative) ? relative : `./${relative}`;
  const name = id.replace(/(?:^|-)([a-z0-9])/g, (_, first) => first.toUpperCase()).replace(/^\d/, "Take$&");
  const imported = `import ${name} from "${transcript}"`;
  const declared = `<Asset id="${id}" file="${src.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"${words.length > 0 ? ` transcript="${transcript}"` : ""} />`;
  const placed = `<Transcript ref={${name}} source="${id}" expose="segments" />`;

  if (isHere) {
    console.log(`Replaced "${id}".`);
  } else if (words.length === 0) {
    console.log(`Add this to ${values.entry}, then use the clip as ref="${id}":\n\n${declared}`);
  } else if (existsSync(values.entry)) {
    console.log(`Wrote ${transcript}. Add this to ${values.entry}:\n\n${imported}\n${declared}\n\nand this inside its <Storyline>:\n\n${placed}`);
  } else {
    await writeFile(values.entry, `${imported}\n\n${declared}\n\n<Sequence id="main">\n  <Storyline>\n    ${placed}\n  </Storyline>\n</Sequence>\n`);
    console.log(`Wrote ${values.entry} and ${transcript}. Put <Segment id="..."> around the words to keep.`);
  }
}

add(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
