import { tokens } from "../speech.js";
import type { ReferenceAnnotations, ReferenceAsset, ReferenceSequence, ReferenceShot } from "./manifest.js";
import { clock, trackLabel as label, type PremiereItem, type PremiereTimed, type PremiereUnsupported } from "./timeline.js";

export interface ReferenceDescription {
  project: string;
  /** The imported sequence first, then every sequence written beside it. */
  sequences: ReferenceSequence[];
  assets: ReferenceAsset[];
  spoken: PremiereTimed[];
  unsupported: PremiereUnsupported[];
  /** The files that hold a long run of text. */
  textRuns: string[];
  shots: ReferenceShot[];
  annotations: ReferenceAnnotations | undefined;
}

/**
 * The reference's README: what the edit is made of, measured from the project. An agent reads
 * this first and opens the VML for the stretch it needs.
 */
export function describeReference(input: ReferenceDescription): string {
  const [root, ...placed] = input.sequences;
  if (!root) return "";
  const { timeline } = root;
  const enabled = timeline.tracks.filter((track) => !track.muted && track.items.length > 0);
  const visible = enabled.filter((track) => track.kind === "video").flatMap((track) => track.items);
  const found = input.assets.filter((asset) => asset.found).length;

  return [
    `# ${timeline.name}`,
    "",
    `An editing reference: how a finished video was cut in Premiere (${input.project}), written as VML.`,
    "",
    "Read it to learn how this creator edits. It is not a project to compile. The `range` on a clip is where the old edit cut the footage. A new edit still cuts speech through the transcript: transcribe the take and keep `<Segment>`s.",
    "",
    "## Files",
    "",
    "- `reference.vml`: the edit. The storyline is the bottom picture at each moment: the lowest video track, plus clips from higher tracks where it is empty. Everything else hangs off the storyline, grouped under its Premiere track name.",
    ...placed.map((sequence) => `- \`${sequence.file}\`: "${sequence.timeline.name}", a sequence the storyline is cut from.`),
    ...input.textRuns.map((file) => `- \`${file}\`: a track of text graphics, one item per line.`),
    ...(input.spoken.length > 0 ? ["- `transcript.vmlt`: what is said in the finished video, sentence by sentence, on the edit's clock."] : []),
    "- `assets.vml`: the source files.",
    "",
    "Each item's `id` is `pr-` plus its object id in the project file. A `{/* … */}` after an item names its effects and the words spoken while it is on screen; on a storyline item it also names the track the item came from when that is not the lowest.",
    "",
    ...describeHabits(input.annotations),
    "## The edit",
    "",
    `- ${clock(timeline.duration)} long, ${rate(timeline.fps)} fps, ${timeline.width}×${timeline.height}.`,
    `- Storyline: ${describeItems(root.storyline.map((piece) => piece.item), timeline.duration)}`,
    ...enabled.map((track) => `- ${label(track)}: ${describeItems(track.items, timeline.duration)}`),
    ...placed.map((sequence) => `- "${sequence.timeline.name}" (${sequence.file}): ${describeItems(sequence.storyline.map((piece) => piece.item), sequence.timeline.duration)}`),
    "",
    "## Speech",
    "",
    ...describeSpeech(root, input.spoken, visible),
    "",
    "## Effects and transitions",
    "",
    ...bullets(tally(visible.flatMap((item) => item.effects.map((effect) => effect.name))), "No effects beyond untouched motion and opacity."),
    ...bullets(tally(enabled.flatMap((track) => track.transitions.map((transition) => `${transition.name} (${track.kind})`))), "No transitions."),
    "",
    "## Source files",
    "",
    `${input.assets.length} files, ${found} found on this computer.${found < input.assets.length ? " The rest keep the path the project recorded." : ""}`,
    "",
    describeNotes(input.shots, input.annotations),
    "",
    "## Not carried over",
    "",
    "- Audio levels, audio effects and fades, markers, and keyframe curves are not read.",
    "- Colour grades and other effects are named on the item they sit on. Their look is not reproduced.",
    ...summarize(input.unsupported),
    ""
  ].join("\n");
}

function describeHabits(annotations: ReferenceAnnotations | undefined): string[] {
  const habits = annotations?.habits ?? [];
  if (habits.length === 0) return [];
  return ["## How this edit is built", "", "Read from the edit by a model. Each habit names items in `reference.vml` that show it.", "", ...habits.map((entry) => `- ${entry.habit} (${entry.evidence.join(", ")})`), ""];
}

/** Whether the footage has been looked at: a file's `note` in `assets.vml` says what it shows. */
function describeNotes(shots: ReferenceShot[], annotations: ReferenceAnnotations | undefined): string {
  const described = shots.filter((shot) => annotations?.notes?.[shot.id]).length;
  if (described === 0) return "No footage has been looked at yet, so `assets.vml` names files without saying what they show.";
  const seen = Object.keys(annotations?.items ?? {}).length;
  const watched = annotations?.video
    ? ` The published video (https://youtu.be/${annotations.video}) was watched for what the project cannot describe: ${seen} ${seen === 1 ? "item carries" : "items carry"} what is on screen, beside the item.`
    : "";
  return `${described} of the ${shots.length} picture files carry a \`note\` in \`assets.vml\` saying what they show, written by a model that looked at them.${watched}`;
}

function describeItems(items: PremiereItem[], duration: number): string {
  const lengths = items.map((item) => item.end - item.start).sort((a, b) => a - b);
  const covered = duration > 0 ? Math.round((lengths.reduce((sum, length) => sum + length, 0) / duration) * 100) : 0;
  const names = tally(items.filter((item) => item.source.kind !== "generator").map((item) => item.name));
  return [
    `${tally(items.map(kindOf)).join(", ")}; ${covered}% of the runtime`,
    items.length > 1 ? `median ${length(percentile(lengths, 0.5))}, a tenth under ${length(percentile(lengths, 0.1))}, a tenth over ${length(percentile(lengths, 0.9))}` : undefined,
    names.length > 0 ? `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}` : undefined
  ]
    .filter((part) => part !== undefined)
    .join("; ")
    .concat(".");
}

function kindOf(item: PremiereItem): string {
  if (item.text) return "text";
  if (item.source.kind === "sequence") return "placed sequence";
  if (item.source.kind === "generator") return item.source.adjustmentLayer ? "adjustment layer" : item.source.title.toLowerCase();
  return "clip";
}

function describeSpeech(root: ReferenceSequence, spoken: PremiereTimed[], visible: PremiereItem[]): string[] {
  if (spoken.length === 0) return ["The project holds no transcript and no captions, so what is said is not known. Transcribing the source takes would add it."];
  const origin = root.timeline.words.length > 0 ? `Premiere's own transcript of the edit (${spoken.length} words)` : `the edit's caption track (${spoken.length} captions)`;
  const lines = [`\`transcript.vmlt\` is ${origin}. It is the finished video's speech, not a full transcript of any source take.`];

  const texts = visible.filter((item) => item.text);
  const captions = texts.filter((item) => spells(item, spoken));
  if (texts.length > 0 && captions.length / texts.length >= 0.6) {
    const chunks = tally(captions.map((item) => `${tokens(item.text?.lines.join(" ") ?? "").length}-word`));
    const fonts = tally(captions.flatMap((item) => item.text?.font ?? []));
    lines.push(
      `${captions.length} of the ${texts.length} text graphics spell out the speech as it is said (${chunks.join(", ")}${fonts[0] ? `; ${fonts[0].replace(/ ×\d+$/, "")}` : ""}): burned-in captions made by hand. A new edit gets this device from \`<Captions>\`, not from text items.`
    );
  }
  return lines;
}

/** Whether a text graphic shows the words being spoken while it is on screen. */
function spells(item: PremiereItem, spoken: PremiereTimed[]): boolean {
  const shown = tokens(item.text?.lines.join(" ") ?? "");
  const said = new Set(spoken.filter((word) => word.end > item.start - 0.5 && word.start < item.end + 0.5).flatMap((word) => tokens(word.text)));
  return shown.length > 0 && shown.filter((word) => said.has(word)).length / shown.length >= 0.8;
}

function summarize(unsupported: PremiereUnsupported[]): string[] {
  const groups = new Map<string, PremiereUnsupported[]>();
  for (const entry of unsupported) groups.set(entry.code, [...(groups.get(entry.code) ?? []), entry]);
  return [...groups.values()].flatMap((entries) => [
    ...entries.slice(0, 3).map((entry) => `- ${entry.message}`),
    ...(entries.length > 3 ? [`- …and ${entries.length - 3} more like the last.`] : [])
  ]);
}

function bullets(lines: string[], none: string): string[] {
  return lines.length > 0 ? [`- ${lines.join(", ")}.`] : [`- ${none}`];
}

function percentile(sorted: number[], share: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
}

function length(time: number): string {
  return `${Math.round(time * 10) / 10}s`;
}

function rate(fps: { num: number; den: number }): string {
  return String(Math.round((fps.num / fps.den) * 1000) / 1000);
}

/** Names with how often each occurs, most frequent first: "Mirror ×3". */
export function tally(names: string[]): string[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
}
