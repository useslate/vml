import { rational } from "../rational.js";
import type { Rational } from "../types.js";
import { child, payload, PremiereImportError, target, text, type PremiereDocument, type PremiereElement } from "./document.js";
import { FlatBuffer } from "./flatbuffer.js";

/** Premiere measures every time in ticks. */
const TICKS_PER_SECOND = 254_016_000_000;

export type PremiereSource =
  | { kind: "media"; title: string; path: string; relativePath: string | undefined; hasVideo: boolean }
  /** Media Premiere synthesizes: a graphic, black video, an adjustment layer. */
  | { kind: "generator"; title: string; adjustmentLayer: boolean }
  | { kind: "sequence"; uid: string; name: string };

export interface PremiereEffect {
  name: string;
  /** Transform values that differ from untouched, as Premiere states them: "Scale 130". */
  settings: string[];
  animated: boolean;
}

export interface PremiereText {
  lines: string[];
  font: string | undefined;
}

export interface PremiereItem {
  /** The track item's ObjectID: the handle back into the project file. */
  id: string;
  name: string;
  start: number;
  end: number;
  source: PremiereSource;
  sourceIn: number;
  speed: number | undefined;
  effects: PremiereEffect[];
  text: PremiereText | undefined;
}

export interface PremiereTransition {
  id: string;
  name: string;
  start: number;
  end: number;
  /** Whether a clip sits on each side: both means a transition between two clips. */
  outgoing: boolean;
  incoming: boolean;
}

export interface PremiereTrack {
  kind: "video" | "audio";
  /** One-based, as Premiere names it: V1, A2. */
  number: number;
  muted: boolean;
  items: PremiereItem[];
  transitions: PremiereTransition[];
}

export interface PremiereTimed {
  start: number;
  end: number;
  text: string;
}

/** Something in the edit this importer could not carry over. Never dropped silently. */
export interface PremiereUnsupported {
  id?: string;
  code: string;
  message: string;
}

export interface PremiereTimeline {
  uid: string;
  name: string;
  fps: Rational;
  width: number;
  height: number;
  duration: number;
  tracks: PremiereTrack[];
  /** The caption track, when the edit has one. */
  captions: PremiereTimed[];
  /** Premiere's own speech transcript of this sequence, word by word, when it made one. */
  words: PremiereTimed[];
  unsupported: PremiereUnsupported[];
}

export interface PremiereCandidate {
  uid: string;
  name: string;
  duration: number;
  items: number;
  /** Tracks that hold at least one item. */
  tracks: number;
  captions: number;
  /** How many other sequences place this one. */
  nestedIn: number;
}

const COMP_LENGTH = 5;

/**
 * Every sequence in the project, most likely edit first: a sequence nothing else nests,
 * with the most tracks in use, then the most items. A project carries hundreds of preset and
 * scratch sequences, so the order narrows the choice; it does not make it.
 */
export function sequenceCandidates(document: PremiereDocument): PremiereCandidate[] {
  const nestedIn = new Map<string, number>();
  const candidates: PremiereCandidate[] = [];
  for (const sequence of sequences(document)) {
    const uid = sequence.attrs.ObjectUID ?? "";
    const tracks = new Set<string>();
    const nests = new Set<string>();
    let items = 0;
    let captions = 0;
    let end = 0;
    for (const placement of placements(document, sequence)) {
      for (const element of placement.items) {
        items += 1;
        if (placement.kind === "data") captions += 1;
        tracks.add(`${placement.kind}${placement.number}`);
        end = Math.max(end, seconds(text(descendant(element, "TrackItem"), "End")));
        const nested = descendant(sourceOf(document, element), "Sequence")?.attrs.ObjectURef;
        if (nested) nests.add(nested);
      }
    }
    for (const nested of nests) nestedIn.set(nested, (nestedIn.get(nested) ?? 0) + 1);
    candidates.push({ uid, name: text(sequence, "Name") ?? "", duration: end, items, tracks: tracks.size, captions, nestedIn: 0 });
  }
  // A sequence a few seconds long is a comp (a glitch, a title), not an edit.
  const comp = (candidate: PremiereCandidate) => Number(candidate.duration < COMP_LENGTH);
  return candidates
    .map((candidate) => ({ ...candidate, nestedIn: nestedIn.get(candidate.uid) ?? 0 }))
    .sort((a, b) => comp(a) - comp(b) || Math.sign(a.nestedIn) - Math.sign(b.nestedIn) || b.tracks - a.tracks || b.items - a.items || a.uid.localeCompare(b.uid));
}

export function readTimeline(document: PremiereDocument, uid: string): PremiereTimeline {
  const sequence = document.byUid.get(uid);
  if (sequence?.tag !== "Sequence") throw new PremiereImportError(`The project has no sequence "${uid}".`);

  const unsupported: PremiereUnsupported[] = [];
  const tracks: PremiereTrack[] = [];
  const captions: PremiereTimed[] = [];
  let frame: { fps: PremiereTimeline["fps"]; width: number; height: number } | undefined;

  for (const placement of placements(document, sequence)) {
    if (placement.kind === "data") {
      for (const element of placement.items) captions.push(...readCaption(document, element, unsupported));
      continue;
    }
    if (placement.kind === "video") frame ??= readFrame(placement.group);
    const items = placement.items.flatMap((element) => readItem(document, element, unsupported) ?? []);
    tracks.push({
      kind: placement.kind,
      number: placement.number,
      muted: text(descendant(placement.track, "IsMuted")) === "true",
      items: items.sort((a, b) => a.start - b.start),
      transitions: placement.transitions.map(readTransition)
    });
  }
  if (!frame) throw new PremiereImportError(`Sequence "${uid}" has no video track group.`);

  return {
    uid,
    name: text(sequence, "Name") ?? "",
    ...frame,
    duration: Math.max(0, ...tracks.flatMap((track) => track.items.map((item) => item.end))),
    tracks,
    captions: captions.sort((a, b) => a.start - b.start),
    words: readTranscript(document, uid),
    unsupported
  };
}

function sequences(document: PremiereDocument): PremiereElement[] {
  return [...document.byUid.values()].filter((element) => element.tag === "Sequence");
}

interface Placement {
  kind: "video" | "audio" | "data";
  number: number;
  group: PremiereElement;
  track: PremiereElement;
  items: PremiereElement[];
  transitions: PremiereElement[];
}

const TRACK_GROUPS = new Map<string, Placement["kind"]>([
  ["VideoTrackGroup", "video"],
  ["AudioTrackGroup", "audio"],
  ["DataTrackGroup", "data"]
]);

function* placements(document: PremiereDocument, sequence: PremiereElement): Generator<Placement> {
  for (const entry of child(sequence, "TrackGroups")?.children ?? []) {
    const group = target(document, child(entry, "Second"));
    const kind = group ? TRACK_GROUPS.get(group.tag) : undefined;
    if (!group || !kind) continue;
    for (const pointer of descendant(group, "Tracks")?.children ?? []) {
      const track = target(document, pointer);
      if (!track) throw new PremiereImportError(`Sequence "${sequence.attrs.ObjectUID}" points at a track that is not in the project.`);
      yield {
        kind,
        number: Number(pointer.attrs.Index) + 1,
        group,
        track,
        items: trackItems(document, child(descendant(track, "ClipItems"), "TrackItems")),
        transitions: trackItems(document, child(descendant(track, "TransitionItems"), "TrackItems"))
      };
    }
  }
}

function trackItems(document: PremiereDocument, list: PremiereElement | undefined): PremiereElement[] {
  return (list?.children ?? []).flatMap((pointer) => target(document, pointer) ?? []);
}

function readFrame(group: PremiereElement): { fps: PremiereTimeline["fps"]; width: number; height: number } {
  const ticksPerFrame = Number(text(descendant(group, "FrameRate")));
  const [, , width, height] = (text(group, "FrameRect") ?? "").split(",").map(Number);
  if (!ticksPerFrame || !width || !height) throw new PremiereImportError("The sequence does not state its frame rate and size.");
  return { fps: rational(TICKS_PER_SECOND, ticksPerFrame), width, height };
}

/** The media or sequence source object a track item plays, through its sub clip and clip. */
function sourceOf(document: PremiereDocument, item: PremiereElement): PremiereElement | undefined {
  return target(document, child(clipOf(document, item)?.body, "Source"));
}

function clipOf(document: PremiereDocument, item: PremiereElement): { object: PremiereElement; body: PremiereElement | undefined; name: string } | undefined {
  const subClip = target(document, descendant(item, "SubClip"));
  const object = target(document, child(subClip, "Clip"));
  if (!object) return undefined;
  // A VideoClip or AudioClip wraps the `Clip` that holds the cut; a RemixClip wraps one deeper.
  return { object, body: descendant(object, "Clip"), name: text(subClip, "Name") ?? "" };
}

function readItem(document: PremiereDocument, element: PremiereElement, unsupported: PremiereUnsupported[]): PremiereItem | undefined {
  const id = element.attrs.ObjectID ?? "";
  const span = descendant(element, "TrackItem");
  const start = seconds(text(span, "Start"));
  const end = seconds(text(span, "End"));
  const clip = clipOf(document, element);
  const source = readSource(document, clip);
  if (!clip || !source) {
    unsupported.push({ id, code: "premiere.item.source", message: `The item at ${clock(start)}–${clock(end)} names no media or sequence this importer can follow.` });
    return undefined;
  }

  const speed = Number(text(clip.body, "PlaybackSpeed") ?? 1);
  const sourceIn = seconds(text(clip.body, "InPoint"));
  const effects = readEffects(document, element);
  if (clip.object.tag === "RemixClip") {
    effects.push({ name: "Remix", settings: [], animated: false });
    unsupported.push({ id, code: "premiere.item.remix", message: `"${clip.name}" was retimed with Remix; its source range is the original clip's, not what plays.` });
  }
  // Premiere keeps the speed positive and says the direction beside it.
  if (speed < 0 || text(clip.body, "PlayBackwards") === "true") unsupported.push({ id, code: "premiere.item.reverse", message: `"${clip.name}" plays in reverse; it is recorded as forward at ${Math.abs(speed)}x.` });
  if (text(clip.object, "FrameHold") !== undefined) unsupported.push({ id, code: "premiere.item.frame_hold", message: `"${clip.name}" holds one frame of its source for as long as it is on screen; it is recorded as footage playing.` });
  for (const effect of effects) {
    if (effect.animated) unsupported.push({ id, code: "premiere.effect.animation", message: `"${clip.name}": ${effect.name} is keyframed; the keyframes are not carried over.` });
  }

  return {
    id,
    name: clip.name,
    start,
    end,
    source,
    sourceIn,
    speed: speed === 1 ? undefined : Math.abs(speed),
    effects,
    text: readGraphicText(document, element, unsupported)
  };
}

function readSource(document: PremiereDocument, clip: ReturnType<typeof clipOf>): PremiereSource | undefined {
  const source = target(document, child(clip?.body, "Source"));
  const nested = target(document, descendant(source, "Sequence"));
  if (nested) return { kind: "sequence", uid: nested.attrs.ObjectUID ?? "", name: text(nested, "Name") ?? "" };
  const media = target(document, descendant(source, "Media"));
  if (!clip || !media) return undefined;
  const title = text(media, "Title") ?? clip.name;
  const path = text(media, "FilePath") ?? "";
  // A generator's "path" is a number naming the synthesizer, never a file.
  if (!path.includes("/") && !path.includes("\\")) return { kind: "generator", title, adjustmentLayer: text(clip.object, "AdjustmentLayer") === "true" };
  return { kind: "media", title, path, relativePath: text(media, "RelativePath"), hasVideo: child(media, "VideoStream") !== undefined };
}

// The transform values worth reading back, with what each holds when untouched.
const UNTOUCHED: Record<string, number[]> = {
  Position: [0.5, 0.5],
  Scale: [100],
  "Scale Height": [100],
  Rotation: [0],
  Opacity: [100],
  Left: [0],
  Top: [0],
  Right: [0],
  Bottom: [0]
};

function filters(document: PremiereDocument, item: PremiereElement): PremiereElement[] {
  const chain = target(document, child(descendant(item, "ComponentOwner"), "Components"));
  return (descendant(chain, "Components")?.children ?? []).flatMap((pointer) => {
    const filter = target(document, pointer);
    return filter?.tag === "VideoFilterComponent" && text(filter, "Component", "Bypass") !== "true" ? filter : [];
  });
}

function parameters(document: PremiereDocument, filter: PremiereElement): PremiereElement[] {
  return (child(filter, "Component", "Params")?.children ?? []).flatMap((pointer) => target(document, pointer) ?? []);
}

function readEffects(document: PremiereDocument, item: PremiereElement): PremiereEffect[] {
  return filters(document, item).flatMap((filter) => {
    // The text effect is the graphic's text itself; `readGraphicText` reads it.
    if (text(filter, "MatchName") === TEXT_EFFECT) return [];
    const params = parameters(document, filter);
    const settings = params.flatMap((param) => {
      const name = text(param, "Name");
      const untouched = name ? UNTOUCHED[name] : undefined;
      // A keyframe reads "<time>,<value>,…"; a point's value is "x:y".
      const value = (text(param, "StartKeyframe") ?? "").split(",")[1]?.split(":").map(Number);
      if (!name || !untouched || !value || value.length !== untouched.length || value.some(Number.isNaN)) return [];
      return value.every((part, index) => Math.abs(part - (untouched[index] ?? 0)) < 0.0005) ? [] : `${name} ${value.map(rounded).join(" ")}`;
    });
    const animated = params.some((param) => text(param, "IsTimeVarying") === "true");
    // Motion and opacity sit on every clip, and a transform can be applied and left alone:
    // each is an effect only once it changes something.
    const passive = text(filter, "Component", "Intrinsic") === "true" || TRANSFORMS.has(text(filter, "MatchName") ?? "");
    if (passive && settings.length === 0 && !animated) return [];
    return { name: text(filter, "Component", "DisplayName") ?? text(filter, "MatchName") ?? "Effect", settings, animated };
  });
}

const TEXT_EFFECT = "AE.ADBE Text";
const TRANSFORMS = new Set(["AE.ADBE Geometry2", "AE.ADBE AECrop", "AE.ADBE Vector Motion"]);

function readGraphicText(document: PremiereDocument, item: PremiereElement, unsupported: PremiereUnsupported[]): PremiereText | undefined {
  const layers = filters(document, item)
    .filter((filter) => text(filter, "MatchName") === TEXT_EFFECT)
    .flatMap((filter) => parameters(document, filter).filter((param) => text(param, "Name") === "Source Text"))
    .flatMap((param) => decodeText(payload(document, child(param, "StartKeyframeValue")), item.attrs.ObjectID ?? "", unsupported) ?? []);
  const first = layers[0];
  return first ? { lines: layers.flatMap((layer) => layer.lines), font: first.font } : undefined;
}

function readCaption(document: PremiereDocument, element: PremiereElement, unsupported: PremiereUnsupported[]): PremiereTimed[] {
  const span = descendant(element, "TrackItem");
  const lines = (child(element, "BlockVector")?.children ?? []).flatMap((pointer) => {
    const block = target(document, pointer);
    return decodeText(payload(document, child(block, "FormattedTextData")), element.attrs.ObjectID ?? "", unsupported)?.lines ?? [];
  });
  return lines.length > 0 ? [{ start: seconds(text(span, "Start")), end: seconds(text(span, "End")), text: lines.join(" ") }] : [];
}

const TEXT_ENVELOPE = 0x11223344;

/**
 * Graphic and caption text: a 12-byte envelope (body length, then a magic number), then a
 * FlatBuffer whose root holds the paragraphs and the fonts they use.
 */
function decodeText(bytes: Buffer | undefined, id: string, unsupported: PremiereUnsupported[]): PremiereText | undefined {
  const undecoded = (): undefined => {
    unsupported.push({ id, code: "premiere.text.undecoded", message: "This item's text is stored in a form this importer does not read." });
    return undefined;
  };
  if (!bytes || bytes.length < 16 || bytes.readUInt32LE(8) !== TEXT_ENVELOPE) return undecoded();
  const buffer = new FlatBuffer(bytes.subarray(0, 12 + Number(bytes.readBigUInt64LE(0))));
  const content = buffer.child(12 + buffer.u32(12), 0);
  const paragraphs = content === undefined ? undefined : buffer.child(content, 0);
  if (content === undefined || paragraphs === undefined) return undecoded();

  const tables = buffer.items(paragraphs);
  const fonts = buffer.child(content, 1);
  return {
    lines: tables.flatMap((paragraph) => {
      const line = buffer.child(paragraph, 0);
      return line === undefined ? [] : buffer.string(line);
    }),
    font: fonts === undefined ? undefined : buffer.items(fonts).map((font) => buffer.string(font))[0]
  };
}

/**
 * Premiere's transcript of a sequence hangs off the sequence's own master clip: one of that
 * master clip's clips plays the sequence, another is the transcript.
 */
function readTranscript(document: PremiereDocument, uid: string): PremiereTimed[] {
  for (const masterClip of document.byUid.values()) {
    if (masterClip.tag !== "MasterClip") continue;
    const clips = (child(masterClip, "Clips")?.children ?? []).flatMap((pointer) => target(document, pointer) ?? []);
    const playsSequence = clips.some((clip) => descendant(target(document, child(descendant(clip, "Clip"), "Source")), "Sequence")?.attrs.ObjectURef === uid);
    const transcript = clips.map((clip) => target(document, child(clip, "TranscriptTextSegments"))).find((found) => found !== undefined);
    const bytes = playsSequence ? payload(document, child(transcript, "TranscriptData")) : undefined;
    if (bytes) return decodeTranscript(new FlatBuffer(bytes));
  }
  return [];
}

function decodeTranscript(buffer: FlatBuffer): PremiereTimed[] {
  const content = buffer.child(buffer.u32(0), 0);
  const paragraphs = content === undefined ? undefined : buffer.child(content, 0);
  if (paragraphs === undefined) return [];
  return buffer.items(paragraphs).flatMap((paragraph) => {
    const words = buffer.child(paragraph, 3);
    return (words === undefined ? [] : buffer.items(words)).flatMap((word) => {
      const spoken = buffer.child(word, 2);
      if (spoken === undefined) return [];
      const start = ticksAt(buffer, word, 0);
      return { start, end: start + ticksAt(buffer, word, 1), text: buffer.string(spoken) };
    });
  });
}

function ticksAt(buffer: FlatBuffer, table: number, index: number): number {
  const at = buffer.field(table, index);
  return at === undefined ? 0 : Number(buffer.i64(at)) / TICKS_PER_SECOND;
}

function readTransition(element: PremiereElement): PremiereTransition {
  const body = child(element, "TransitionTrackItem");
  return {
    id: element.attrs.ObjectID ?? "",
    name: text(body, "DisplayName") ?? text(body, "MatchName") ?? "Transition",
    start: seconds(text(body, "TrackItem", "Start")),
    end: seconds(text(body, "TrackItem", "End")),
    outgoing: text(body, "HasOutgoingClip") === "true",
    incoming: text(body, "HasIncomingClip") === "true"
  };
}

/** The first descendant named `name`, nearest first. */
function descendant(element: PremiereElement | undefined, name: string): PremiereElement | undefined {
  for (let level = element?.children ?? []; level.length > 0; level = level.flatMap((candidate) => candidate.children)) {
    const found = level.find((candidate) => candidate.tag === name);
    if (found) return found;
  }
  return undefined;
}

function seconds(ticks: string | undefined): number {
  return Number(ticks ?? 0) / TICKS_PER_SECOND;
}

function rounded(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** What is said in a sequence: Premiere's own transcript of it, else its caption track. */
export function speech(timeline: PremiereTimeline): PremiereTimed[] {
  return timeline.words.length > 0 ? timeline.words : timeline.captions;
}

/** A track as Premiere names it: V1, A2. */
export function trackLabel(track: PremiereTrack): string {
  return `${track.kind === "video" ? "V" : "A"}${track.number}`;
}

/** A time as an editor reads it: 1:23.4. */
export function clock(time: number): string {
  const minutes = Math.floor(time / 60);
  return `${minutes}:${(time - minutes * 60).toFixed(1).padStart(4, "0")}`;
}
