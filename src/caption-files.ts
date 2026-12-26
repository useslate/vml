import { toRenderGraph } from "./render-graph.js";
import type { CaptionsDeclaration, CompiledPlan, SourceRange } from "./types.js";

export type CaptionFileFormat = "srt" | "vtt";

export const CAPTION_FILE_FORMATS: readonly CaptionFileFormat[] = ["srt", "vtt"];

/** One caption on the final cut: milliseconds from the start of the exported sequence. */
export interface CaptionCue {
  startMs: number;
  endMs: number;
  text: string;
}

export interface CaptionFileOptions {
  sequenceId?: string;
  projectName?: string;
}

export interface CaptionFileResult {
  content: string;
  fileName: string;
  cues: CaptionCue[];
}

/** Longest subtitle line before a cue wraps onto a second one: the common broadcast limit. */
const LINE_CHARS = 42;

const NO_RANGE: SourceRange = { file: "", start: { line: 0, column: 0, offset: 0 }, end: { line: 0, column: 0, offset: 0 } };

// A sequence that burns in no captions still has speech worth a subtitle file: page it as
// subtitles are read (a sentence or two lines at a time) rather than word by word.
const SUBTITLE_PAGING: CaptionsDeclaration = { component: "", wordsPerChunk: 14, maxChars: LINE_CHARS * 2, defaultOn: true, props: {}, sourceMap: NO_RANGE };

/**
 * The captions of an edit as they play on its final cut: the same pages, at the same frames,
 * as the render burns in (cuts, nested sequences and speed changes included), because they are
 * read from the render graph. A sequence that declares no `<Captions>` gets every storyline
 * word, paged for reading as subtitles.
 */
export function captionCues(plan: CompiledPlan, options: Pick<CaptionFileOptions, "sequenceId"> = {}): CaptionCue[] {
  const sequenceId = options.sequenceId ?? plan.root;
  const declared = plan.sequences.find((sequence) => sequence.id === sequenceId)?.captions;
  const subject = declared
    ? plan
    : { ...plan, sequences: plan.sequences.map((sequence) => (sequence.id === sequenceId ? { ...sequence, captions: SUBTITLE_PAGING } : sequence)) };
  const graph = toRenderGraph(subject, sequenceId ? { sequenceId } : {});
  const frameRate = graph.profile?.frameRate ?? { num: graph.fps, den: 1 };
  const ms = (frame: number) => Math.round((frame * frameRate.den * 1000) / frameRate.num);
  const endFrame = graph.durationInFrames;

  const cues = graph.layers
    .filter((layer) => layer.kind === "caption" && (layer.text ?? "").trim().length > 0)
    .map((layer) => ({
      startMs: ms(Math.max(0, layer.timeline.startFrame)),
      endMs: ms(Math.min(endFrame, layer.timeline.startFrame + layer.timeline.durationInFrames)),
      text: (layer.text ?? "").trim()
    }))
    .sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);

  // One caption on screen at a time: where two overlap (a transition plays both takes), the
  // earlier one gives way when the next one starts.
  return cues
    .map((cue, index) => {
      const next = cues[index + 1];
      return next && next.startMs < cue.endMs ? { ...cue, endMs: next.startMs } : cue;
    })
    .filter((cue) => cue.endMs > cue.startMs);
}

/** Wraps a cue longer than one subtitle line at the space nearest its middle. */
function lines(text: string): string {
  const words = text.split(/\s+/);
  if (text.length <= LINE_CHARS || words.length < 2) return words.join(" ");
  let best = 1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let split = 1; split < words.length; split++) {
    const distance = Math.abs(words.slice(0, split).join(" ").length - words.slice(split).join(" ").length);
    if (distance < bestDistance) {
      best = split;
      bestDistance = distance;
    }
  }
  return `${words.slice(0, best).join(" ")}\n${words.slice(best).join(" ")}`;
}

function timestamp(totalMs: number, separator: "," | "."): string {
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const seconds = Math.floor((totalMs % 60_000) / 1000);
  const millis = totalMs % 1000;
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}${separator}${pad(millis, 3)}`;
}

/** SubRip: numbered cues, `HH:MM:SS,mmm` times, text as it is written. */
export function serializeSrt(cues: readonly CaptionCue[]): string {
  return cues.map((cue, index) => `${index + 1}\n${timestamp(cue.startMs, ",")} --> ${timestamp(cue.endMs, ",")}\n${lines(cue.text)}\n`).join("\n");
}

function escapeVtt(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** WebVTT: a `WEBVTT` header, `HH:MM:SS.mmm` times, and text escaped as cue text requires. */
export function serializeVtt(cues: readonly CaptionCue[]): string {
  return ["WEBVTT\n", ...cues.map((cue) => `${timestamp(cue.startMs, ".")} --> ${timestamp(cue.endMs, ".")}\n${escapeVtt(lines(cue.text))}\n`)].join("\n");
}

/** The edit's captions as a sidecar file, timed on the final cut. */
export function exportCaptionFile(plan: CompiledPlan, format: CaptionFileFormat, options: CaptionFileOptions = {}): CaptionFileResult {
  const cues = captionCues(plan, options);
  const name = (options.projectName ?? options.sequenceId ?? plan.root ?? "captions").replace(/[^a-z0-9_-]+/gi, "-");
  return {
    content: format === "srt" ? serializeSrt(cues) : serializeVtt(cues),
    fileName: `${name}.${format}`,
    cues
  };
}
