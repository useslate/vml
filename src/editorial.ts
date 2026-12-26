import { hookNamed } from "./anchors.js";
import { add, cmp, frameTime, mul, parseDuration, rational, seconds, sub, toNumber } from "./rational.js";
import { transcriptFactsFor } from "./recorded-words.js";
import { endsSentence, isRetakeLine, redoesInOtherWords, sentenceSpans, spanText } from "./retakes.js";
import { cuePhrases, findCue, spokenDuring, storylineWords } from "./speech.js";
import type { AssetSummary, Caption, CompiledPlan, CompiledSequence, Diagnostic, HostFacts, PlanOperation, Rational, RenderGraph, RenderLayer, SourcePatch, TranscriptWord } from "./types.js";
import { narrativeOf } from "./narrative.js";
import { toRenderGraph } from "./render-graph.js";

/** Overlay edges this close to an A-roll cut read as a stutter: cover the cut or clear it. */
const CUT_BREATHING = rational(1);
/** A gap this short between two overlays flashes the speaker for a blink. */
const RUN_GAP = rational(1);
/** Fixes write times to the millisecond; a residue under that is not a gap. */
const EPSILON = rational(1, 1000);
/** A shot this far from a measured beat is heard off the music. */
const BEAT_TOLERANCE = 0.03;

/**
 * Editing judgments the compiler can measure but should not make on its own: an overlay
 * (B-roll or a component scene) that almost meets a cut, or almost touches the next one.
 * Each comes back as a warning with the source edit that would resolve it, so the author
 * (or `vml check --fix`) decides.
 */
export function editorialDiagnostics(plan: CompiledPlan, facts: HostFacts = {}, shots?: ShotFiles, judging: Judging = {}): Diagnostic[] {
  return [
    ...plan.sequences.flatMap((sequence) => sequenceDiagnostics(sequence, storylineWords(narrativeOf(plan, sequence.id)), facts, judging)),
    ...(shots ? unfilmedShotDiagnostics(plan, shots) : [])
  ];
}

/** How a cut is judged when it is no long video. */
export interface Judging {
  /**
   * A short: its own shots run a second or three, so only a much shorter blink is a mistake there. Photos are held to it
   * like footage, and components aren't: they come and go within a shot. Its cuts need not hang on the beats of its
   * song, which is often added once it is cut.
   */
  short?: boolean;
  /** The items a warning may be about; all of them when absent. */
  about?: (operation: PlanOperation) => boolean;
}

/** The shortest shot anyone means in a short is about two thirds of a second. */
const SHORT_BLINK = rational(1, 2);

/**
 * What the host knows and the pure check cannot: which declared assets have no file where the
 * project says it is. The language never reads a disk, so the CLI looks at the folder and hands
 * over the ids it found missing. An edit held in memory (the web's) holds no media at all, so
 * it hands over nothing: a shot already generated would read as one nobody made.
 */
export interface ShotFiles {
  assets: readonly Pick<AssetSummary, "id" | "slate" | "prompt">[];
  missing: ReadonlySet<string>;
  /** The sequence the project plays, when it is not the entry file's own. */
  sequenceId?: string;
}

/**
 * A planned shot (an <Asset prompt> with no `slate` clip) that nothing has filmed or generated
 * has no file, and the render draws a dark card with its description wherever the edit places
 * it. The author is told once per shot, with each time it plays, so a card in the finished
 * video is something it chose. Declared and never placed, placed with its file there, or placed
 * after the video ends: silent.
 */
function unfilmedShotDiagnostics(plan: CompiledPlan, shots: ShotFiles): Diagnostic[] {
  const unfilmed = new Map(
    shots.assets.filter((asset) => !asset.slate && asset.prompt?.trim() && shots.missing.has(asset.id)).map((asset) => [asset.id, asset.prompt!.trim()])
  );
  const sequenceId = shots.sequenceId ?? plan.root;
  if (unfilmed.size === 0 || sequenceId === undefined) return [];
  // The project's own sequence as the render draws it, so a shot a parent trims out of a subcomp, or
  // one in a sequence nothing plays, is not said to be in the video, and each time is the video's.
  const placed = new Map<string, RenderLayer[]>();
  const graph = drawn(plan, sequenceId);
  if (!graph) return [];
  for (const layer of graph.layers) {
    const id = layer.media?.assetId;
    if (layer.timeline.startFrame >= graph.durationInFrames) continue;
    if (id === undefined || !unfilmed.has(id) || (layer.kind !== "video" && layer.kind !== "image")) continue;
    placed.set(id, [...(placed.get(id) ?? []), layer]);
  }
  return [...placed].map(([id, layers]) => {
    const starts = layers.map((layer) => layer.timeline.startTime ?? frameTime(layer.timeline.startFrame, plan.profile)).sort(cmp);
    const times = [...new Set(starts.map(shownSeconds))].join(", ");
    return {
      code: "VML_SHOT_NOT_FILMED",
      message: `The planned shot "${id}" (${unfilmed.get(id)}) has no footage yet and plays at ${times}: the finished video shows a dark card with this description there. Put footage there (point the <Clip ref> at a real clip), take the shot out, or leave it on purpose and tell the creator in your note.`,
      severity: "warning",
      range: layers[0]!.sourceMap
    };
  });
}

// An edit can compile and still be one the render refuses to draw. It has no finished video for a card to be in, and
// what stops it is the render's to say: this check only adds a warning, so it never fails the edit's validation.
function drawn(plan: CompiledPlan, sequenceId: string): RenderGraph | undefined {
  try {
    return toRenderGraph(plan, { sequenceId });
  } catch {
    return undefined;
  }
}

interface Shot {
  operation: PlanOperation;
  start: Rational;
  end: Rational;
}

// `heard` is what the sequence says, a subcomp's words included, in the order said: what its scenes can cue on.
function sequenceDiagnostics(sequence: CompiledSequence, heard: Caption[], facts: HostFacts, { short = false, about = () => true }: Judging): Diagnostic[] {
  const runGap = short ? SHORT_BLINK : RUN_GAP;
  const breathing = short ? SHORT_BLINK : CUT_BREATHING;
  const storyline = sequence.operations.filter((operation) => operation.track === "storyline");
  const cuts = storyline.slice(1).map((operation) => operation.start);
  const shots: Shot[] = sequence.operations
    .filter(short ? isShortOverlay : isOverlay)
    .map((operation) => ({ operation, start: operation.start, end: add(operation.start, operation.duration) }))
    .sort((left, right) => cmp(left.start, right.start));
  const diagnostics: Diagnostic[] = [];

  shots.forEach((shot, index) => {
    const next = shots.slice(index + 1).find((candidate) => cmp(candidate.start, shot.start) > 0);
    const previous = shots.slice(0, index).reverse().find((candidate) => cmp(candidate.start, shot.start) < 0);
    const gap = next ? sub(next.start, shot.end) : undefined;

    const isBlink = next && gap && cmp(gap, EPSILON) > 0 && cmp(gap, runGap) < 0;
    if (!about(shot.operation)) {
      // The shot before the blink is not to be touched: the one after it starts sooner instead.
      if (isBlink && about(next.operation)) {
        diagnostics.push(
          warning(
            "VML_OVERLAY_GAP",
            `"${label(next.operation)}" starts ${shownSeconds(gap)} after the shot before it ends, flashing the speaker for a blink. Start it where that one ends.`,
            next.operation,
            extendStart(next, shot.end, sequence)
          )
        );
      }
      return;
    }

    if (isBlink) {
      diagnostics.push(
        warning(
          "VML_OVERLAY_GAP",
          `"${label(shot.operation)}" stops ${shownSeconds(gap)} before the next shot, flashing the speaker for a blink. Close the gap.`,
          shot.operation,
          extendEnd(shot, next.start, facts)
        )
      );
      return;
    }

    const cutAfter = cuts.find((cut) => cmp(sub(cut, shot.end), EPSILON) > 0 && cmp(sub(cut, shot.end), breathing) < 0);
    if (cutAfter && (!next || cmp(next.start, cutAfter) >= 0)) {
      diagnostics.push(
        warning(
          "VML_OVERLAY_ENDS_BEFORE_CUT",
          `"${label(shot.operation)}" ends ${shownSeconds(sub(cutAfter, shot.end))} before an A-roll cut, so the speaker flashes back and cuts again. End it on the cut.`,
          shot.operation,
          extendEnd(shot, cutAfter, facts)
        )
      );
    }

    const cutBefore = [...cuts].reverse().find((cut) => cmp(sub(shot.start, cut), EPSILON) > 0 && cmp(sub(shot.start, cut), breathing) < 0);
    if (cutBefore && (!previous || cmp(previous.end, cutBefore) <= 0)) {
      diagnostics.push(
        warning(
          "VML_OVERLAY_STARTS_AFTER_CUT",
          `"${label(shot.operation)}" starts ${shownSeconds(sub(shot.start, cutBefore))} after an A-roll cut, so the speaker cuts and is covered a moment later. Start it on the cut.`,
          shot.operation,
          extendStart(shot, cutBefore, sequence)
        )
      );
    }
  });

  for (const operation of sequence.operations) {
    if (operation.kind !== "component" || !operation.component || !about(operation)) continue;
    const spoken = spokenDuring(heard, operation);
    for (const cue of cuePhrases(operation.component.props)) {
      if (findCue(spoken, cue) !== undefined) continue;
      diagnostics.push({
        code: "VML_CUE_NOT_SPOKEN",
        message: `"${operation.component.name}" cues "${cue}", but that phrase is not spoken while it plays (${shownSeconds(operation.start)}–${shownSeconds(add(operation.start, operation.duration))}), so the beat falls back to its default timing. Cue a phrase from the transcript inside the scene.`,
        severity: "warning",
        range: operation.sourceMap
      });
    }
  }

  diagnostics.push(...blackFrameDiagnostics(sequence, storyline, about));
  diagnostics.push(...textCollisionDiagnostics(sequence, about));
  if (!short) diagnostics.push(...musicCutDiagnostics(sequence, storyline, facts));
  diagnostics.push(...storyline.flatMap((operation) => (about(operation) ? retakeDiagnostics(operation, facts) : [])));
  diagnostics.push(...storyline.flatMap((operation, index) => (about(operation) ? sentenceEdgeDiagnostics(storyline, index, facts) : [])));
  return diagnostics;
}

/**
 * Footage cut to a track with measured beats hangs on them: each shot on a named moment of the
 * bed (on="bed.<moment>"), so trimming or moving the music carries the cuts with it. A shot placed
 * by the lengths of the clips before it lands on a beat only by arithmetic, and leaves it as soon
 * as the bed changes. Speech keeps its own timing: footage over spoken words, recorded or still a
 * draft, is cut to the words, not the music.
 */
function musicCutDiagnostics(sequence: CompiledSequence, storyline: PlanOperation[], facts: HostFacts): Diagnostic[] {
  const speech = storyline.filter((operation) => operation.transcript !== undefined || operation.kind === "draft");
  const spoken = (at: Rational) => speech.some((operation) => cmp(at, operation.start) >= 0 && cmp(at, add(operation.start, operation.duration)) < 0);
  return sequence.operations.flatMap((bed) => {
    const asset = bed.source?.assetId;
    const beats = asset ? facts.assets?.[asset]?.musicBeats : undefined;
    if (bed.kind !== "audio" || bed.mix?.role !== "bed" || !asset || !beats?.length) return [];
    // A bed with no range plays its track from the start.
    const from = bed.source?.range?.start ?? rational(0);
    const end = add(bed.start, bed.duration);
    const shots = sequence.operations.filter(
      (operation) =>
        operation.kind === "clip" &&
        operation.media?.video !== undefined &&
        operation.transcript === undefined &&
        cmp(operation.start, bed.start) >= 0 &&
        cmp(operation.start, end) < 0 &&
        !spoken(operation.start)
    );
    if (shots.length === 0) return [];
    const name = bed.semanticId;
    const onBeat = (operation: PlanOperation) => name !== undefined && operation.anchorHook?.startsWith(`${name}.`) === true;
    const loose = shots.filter((operation) => !onBeat(operation));
    const diagnostics: Diagnostic[] = [];
    if (loose.length > 0) {
      const hook = name ?? "<id>";
      diagnostics.push(
        warning(
          "VML_CUT_OFF_BEAT",
          `${loose.length === 1 ? "A shot" : `${loose.length} shots`} under "${asset}" ${loose.length === 1 ? "starts" : "start"} where the clips before ${loose.length === 1 ? "it put it" : "them put them"} (first at ${shownSeconds(loose[0]!.start)}), not on a beat of the music, so trimming or moving the track leaves the cuts off it.${name === undefined ? ` Give the <Audio> an id.` : ""} Name each beat a shot cuts on as a <Moment at> of "${asset}" and hang the shot on it with on="${hook}.<moment>". A storyline clip cannot hang on a beat: lay a montage over a <Gap> as long as it, with each shot hung on its beat.`,
          bed,
          undefined
        )
      );
    }
    // Where the bed plays a shot's start, in the track's own seconds.
    const into = (operation: PlanOperation) => toNumber(add(from, sub(operation.start, bed.start)));
    for (const shot of shots.filter(onBeat)) {
      const second = into(shot);
      const nearest = beats.reduce((best, beat) => (Math.abs(beat - second) < Math.abs(best - second) ? beat : best));
      if (Math.abs(nearest - second) <= BEAT_TOLERANCE) continue;
      diagnostics.push(
        warning(
          "VML_CUT_OFF_BEAT",
          `"${label(shot)}" hangs on ${shot.anchorHook}, which plays ${second.toFixed(2)}s into "${asset}", ${Math.abs(nearest - second).toFixed(2)}s off its nearest beat at ${nearest.toFixed(2)}s. Put the moment on the beat.`,
          shot,
          undefined
        )
      );
    }
    return diagnostics;
  });
}

/**
 * A <Gap> on the storyline is black wherever nothing is laid over it. A montage that starts a
 * beat into its Gap, or a Gap that outlasts its last shot, opens or ends on black: the frame a
 * feed shows first. A Gap with nothing over it yet is a cut still to be laid, and a short blink
 * between two shots is VML_OVERLAY_GAP's. Black for a frame or less is not seen.
 */
function blackFrameDiagnostics(sequence: CompiledSequence, storyline: PlanOperation[], about: (operation: PlanOperation) => boolean): Diagnostic[] {
  const frame = oneFrame(sequence);
  const shown = sequence.operations
    .filter((operation) => operation.track === "connected" && isPicture(operation))
    .map((operation) => ({ operation, start: operation.start, end: add(operation.start, operation.duration) }))
    .sort((left, right) => cmp(left.start, right.start));
  // What the warning is about: the Gap, or else the shot beside the black that leaves it.
  const leaves = (gap: PlanOperation, black: { start: Rational; end: Rational }) =>
    about(gap) ? gap : shown.find((shot) => (cmp(shot.end, black.start) === 0 || cmp(shot.start, black.end) === 0) && about(shot.operation))?.operation;
  return storyline.flatMap((gap) => {
    if (gap.kind !== "gap") return [];
    const end = add(gap.start, gap.duration);
    const black: Array<{ start: Rational; end: Rational }> = [];
    let at = gap.start;
    let laid = false;
    for (const span of shown) {
      if (cmp(span.end, at) <= 0 || cmp(span.start, end) >= 0) continue;
      laid = true;
      if (cmp(span.start, at) > 0) black.push({ start: at, end: span.start });
      if (cmp(span.end, at) > 0) at = span.end;
    }
    if (!laid) return [];
    if (cmp(at, end) < 0) black.push({ start: at, end });
    return black
      .filter((span) => cmp(sub(span.end, span.start), frame) > 0)
      .filter((span) => cmp(span.start, gap.start) === 0 || cmp(span.end, end) === 0 || cmp(sub(span.end, span.start), RUN_GAP) >= 0)
      .flatMap((span) => {
        const operation = leaves(gap, span);
        if (!operation) return [];
        return warning(
          "VML_BLACK_FRAMES",
          `The picture is black from ${shownSeconds(span.start)} to ${shownSeconds(span.end)}: nothing is laid over the <Gap> there. ${
            cmp(span.start, gap.start) === 0 ? "Start the first shot where the Gap starts." : cmp(span.end, end) === 0 && operation === gap ? "End the Gap where the last shot ends." : "Fill it with a shot."
          }`,
          operation,
          undefined
        );
      });
  });
}

// What draws a picture of its own: an adjustment only changes the picture beneath it.
function isPicture(operation: PlanOperation): boolean {
  if (operation.enabled === false) return false;
  if (operation.kind === "clip") return operation.media?.video !== undefined;
  return !["audio", "marker", "captions", "gap", "draft", "adjustment"].includes(operation.kind);
}

/**
 * Two texts on screen at once whose lines land on each other print one over the other. Each
 * text's first line sits where its y puts it and its wrapped lines run down from there, so a
 * text that starts inside another's lines collides with it. Stacked lines a line apart do not.
 */
function textCollisionDiagnostics(sequence: CompiledSequence, about: (operation: PlanOperation) => boolean): Diagnostic[] {
  const frame = sequence.profile;
  if (!frame) return [];
  const blink = oneFrame(sequence);
  const texts = sequence.operations
    .filter((operation) => (operation.kind === "text" || operation.kind === "title") && operation.text && operation.enabled !== false)
    .map((operation) => ({ operation, start: operation.start, end: add(operation.start, operation.duration), ...textBlock(operation, frame) }));
  const diagnostics: Diagnostic[] = [];
  texts.forEach((first, index) => {
    for (const second of texts.slice(index + 1)) {
      const together = { start: cmp(first.start, second.start) > 0 ? first.start : second.start, end: cmp(first.end, second.end) < 0 ? first.end : second.end };
      if (cmp(sub(together.end, together.start), blink) <= 0) continue;
      const [upper, lower] = first.y <= second.y ? [first, second] : [second, first];
      if (lower.y - upper.y >= upper.height - 0.001) continue;
      // Side by side, they share the height but not the width.
      if (Math.abs(first.x - second.x) >= (first.width + second.width) / 2) continue;
      const [earlier, later] = cmp(first.start, second.start) <= 0 ? [first, second] : [second, first];
      if (!about(earlier.operation) && !about(later.operation)) continue;
      const shorten = about(earlier.operation) && cmp(sub(later.start, earlier.start), EPSILON) > 0 ? [durationPatch(earlier.operation, sub(later.start, earlier.start))] : undefined;
      diagnostics.push(
        warning(
          "VML_TEXT_COLLISION",
          `"${quoted(earlier.operation)}" and "${quoted(later.operation)}" are on screen together from ${shownSeconds(together.start)} to ${shownSeconds(together.end)} at the same height, so their words print over each other. ${
            shorten ? "End the first where the second begins, or move one clear of the other." : "Move one clear of the other."
          }`,
          about(earlier.operation) ? earlier.operation : later.operation,
          shorten,
          [quoted(earlier.operation), quoted(later.operation)]
        )
      );
    }
  });
  return diagnostics;
}

// One frame of the sequence: what is on screen for no longer than this is not seen.
function oneFrame(sequence: CompiledSequence): Rational {
  const rate = sequence.profile?.frameRate;
  return rate ? rational(rate.den, rate.num) : EPSILON;
}

/** The renderer's defaults for a text with no size or leading of its own. */
const TEXT_LINE_HEIGHT = 0.95;
const TEXT_MARGIN = 0.08;
/** An average glyph is about this wide for its size; wrapping by it errs toward more lines. */
const GLYPH_WIDTH = 0.6;

// Where a text's first line sits (its y, as a fraction of the frame's height), how far down its
// wrapped lines reach from there, and how wide it runs either side of its middle.
function textBlock(operation: PlanOperation, frame: { width: number; height: number }) {
  const size = numeric(operation.typography?.fontSize ?? operation.typography?.size) ?? Math.max(58, frame.width * 0.072);
  const leading = numeric(operation.typography?.lineHeight) ?? TEXT_LINE_HEIGHT;
  const perLine = Math.max(1, Math.floor((frame.width * (1 - 2 * TEXT_MARGIN)) / (size * GLYPH_WIDTH)));
  const text = operation.text ?? "";
  const written = text.split("\n").map((line) => ({ length: line.trim().length, lines: wrappedLines(line, perLine) }));
  const lines = written.reduce((sum, line) => sum + line.lines, 0);
  const longest = Math.max(...written.map((line) => (line.lines > 1 ? perLine : line.length)));
  return {
    // Its middle across the frame, and its widest line, as fractions of the frame's width.
    x: 0.5 + (numeric(operation.transform?.x) ?? 0),
    width: (longest * size * GLYPH_WIDTH) / frame.width,
    y: numeric(operation.transform?.y) ?? 0,
    height: (lines * size * leading) / frame.height
  };
}

function wrappedLines(text: string, perLine: number): number {
  let lines = 1;
  let used = 0;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const needed = used === 0 ? word.length : used + 1 + word.length;
    if (used > 0 && needed > perLine) {
      lines += 1;
      used = word.length;
    } else {
      used = needed;
    }
  }
  return lines;
}

function numeric(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === "number" ? value : Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function quoted(operation: PlanOperation): string {
  const text = operation.text ?? "";
  return text.length > 40 ? `${text.slice(0, 39)}…` : text;
}

// B-roll footage or a component scene laid over the storyline. A cut-out subject is part of
// the shot beneath it, not an overlay of its own.
function isOverlay(operation: PlanOperation): boolean {
  if (operation.track !== "connected") return false;
  if (operation.kind === "component") return true;
  return (
    operation.kind === "clip" &&
    operation.source?.range !== undefined &&
    operation.media?.video !== undefined &&
    !operation.effects.some((effect) => effect.kind === "background-removal")
  );
}

function isShortOverlay(operation: PlanOperation): boolean {
  return operation.kind === "image" ? operation.track === "connected" : operation.kind !== "component" && isOverlay(operation);
}

// Lengthen the shot's tail to `to`: a component by its duration, footage by its range when
// the source has the frames.
function extendEnd(shot: Shot, to: Rational, facts: HostFacts): SourcePatch[] | undefined {
  const tail = sub(to, shot.end);
  if (shot.operation.kind !== "clip") return [durationPatch(shot.operation, add(shot.operation.duration, tail))];
  const range = sourceRangeToRetime(shot.operation);
  if (!range) return undefined;
  const end = add(range.end, toSource(shot.operation, tail));
  const duration = facts.assets?.[shot.operation.source?.assetId ?? ""]?.duration;
  if (!duration || cmp(end, parseDuration(duration)) > 0) return undefined;
  return [rangePatch(shot.operation, range.start, end)];
}

// Start the shot earlier, at `to`, keeping its anchor: the offset shrinks by the same amount.
function extendStart(shot: Shot, to: Rational, sequence: CompiledSequence): SourcePatch[] | undefined {
  // The hook the shot hangs on, by the name it names: the sequence's own, where a subcomp lends the name too.
  const hook = shot.operation.anchorHook !== undefined ? hookNamed(sequence.hooks, shot.operation.anchorHook) : undefined;
  if (!hook) return undefined;
  const lead = sub(shot.start, to);
  const offset = sub(to, hook.range.start);
  if (cmp(offset, rational(0)) < 0) return undefined;
  const offsetPatch: SourcePatch = { kind: "setAttribute", target: target(shot.operation), name: "offset", value: { kind: "string", value: seconds(offset) } };
  if (shot.operation.kind !== "clip") return [durationPatch(shot.operation, add(shot.operation.duration, lead)), offsetPatch];
  const range = sourceRangeToRetime(shot.operation);
  if (!range) return undefined;
  const start = sub(range.start, toSource(shot.operation, lead));
  if (cmp(start, rational(0)) < 0) return undefined;
  return [rangePatch(shot.operation, start, range.end), offsetPatch];
}

// The compiled range is the authored one only without padding (applied on top, clamped to the
// media) or reverse (which swaps its timeline edges); those clips' fixes are left to the author.
function sourceRangeToRetime(operation: PlanOperation) {
  return operation.effects.some((effect) => effect.kind === "reverse" || effect.kind === "padding") ? undefined : operation.source?.range;
}

// Timeline time spent at the clip's speed: a 2× clip covers two source seconds per second.
function toSource(operation: PlanOperation, timeline: Rational): Rational {
  const rate = operation.effects.find((effect) => effect.kind === "speed")?.value;
  return rate ? mul(timeline, rate) : timeline;
}

function durationPatch(operation: PlanOperation, duration: Rational): SourcePatch {
  return { kind: "setAttribute", target: target(operation), name: "duration", value: { kind: "string", value: seconds(duration) } };
}

function rangePatch(operation: PlanOperation, start: Rational, end: Rational): SourcePatch {
  return { kind: "setAttribute", target: target(operation), name: "range", value: { kind: "string", value: `${seconds(start)}..${seconds(end)}` } };
}

function target(operation: PlanOperation) {
  return { sourceRange: operation.sourceMap, ...(operation.uid !== undefined ? { uid: operation.uid } : {}) };
}

/**
 * A storyline clip that plays a sentence the take says again later, word for word or in other
 * words, plays a take the creator redid: the last one is the take they meant.
 */
function retakeDiagnostics(operation: PlanOperation, facts: HostFacts): Diagnostic[] {
  const range = operation.source?.range;
  const words = operation.transcript ? transcriptFactsFor(operation.transcript.path, facts)?.words : undefined;
  if (!range || !words) return [];
  const played = words.filter((word) => cmp(word.start, range.start) >= 0 && cmp(word.end, range.end) <= 0);
  const later = words.filter((word) => cmp(word.start, range.end) >= 0);
  return sentences(played).flatMap((sentence) => {
    if (!isRetakeLine(sentence)) return [];
    const retake = lastSaid(later, sentence);
    const reworded = lastReworded(later, sentence);
    if (reworded && (!retake || cmp(reworded.start, retake.start) > 0)) {
      return [
        warning(
          "VML_RETAKE",
          `"${label(operation)}" plays "${sentence}", which the take says again later in other words; its last take starts at ${shownSeconds(reworded.start)}: "${reworded.text}". The creator redid that line: play its last take.`,
          operation,
          undefined,
          [sentence, reworded.text]
        ),
      ];
    }
    if (!retake) return [];
    return [
      warning(
        "VML_RETAKE",
        `"${label(operation)}" plays "${sentence}", which the take says again later; its last take starts at ${shownSeconds(retake.start)}. The creator redid that line: play its last take.`,
        operation,
        undefined,
        [sentence]
      ),
    ];
  });
}

/** What a storyline clip plays of its take: the take's words and the first and last it plays. */
function playedWords(operation: PlanOperation | undefined, facts: HostFacts) {
  const range = operation?.source?.range;
  const path = operation?.transcript?.path;
  const words = path ? transcriptFactsFor(path, facts)?.words : undefined;
  if (!range || !path || !words) return undefined;
  const inside = words.flatMap((word, index) => (cmp(word.start, range.start) >= 0 && cmp(word.end, range.end) <= 0 ? [index] : []));
  const first = inside[0];
  const last = inside[inside.length - 1];
  if (first === undefined || last === undefined) return undefined;
  return { path, words, first, last, sentence: sentenceNumbers(words) };
}

/**
 * A storyline clip that starts or ends inside a sentence, where the clip beside it does not carry
 * on that same sentence, plays a broken line: the viewer hears it start or stop mid-thought.
 */
function sentenceEdgeDiagnostics(storyline: PlanOperation[], index: number, facts: HostFacts): Diagnostic[] {
  const operation = storyline[index];
  const played = playedWords(operation, facts);
  if (!operation || !played) return [];
  const { words, first, last, sentence } = played;
  // A transcript written without punctuation says nothing about where its sentences end.
  if (!words.some((word) => endsSentence(word.text))) return [];
  const before = playedWords(storyline[index - 1], facts);
  const after = playedWords(storyline[index + 1], facts);
  const diagnostics: Diagnostic[] = [];

  const opening = words[first];
  const previous = words[first - 1];
  const carriedIn = before?.path === played.path && before.sentence[before.last] === sentence[first];
  if (opening && previous && !endsSentence(previous.text) && !carriedIn) {
    const start = words[sentence.indexOf(sentence[first] ?? -1)];
    diagnostics.push(
      warning(
        "VML_CUT_MID_SENTENCE",
        `"${label(operation)}" starts mid-sentence, on "${opening.text}"; that sentence starts at ${shownSeconds(start?.start ?? opening.start)} on "${start?.text ?? opening.text}". Start on the first word of a sentence.`,
        operation,
        undefined,
        [opening.text, start?.text ?? opening.text]
      )
    );
  }

  const closing = words[last];
  const next = words[last + 1];
  const carriedOut = after?.path === played.path && after.sentence[after.first] === sentence[last];
  if (closing && next && !endsSentence(closing.text) && !carriedOut) {
    const end = words[sentence.lastIndexOf(sentence[last] ?? -1)];
    diagnostics.push(
      warning(
        "VML_CUT_MID_SENTENCE",
        `"${label(operation)}" ends mid-sentence, after "${closing.text}"; that sentence ends at ${shownSeconds(end?.end ?? closing.end)} on "${end?.text ?? closing.text}". End on the last word of a sentence.`,
        operation,
        undefined,
        [closing.text, end?.text ?? closing.text]
      )
    );
  }
  return diagnostics;
}

/** Which sentence of the take each word belongs to, counted from 0. */
function sentenceNumbers(words: TranscriptWord[]): number[] {
  let current = 0;
  return words.map((word) => {
    const number = current;
    if (endsSentence(word.text)) current += 1;
    return number;
  });
}

/** The first word of the last time `sentence` is said in `words`. */
function lastSaid(words: TranscriptWord[], sentence: string): TranscriptWord | undefined {
  let found: TranscriptWord | undefined;
  for (let from = 0; from < words.length; ) {
    const index = findCue(words.slice(from), sentence);
    if (index === undefined) break;
    found = words[from + index];
    from += index + 1;
  }
  return found;
}

/** The last sentence of `words` that says `sentence` again in other words (`redoesInOtherWords`): where it starts and what it says. */
function lastReworded(words: TranscriptWord[], sentence: string): { start: Rational; text: string } | undefined {
  const span = sentenceSpans(words).filter((candidate) => redoesInOtherWords(spanText(words, candidate), sentence)).at(-1);
  const first = span ? words[span.first] : undefined;
  return span && first ? { start: first.start, text: spanText(words, span) } : undefined;
}

/** The sentences of a run of words (`sentenceSpans`). */
function sentences(words: TranscriptWord[]): string[] {
  return sentenceSpans(words).map((span) => spanText(words, span));
}

function warning(code: string, message: string, operation: PlanOperation, patches: SourcePatch[] | undefined, quotes?: string[]): Diagnostic {
  return { code, message, severity: "warning", range: operation.sourceMap, ...(patches ? { fix: patches } : {}), ...(quotes ? { quotes } : {}) };
}

function label(operation: PlanOperation): string {
  return operation.component?.name ?? operation.source?.assetId ?? operation.id;
}

function shownSeconds(value: Rational): string {
  return `${toNumber(value).toFixed(2)}s`;
}

