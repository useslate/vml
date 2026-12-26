import { BUILT_IN_BUSES } from "./audio-defaults.js";
import { compileClasses } from "./classes.js";
import { isSupportedAnimationEasing, validateAnimationValues } from "./animation.js";
import { error, warning } from "./diagnostics.js";
import { attr, compactLines, compactText, decodeJsxEntities, elements, identifierAttr, stringAttr, textContent } from "./parser.js";
import { add, cmp, max, parseDuration, parsePlaybackRate, parseRange, rational, sub, toNumber } from "./rational.js";
import { defaultProfile, namedProfiles, parseFrameRate } from "./profiles.js";
import type {
  AnimationIntent,
  AttributeValue,
  VisualEffect,
  GradeEffect,
  Correction,
  ColorKey,
  EqBand,
  LogEncoding,
  VoiceProcessors,
  WheelName,
  WheelPush,
  ToneChannel,
  ColorGrade,
  MaskIntent,
  ComponentElementOffsets,
  CropInsets,
  Diagnostic,
  HostFacts,
  JsonValue,
  Keyframe,
  LayoutIntent,
  ProjectGraph,
  Rational,
  RegionPreset,
  RenderRect,
  ShapeIntent,
  SourceDocument,
  SourceRange,
  StyleIntent,
  TimeRange,
  TranscriptDocument,
  TrackDefinition,
  TransformIntent,
  TransitionKind,
  TypographyIntent,
  BackdropIntent,
  VmlAttribute,
  VisualIntent,
  VmlElement,
  VmlNode,
  VideoProfile
} from "./types.js";
import { TRANSITION_KINDS } from "./types.js";
import { resolveMulticamClock, type MulticamClock } from "./multicam.js";
import { mediaKind } from "./media-kind.js";
import { COLOR_PARAMETER_NAMES, colorEffect, correctionProblem, HUE_CURVE_CHANGES, isWheelPush, LOG_ENCODINGS, TONE_CHANNELS, visualEffectProblem, WHEEL_LIMIT, WHEEL_NAMES } from "./color-grade.js";
import { effectKeyProblem, maskKeyProblem, tracksProblem } from "./grade-keys.js";
import { gradeIsNew, gradeOverflows, gradeSize, tooMuchGrade } from "./grade-stages.js";
import { compressorProblem, deEsserProblem, EQ_DEFAULT_Q, eqProblem, LOUDNESS_LIMITS } from "./voice-processors.js";
import { parseObjectPosition } from "./object-position.js";

export interface AssetDefinition {
  id: string;
  file: string;
  slate?: string;
  /** The item of a photo library its file was brought in from, by the library's own name for it. */
  photo?: string;
  transcript?: string;
  note?: string;
  prompt?: string;
  duration?: string;
  aspect?: string;
  images?: string[];
  moments: MomentDefinition[];
  sound?: SoundDefinition;
  /** How far the noise of its sound is taken away wherever it plays, 0..1; with `cleanupEcho`, its echo too. */
  cleanup?: number;
  cleanupEcho?: boolean;
  /** The camera's log its picture is encoded in. */
  log?: LogEncoding;
  processors?: VoiceProcessors;
  element: VmlElement;
}

/** The separate recording a camera asset's clips play in place of the camera's own sound. */
export interface SoundDefinition {
  ref: string;
  /** The second of the recording at which the asset's first frame falls: recording time = asset time + offset. */
  offset: Rational;
  element: VmlElement;
}

export interface MulticamDefinition {
  id: string;
  sync: "manual" | "timecode";
  audio?: string;
  angles: { id: string; ref: string; offset?: string; timecodeFrameRate?: Rational; element: VmlElement }[];
  element: VmlElement;
}

export function projectMulticamClock(project: ResolvedProject, definition: MulticamDefinition, facts?: HostFacts): MulticamClock {
  const audioAngle = definition.audio ?? definition.angles[0]?.id;
  return resolveMulticamClock({ id: definition.id, sync: definition.sync, ...(audioAngle ? { audioAngle } : {}), angles: definition.angles.map((angle) => {
    const media = facts?.assets?.[angle.ref];
    const video = media?.videoStreams?.find((stream) => stream.default) ?? media?.videoStreams?.[0];
    const frameRate = angle.timecodeFrameRate ?? video?.frameRate ?? video?.averageFrameRate;
    const timecode = media?.timecode ?? video?.timecode ?? media?.audioStreams?.find((stream) => stream.default)?.timecode;
    return { id: angle.id, assetId: angle.ref, ...(angle.offset !== undefined ? { offset: parseDuration(angle.offset, project.profile) } : {}), ...(timecode ? { timecode } : {}), ...(frameRate ? { timecodeFrameRate: frameRate } : {}) };
  }) });
}

export interface MomentDefinition {
  id: string;
  /** A stretch of the source; or, for an instant (a hit, a beat), `at`. */
  range?: string;
  at?: string;
  text?: string;
  element: VmlElement;
}

/** A moment's span of the source: an instant spans nothing, from its `at` to its `at`. */
export function momentRange(moment: MomentDefinition): TimeRange | undefined {
  if (moment.range !== undefined) return parseRange(moment.range);
  if (moment.at === undefined) return undefined;
  const at = parseDuration(moment.at);
  return { start: at, end: at };
}

/** The anchors the moments of footage are where an item with an id plays it: `id.moment`. */
export function momentAnchors(id: string, ref: string, assets: ReadonlyMap<string, AssetDefinition>): string[] {
  return (assets.get(ref)?.moments ?? []).map((moment) => `${id}.${moment.id}`);
}

/** The anchors an item with an id is once placed: its id, and `id.moment` for the footage it plays. */
export function itemAnchors(id: string | undefined, footage: string | undefined, assets: ReadonlyMap<string, AssetDefinition>): string[] {
  return id === undefined ? [] : [id, ...(footage !== undefined ? momentAnchors(id, footage, assets) : [])];
}

/** The anchors a storyline item is: its id, the moments it plays, and the segment it says under its name. */
export function storylineAnchors(sequence: SequenceDefinition, item: TimelineItem, project: Pick<ResolvedProject, "assets" | "transcripts">): string[] {
  return anchorsSaying(item, exposedHooks(sequence, project), project.assets);
}

function anchorsSaying(item: TimelineItem, hooks: ReturnType<typeof exposedHooks>, assets: ReadonlyMap<string, AssetDefinition>): string[] {
  const said = hooks.filter((hook) => hook.source === item.element.range);
  return [...itemAnchors("id" in item ? item.id : undefined, item.kind === "clip" ? item.ref : undefined, assets), ...said.map((hook) => hook.id)];
}

/** Every name a sequence's own storyline items and beats give an anchor: a paragraph's name gives way to these. */
export function authoredAnchorNames(sequence: SequenceDefinition, project: Pick<ResolvedProject, "assets" | "transcripts">): Set<string> {
  const hooks = exposedHooks(sequence, project);
  return new Set([...sequence.storyline.flatMap((item) => anchorsSaying(item, hooks, project.assets)), ...sequence.beats.map((beat) => beat.id)]);
}

/** The anchors a connected item is once placed. */
export function connectedAnchors(item: TimelineItem, assets: ReadonlyMap<string, AssetDefinition>): string[] {
  return itemAnchors("id" in item ? item.id : undefined, item.kind === "clip" ? item.ref : undefined, assets);
}

/**
 * The anchors each connected item and anchored sound with an id is once placed, by element. A name
 * the sequence already gives an anchor (what its storyline says, its storyline items' ids and
 * moments, a paragraph, a beat) or that an item written before it takes stays that one's: the item
 * is no anchor under it. Projects written before connected items were anchors reused those names
 * freely, and keep compiling as they did.
 */
export function placedAnchors(sequence: SequenceDefinition, project: Pick<ResolvedProject, "assets" | "transcripts">): Map<VmlElement, string[]> {
  const taken = new Set([
    ...exposedHooks(sequence, project).map((hook) => hook.id),
    ...authoredAnchorNames(sequence, project),
    ...sequence.storyline.flatMap((item) => paragraphOf(item) ?? [])
  ]);
  const anchors = new Map<VmlElement, string[]>();
  const own = (element: VmlElement, id: string | undefined, footage: string | undefined) => {
    const names = id === undefined || taken.has(id) ? [] : itemAnchors(id, footage, project.assets).filter((name) => !taken.has(name));
    names.forEach((name) => taken.add(name));
    anchors.set(element, names);
  };
  // In the order they are written, connected items and sound alike.
  const placed = [
    ...sequence.connected.map((item) => ({ element: item.element, id: "id" in item ? item.id : undefined, footage: item.kind === "clip" ? item.ref : undefined })),
    ...sequence.audio.map((track) => ({ element: track.element, id: track.id, footage: track.ref }))
  ].sort((left, right) => left.element.range.start.offset - right.element.range.start.offset);
  for (const { element, id, footage } of placed) own(element, id, footage);
  return anchors;
}

export interface SegmentDefinition {
  id: string;
  uid?: string | undefined;
  className?: string | undefined;
  stackOrder?: number | undefined;
  edit?: string | undefined;
  captionText?: string;
  /** Per-segment caption visibility; overrides the sequence's <Captions default>. */
  captions?: boolean | undefined;
  /** A clip playing the segment is switched off unless it sets its own `enabled`. */
  enabled?: boolean | undefined;
  hook: boolean;
  text: string;
  visual?: VisualIntent | undefined;
  visualEffects?: GradeEffect[];
  masks?: MaskIntent[];
  transform?: TransformIntent | undefined;
  layout?: LayoutIntent | undefined;
  style?: StyleIntent | undefined;
  typography?: TypographyIntent | undefined;
  animations?: AnimationIntent[] | undefined;
  element: VmlElement;
  transcriptPath: string;
}

export interface TranscriptDefinition {
  path: string;
  document: TranscriptDocument;
  segments: SegmentDefinition[];
}

export interface AudioRouting {
  channels?: number[];
  bus?: string;
  pan?: number;
  mute?: boolean;
}

export interface BusDefinition {
  id: string;
  route?: string;
  gain?: number;
  pan?: number;
  mute?: boolean;
  under?: string;
  limiter?: number;
  release?: string;
  duck?: BusDuck;
  /** LUFS, on the master. */
  loudness?: number;
  /** dBTP, on the master. */
  ceiling?: number;
  animations?: AnimationIntent[];
  element: VmlElement;
}

/** How a bus ducks under another, where it says so itself. */
export interface BusDuck {
  /** Decibels it steps back. */
  by?: number;
  /** Goes by what is heard on the bus above it, or by the words said there, rather than by where its items are placed. */
  follow?: "speech" | "words";
  attack?: Rational;
  release?: Rational;
}

interface TimelinePresentation {
  routing?: AudioRouting;
  uid?: string | undefined;
  trackId?: string | undefined;
  layer?: string | undefined;
  stackOrder?: number | undefined;
  enabled?: boolean | undefined;
  locked?: boolean | undefined;
  gain?: number | undefined;
  visual?: VisualIntent | undefined;
  visualEffects?: GradeEffect[];
  masks?: MaskIntent[];
  transform?: TransformIntent | undefined;
  layout?: LayoutIntent | undefined;
  style?: StyleIntent | undefined;
  typography?: TypographyIntent | undefined;
  backdrop?: BackdropIntent | undefined;
  animations?: AnimationIntent[] | undefined;
}

/** What an adjustment takes of an item's presentation: no sound, and nothing that places a picture of its own. */
type AdjustmentPresentation = Omit<TimelinePresentation, "routing" | "gain" | "transform" | "layout" | "typography">;

export type TimelineItem =
  | {
      kind: "transcript";
      refPath: string;
      element: VmlElement;
    }
  | {
      kind: "clip";
      routing?: AudioRouting;
      ref: string;
      /** Optional anchor id: exposes this storyline clip as a hook for connected items. */
      id?: string;
      uid?: string | undefined;
      range?: string | undefined;
      moment?: string | undefined;
      segment?: string | undefined;
      className?: string | undefined;
      edit?: string | undefined;
      /** Corrected wording for the words a range clip plays (`words=`). */
      captionText?: string | undefined;
      /** The story paragraph a storyline clip records. */
      block?: string | undefined;
      /** Caption visibility for this clip; overrides the sequence's <Captions default>. */
      captions?: boolean | undefined;
      /** Whether the clip's own audio plays. Storyline clips default on, connected clips off. */
      audio?: boolean | undefined;
      audioSettings?: Pick<AudioDefinition, "autoLevel" | "under" | "fadeIn" | "fadeOut">;
      trackId?: string | undefined;
      layer?: string | undefined;
      stackOrder?: number | undefined;
      enabled?: boolean | undefined;
      locked?: boolean | undefined;
      gain?: number | undefined;
      offset?: string | undefined;
      on?: string | undefined;
      /** Numeric playback rate, e.g. "50%", "200%", "2x", "0.5". */
      speed?: string | undefined;
      /** Preset playback intent: "slow" | "fast" | "reverse". */
      playback?: string | undefined;
      angle?: string;
      audioAngle?: string;
      visual?: VisualIntent | undefined;
  visualEffects?: GradeEffect[];
  masks?: MaskIntent[];
      transform?: TransformIntent | undefined;
      layout?: LayoutIntent | undefined;
      style?: StyleIntent | undefined;
      typography?: TypographyIntent | undefined;
      animations?: AnimationIntent[] | undefined;
      element: VmlElement;
    }
  | {
      kind: "gap";
      uid?: string;
      duration: string;
      element: VmlElement;
    }
  | {
      /** A story paragraph as written. It holds its place on the storyline until clips record it. */
      kind: "draft";
      uid?: string | undefined;
      block?: string | undefined;
      text: string;
      duration?: string | undefined;
      element: VmlElement;
    }
  | {
      kind: "heading";
      block?: string | undefined;
      level: number;
      text: string;
      element: VmlElement;
    }
  | {
      kind: "transition";
      transitionKind: TransitionKind;
      duration: string;
      easing?: string | undefined;
      params?: Record<string, JsonValue> | undefined;
      element: VmlElement;
    }
  | {
      kind: "title";
      text: string;
      /** Optional anchor id: exposes this storyline title as a hook for connected items. */
      id?: string;
      uid?: string | undefined;
      duration?: string | undefined;
      className?: string | undefined;
      trackId?: string | undefined;
      layer?: string | undefined;
      stackOrder?: number | undefined;
      enabled?: boolean | undefined;
      locked?: boolean | undefined;
      offset?: string | undefined;
      on?: string | undefined;
      visual?: VisualIntent | undefined;
  visualEffects?: GradeEffect[];
  masks?: MaskIntent[];
      transform?: TransformIntent | undefined;
      layout?: LayoutIntent | undefined;
      style?: StyleIntent | undefined;
      typography?: TypographyIntent | undefined;
      backdrop?: BackdropIntent | undefined;
      animations?: AnimationIntent[] | undefined;
      element: VmlElement;
    }
  | {
      kind: "text";
      text: string;
      id?: string;
      uid?: string | undefined;
      duration?: string | undefined;
      className?: string | undefined;
      trackId?: string | undefined;
      layer?: string | undefined;
      stackOrder?: number | undefined;
      enabled?: boolean | undefined;
      locked?: boolean | undefined;
      offset?: string | undefined;
      on?: string | undefined;
      visual?: VisualIntent | undefined;
  visualEffects?: GradeEffect[];
  masks?: MaskIntent[];
      transform?: TransformIntent | undefined;
      layout?: LayoutIntent | undefined;
      style?: StyleIntent | undefined;
      typography?: TypographyIntent | undefined;
      backdrop?: BackdropIntent | undefined;
      animations?: AnimationIntent[] | undefined;
      element: VmlElement;
    }
  | {
      kind: "image";
      ref: string;
      id?: string;
      uid?: string | undefined;
      range?: string | undefined;
      duration?: string | undefined;
      className?: string | undefined;
      trackId?: string | undefined;
      layer?: string | undefined;
      stackOrder?: number | undefined;
      enabled?: boolean | undefined;
      locked?: boolean | undefined;
      offset?: string | undefined;
      on?: string | undefined;
      visual?: VisualIntent | undefined;
  visualEffects?: GradeEffect[];
  masks?: MaskIntent[];
      transform?: TransformIntent | undefined;
      layout?: LayoutIntent | undefined;
      style?: StyleIntent | undefined;
      animations?: AnimationIntent[] | undefined;
      element: VmlElement;
    }
  | {
      kind: "shape";
      shape: ShapeIntent;
      id?: string;
      uid?: string | undefined;
      duration?: string | undefined;
      className?: string | undefined;
      trackId?: string | undefined;
      layer?: string | undefined;
      stackOrder?: number | undefined;
      enabled?: boolean | undefined;
      locked?: boolean | undefined;
      offset?: string | undefined;
      on?: string | undefined;
      visual?: VisualIntent | undefined;
  visualEffects?: GradeEffect[];
  masks?: MaskIntent[];
      transform?: TransformIntent | undefined;
      layout?: LayoutIntent | undefined;
      style?: StyleIntent | undefined;
      animations?: AnimationIntent[] | undefined;
      element: VmlElement;
    }
  | ({
      /** Processes the footage beneath it, in its window, without drawing anything itself. */
      kind: "adjustment";
      id?: string | undefined;
      duration?: string | undefined;
      offset?: string | undefined;
      on?: string | undefined;
      element: VmlElement;
    } & AdjustmentPresentation)
  | {
      kind: "sequence";
      /** Names the placement: a parent reaches what it lends under `id.name`, and the placement is an anchor itself. */
      id?: string | undefined;
      range?: string;
      speed?: string;
      refName: string;
      refPath: string;
      uid?: string | undefined;
      trackId?: string | undefined;
      layer?: string | undefined;
      stackOrder?: number | undefined;
      enabled?: boolean | undefined;
      locked?: boolean | undefined;
      offset?: string | undefined;
      on?: string | undefined;
      visual?: VisualIntent | undefined;
  visualEffects?: GradeEffect[];
  masks?: MaskIntent[];
      transform?: TransformIntent | undefined;
      layout?: LayoutIntent | undefined;
      style?: StyleIntent | undefined;
      animations?: AnimationIntent[] | undefined;
      element: VmlElement;
    }
  | {
      kind: "component";
      name: string;
      props: Record<string, unknown>;
      elements?: ComponentElementOffsets | undefined;
      /** Optional anchor id: exposes this storyline component as a hook for connected items. */
      id?: string;
      /** The paragraph a storyline title stands for: it plays in place of what was written. */
      block?: string | undefined;
      uid?: string | undefined;
      duration?: string | undefined;
      trackId?: string | undefined;
      layer?: string | undefined;
      stackOrder?: number | undefined;
      enabled?: boolean | undefined;
      locked?: boolean | undefined;
      offset?: string | undefined;
      on?: string | undefined;
      visual?: VisualIntent | undefined;
  visualEffects?: GradeEffect[];
  masks?: MaskIntent[];
      transform?: TransformIntent | undefined;
      layout?: LayoutIntent | undefined;
      style?: StyleIntent | undefined;
      animations?: AnimationIntent[] | undefined;
      element: VmlElement;
    };

/**
 * Whether a storyline clip tells part of the story: it plays a cut of a take that has words,
 * heard. A whole asset placed uncut, or a muted clip, is presentation.
 */
export function isStoryClip(item: Extract<TimelineItem, { kind: "clip" }>, assets: ReadonlyMap<string, AssetDefinition>): boolean {
  return assets.get(item.ref)?.transcript !== undefined && (item.range !== undefined || item.segment !== undefined) && item.audio !== false;
}

/** Story paragraphs that something on the storyline plays: the clips that record them, or a title that stands for one. */
export function playedBlocks(storyline: readonly TimelineItem[], assets: ReadonlyMap<string, AssetDefinition>): Set<string> {
  return new Set(
    storyline.flatMap((item) => {
      const plays = (item.kind === "clip" && isStoryClip(item, assets)) || item.kind === "component";
      return plays && item.block ? [item.block] : [];
    })
  );
}

/**
 * How long what is hung on each hook runs, for what says so itself — a clip's range, a
 * graphic's duration: the time a paragraph with no words holds its place for, so that what
 * it shows (a breather, an establishing shot) has somewhere to play.
 */
export function hungExtents(connected: readonly TimelineItem[], profile: VideoProfile = defaultProfile): Map<string, Rational> {
  const extents = new Map<string, Rational>();
  for (const item of connected) {
    let hung: { on: string | undefined; offset: string | undefined; length: Rational | undefined } | undefined;
    if (item.kind === "clip") {
      const range = item.range !== undefined ? parseRange(item.range, profile) : undefined;
      hung = { on: item.on, offset: item.offset, length: range ? sub(range.end, range.start) : undefined };
    } else if (item.kind === "image" || item.kind === "title" || item.kind === "text" || item.kind === "shape" || item.kind === "component") {
      hung = { on: item.on, offset: item.offset, length: item.duration !== undefined ? parseDuration(item.duration, profile) : undefined };
    }
    if (!hung || hung.on === undefined || hung.length === undefined) continue;
    const end = add(hung.offset !== undefined ? parseDuration(hung.offset, profile) : rational(0), hung.length);
    const known = extents.get(hung.on);
    extents.set(hung.on, known ? max(known, end) : end);
  }
  return extents;
}

/**
 * Whether a storyline item is an operation of the compiled sequence. A transition joins its
 * neighbours and a heading only marks a place; a draft holds its place until something plays
 * its paragraph — the clips that record it, or a title that stands for it — it then stays in
 * the source as what was written — and only while it has words to say or something hung on
 * it to show (`hung`, by paragraph).
 */
export function isStorylineOperation(item: TimelineItem, played: ReadonlySet<string>, hung: ReadonlyMap<string, Rational>): boolean {
  if (item.kind === "transition" || item.kind === "heading") return false;
  if (item.kind === "draft") {
    if (item.block !== undefined && played.has(item.block)) return false;
    return wordCount(item.text) > 0 || (item.block !== undefined && hung.has(item.block));
  }
  return true;
}

export function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

export interface BeatDefinition {
  id: string;
  /** Absolute anchor, measured from sequence start (e.g. "0.5s"). */
  at?: string;
  /** Relational anchor: the id of another hook this beat follows. */
  after?: string;
  /** The hook this beat names, its span kept: a stretch of speech, a moment, an item, or the words of it in `word`. */
  on?: string;
  /** A phrase spoken during the `on` hook: the beat spans the words that say it. */
  word?: string;
  /** Which saying of `word`, first by default. */
  occurrence?: number;
  /** Lent to a parent that places this sequence: it can name the beat as its own anchor. */
  export?: boolean;
  /** Delay applied after the `at` time or the referenced hook's end. */
  offset?: string | undefined;
  element: VmlElement;
}

export interface AudioDefinition {
  routing?: AudioRouting;
  animations?: AnimationIntent[];
  ref: string;
  uid?: string;
  id?: string;
  role: string;
  /** Hook id to anchor on; absent means the audio spans the whole sequence (a bed). */
  on?: string | undefined;
  offset?: string | undefined;
  range?: string | undefined;
  /** Playback gain 0..1; absent uses the role default. */
  gain?: number;
  /** How far to even out the track's loud and quiet passages, 0..1, before its gain applies. */
  autoLevel?: number;
  /** Ducking intent (e.g. under="dialogue"); the renderer sidechains. */
  under?: string;
  fadeIn?: string;
  fadeOut?: string;
  enabled?: boolean | undefined;
  element: VmlElement;
}

export interface CaptionsDefinition {
  component: string;
  wordsPerChunk: number;
  maxChars?: number;
  pauseBreak?: Rational | false;
  breaks?: "phrases";
  /** Whether segments caption unless they opt out (`default="on"`, the default) or in. */
  defaultOn: boolean;
  offsetY?: number | string;
  props: Record<string, JsonValue>;
  uid?: string;
  element: VmlElement;
}

export interface SequenceDefinition {
  id: string;
  frameRate?: Rational;
  size?: { width: number; height: number };
  timecodeStart?: string;
  audioOutput?: { sampleRate: number; channels: 1 | 2 };
  uid?: string | undefined;
  name?: string;
  output?: string;
  documentPath: string;
  element: VmlElement;
  tracks: TrackDefinition[];
  storyline: TimelineItem[];
  connected: TimelineItem[];
  beats: BeatDefinition[];
  audio: AudioDefinition[];
  buses: BusDefinition[];
  captions?: CaptionsDefinition;
}

export interface ProjectDefinition {
  id?: string;
  uid?: string | undefined;
  name?: string;
  description?: string;
  defaultOutput?: string;
  element: VmlElement;
}

export interface OutputDefinition {
  profile?: string;
  background?: string;
  element: VmlElement;
}

export interface ResolvedProject {
  profile: VideoProfile;
  graph: ProjectGraph;
  diagnostics: Diagnostic[];
  assets: Map<string, AssetDefinition>;
  multicams: Map<string, MulticamDefinition>;
  transcripts: Map<string, TranscriptDefinition>;
  sequences: Map<string, SequenceDefinition>;
  sequenceByPath: Map<string, SequenceDefinition>;
  project?: ProjectDefinition;
  output?: OutputDefinition;
}

const TOP_LEVEL_TAGS = new Set(["Project", "Asset", "Multicam", "Sequence", "Output"]);
const SEQUENCE_CHILD_TAGS = new Set(["Storyline", "Track", "Beat", "Audio", "Clip", "Image", "Title", "Text", "Shape", "Component", "Adjustment"]);
const STORYLINE_TAGS = new Set(["Transcript", "Clip", "Image", "Gap", "Transition", "Title", "Text", "Shape", "Component", "Draft", "Heading"]);
/** Every tag VML gives a meaning of its own: an import named like one is read as the built-in. */
export const VML_TAGS: ReadonlySet<string> = new Set([
  ...TOP_LEVEL_TAGS, ...SEQUENCE_CHILD_TAGS, ...STORYLINE_TAGS,
  "Angle", "Animate", "Animation", "Blur", "Bus", "Captions", "Color", "Compressor", "Correction", "Curves", "DeEsser", "EQ", "Effects", "HueCurve", "Key", "Keyframe", "Levels", "Line", "Lut", "Mask", "Moment", "Pause", "Segment", "SegmentGroup", "Sharpen", "Sound", "Wheels"
]);
const RESERVED_TRANSITION_ATTRS = new Set(["kind", "duration", "easing"]);
// Component attributes that carry presentation/placement/timing, not component props.
const RESERVED_COMPONENT_ATTRS = new Set([
  "name",
  "id",
  "uid",
  "duration",
  "on",
  "offset",
  "track",
  "layer",
  "enabled",
  "locked",
  "class",
  "elements",
  "block",
  "region",
  "fit",
  "opacity",
  "blend",
  "lut",
  "lutIntensity"
]);
// uid is reserved because source patches auto-inject it; the rest name the declaration itself.
const RESERVED_CAPTIONS_ATTRS = new Set(["component", "wordsPerChunk", "maxChars", "pauseBreak", "default", "captionsOffsetY", "uid"]);
const REGION_PRESETS = new Set<RegionPreset>(["full", "left", "right", "top", "bottom", "pip-top-left", "pip-top-right", "pip-bottom-left", "pip-bottom-right"]);

export function resolveGraph(graph: ProjectGraph, facts?: HostFacts, profile: VideoProfile = defaultProfile): ResolvedProject {
  const diagnostics = [...graph.diagnostics];
  const assets = new Map<string, AssetDefinition>();
  const multicams = new Map<string, MulticamDefinition>();
  const transcripts = new Map<string, TranscriptDefinition>();
  const sequences = new Map<string, SequenceDefinition>();
  const sequenceByPath = new Map<string, SequenceDefinition>();
  const projects: ProjectDefinition[] = [];

  for (const document of graph.documents.values()) {
    if (document.kind === "transcript") {
      const transcript = parseTranscriptDocument(document, diagnostics);
      transcripts.set(document.path, transcript);
    }
  }

  const outputs: OutputDefinition[] = [];
  for (const document of graph.documents.values()) {
    if (document.kind === "source") {
      parseSourceDocument(document, graph, assets, sequences, sequenceByPath, outputs, projects, diagnostics, profile, multicams);
    }
  }

  if (projects.length > 1) {
    for (const extra of projects.slice(1)) {
      diagnostics.push(error("VML_PROJECT_COUNT", "A package can declare at most one Project.", extra.element.range));
    }
  }
  if (outputs.length > 1) {
    for (const extra of outputs.slice(1)) {
      diagnostics.push(error("VML_OUTPUT_COUNT", "A project can declare at most one Output.", extra.element.range));
    }
  }
  const output = outputs[0];
  const projectDefinition = projects[0];
  if (projectDefinition?.defaultOutput !== undefined && !(projectDefinition.defaultOutput in namedProfiles)) {
    diagnostics.push(
      error(
        "VML_PROJECT_DEFAULT_OUTPUT",
        `Unknown default output "${projectDefinition.defaultOutput}". Known: ${Object.keys(namedProfiles).join(", ")}.`,
        projectDefinition.element.range
      )
    );
  }
  const project: ResolvedProject = {
    profile,
    graph,
    diagnostics,
    assets,
    multicams,
    transcripts,
    sequences,
    sequenceByPath,
    ...(projectDefinition ? { project: projectDefinition } : {}),
    ...(output ? { output } : {})
  };

  validateReferences(project, facts);

  return project;
}

export function parseTranscriptDocument(document: TranscriptDocument, diagnostics: Diagnostic[]): TranscriptDefinition {
  const segments: SegmentDefinition[] = [];
  const seen = new Set<string>();
  const allowedSegmentChildren = new Set(["Caption", "Translation", "Note", "Transform", "Layout", "Style", "Typography", "Animate", "Animation", "Effects", "Mask"]);

  for (const node of document.nodes) {
    if (node.kind === "text") {
      continue;
    }

    if (node.name !== "Segment") {
      diagnostics.push(error("VMLT_TAG", `Transcript files support prose and Segment tags, not ${node.name}.`, node.range));
      continue;
    }

    const segment = parseSegmentElement(node, document, diagnostics, seen, allowedSegmentChildren);
    if (segment) {
      segments.push(segment);
    }
  }

  return { path: document.path, document, segments };
}

function parseSegmentElement(
  node: VmlElement,
  document: TranscriptDocument,
  diagnostics: Diagnostic[],
  seen: Set<string>,
  allowedSegmentChildren: Set<string>
): SegmentDefinition | undefined {
  const id = requiredString(node, "id", diagnostics);
  if (!id) {
    return undefined;
  }

  if (seen.has(id)) {
    diagnostics.push(error("VML_DUPLICATE_SEGMENT", `Duplicate segment id "${id}".`, node.range));
  }
  seen.add(id);

  const nested = elements(node.children);
  const unsupported = nested.find((child) => !allowedSegmentChildren.has(child.name));
  if (unsupported) {
    diagnostics.push(error("VMLT_SEGMENT_CHILDREN", `Segment child ${unsupported.name} is not supported.`, unsupported.range));
  }

  const className = stringAttr(node, "class");
  const edit = stringAttr(node, "edit");
  const captionText = stringAttr(node, "words") ?? childText(node, "Caption");
  const captions = captionsToggle(node, diagnostics);
  const visual = parseVisualIntent(node, diagnostics);
  const presentation = parsePresentation(node, diagnostics, { pixels: true });
  diagnostics.push(...compileClasses("Segment", className, node.range).diagnostics);

  const hook = stringAttr(node, "hook") !== "false";
  return {
    id,
    ...(stringAttr(node, "uid") ? { uid: stringAttr(node, "uid") } : {}),
    ...(captionText ? { captionText } : {}),
    ...(captions !== undefined ? { captions } : {}),
    hook,
    text: compactText(directTextContent(node.children)),
    element: node,
    transcriptPath: document.path,
    ...(className ? { className } : {}),
    ...(edit !== undefined ? { edit } : {}),
    ...(visual ? { visual } : {}),
    ...presentation
  };
}

function parseSourceDocument(
  document: SourceDocument,
  graph: ProjectGraph,
  assets: Map<string, AssetDefinition>,
  sequences: Map<string, SequenceDefinition>,
  sequenceByPath: Map<string, SequenceDefinition>,
  outputs: OutputDefinition[],
  projects: ProjectDefinition[],
  diagnostics: Diagnostic[],
  profile: VideoProfile,
  multicams: Map<string, MulticamDefinition>
): void {
  for (const node of elements(document.nodes)) {
    if (!TOP_LEVEL_TAGS.has(node.name)) {
      diagnostics.push(error("VML_TOP_LEVEL", `Top-level ${node.name} is not supported. Use Asset, Sequence, or Output.`, node.range));
      continue;
    }

    if (node.name === "Project") {
      projects.push(parseProject(node));
      continue;
    }

    if (node.name === "Output") {
      const output = parseOutput(node, diagnostics);
      if (output) {
        outputs.push(output);
      }
      continue;
    }

    if (node.name === "Multicam") {
      const definition = parseMulticam(node, diagnostics, profile);
      if (definition) {
        if (multicams.has(definition.id)) diagnostics.push(error("VML_MULTICAM_ID", `Duplicate multicam "${definition.id}".`, node.range));
        multicams.set(definition.id, definition);
      }
      continue;
    }

    if (node.name === "Asset") {
      const asset = parseAsset(node, diagnostics, profile);
      if (!asset) {
        continue;
      }

      if (assets.has(asset.id)) {
        diagnostics.push(error("VML_DUPLICATE_ASSET", `Duplicate asset id "${asset.id}".`, node.range));
      }
      assets.set(asset.id, asset);
      continue;
    }

    const sequence = parseSequence(node, document, graph, diagnostics, profile);
    if (!sequence) {
      continue;
    }

    if (sequences.has(sequence.id)) {
      diagnostics.push(error("VML_DUPLICATE_SEQUENCE", `Duplicate sequence id "${sequence.id}".`, node.range));
    }
    sequences.set(sequence.id, sequence);

    if (sequenceByPath.has(document.path)) {
      diagnostics.push(error("VML_SEQUENCE_COMPONENT", "A sequence component file must contain exactly one Sequence.", node.range));
    }
    sequenceByPath.set(document.path, sequence);
  }
}

function parseMulticam(element: VmlElement, diagnostics: Diagnostic[], profile: VideoProfile): MulticamDefinition | undefined {
  const id = requiredString(element, "id", diagnostics);
  if (!id) return undefined;
  const sync = stringAttr(element, "sync") ?? "manual";
  if (sync !== "manual" && sync !== "timecode") { diagnostics.push(error("VML_MULTICAM_CLOCK", "Multicam sync must be manual or timecode.", element.range)); return undefined; }
  const audio = stringAttr(element, "audio");
  const angles: MulticamDefinition["angles"] = [];
  for (const child of elements(element.children)) {
    if (child.name !== "Angle") { diagnostics.push(error("VML_MULTICAM_ANGLE", "Multicam contains Angle declarations.", child.range)); continue; }
    const angleId = requiredString(child, "id", diagnostics), ref = requiredString(child, "ref", diagnostics), offset = stringAttr(child, "offset"), fps = scalarString(child, "timecodeFps", diagnostics);
    if (!angleId || !ref) continue;
    validateOptionalDuration(offset, child.range, diagnostics, true, profile);
    let timecodeFrameRate: Rational | undefined;
    if (fps !== undefined) try { timecodeFrameRate = parseFrameRate(fps); } catch (cause) { diagnostics.push(error("VML_MULTICAM_CLOCK", messageOf(cause), child.range)); }
    angles.push({ id: angleId, ref, element: child, ...(offset !== undefined ? { offset } : {}), ...(timecodeFrameRate ? { timecodeFrameRate } : {}) });
  }
  return { id, sync, angles, element, ...(audio ? { audio } : {}) };
}

function scalarString(element: VmlElement, name: string, diagnostics: Diagnostic[]): string | undefined {
  const value = attr(element, name);
  if (!value) return undefined;
  if (value.kind === "string") return value.value;
  if (value.kind === "literal" && typeof value.value === "number" && Number.isFinite(value.value)) return String(value.value);
  diagnostics.push(error("VML_SCALAR_ATTR", `${element.name}.${name} requires a string or finite number.`, element.range));
  return undefined;
}

function parseAsset(element: VmlElement, diagnostics: Diagnostic[], profile: VideoProfile): AssetDefinition | undefined {
  const id = requiredString(element, "id", diagnostics);
  const slate = stringAttr(element, "slate");
  const photo = stringAttr(element, "photo");
  const prompt = stringAttr(element, "prompt");
  // Only an app beside the photo library can get at the item: it brings the item into the project and names its file.
  // An asset that says otherwise where its media is needs no library.
  if (photo !== undefined && !attr(element, "file") && !slate && !prompt) {
    diagnostics.push(error("VML_PHOTO_NOT_HERE", `Asset "${id ?? photo}" is an item in a photo library, and this project doesn't have it. An app that can open that library, such as Dailies on the phone it was made on, brings it in.`, element.range));
    return undefined;
  }
  const file = attr(element, "file")
    ? requiredString(element, "file", diagnostics)
    : slate
      ? `./media/${slate}.mp4`
      : prompt
        ? `./media/generated/${id}.mp4`
        : requiredString(element, "file", diagnostics);
  const transcript = stringAttr(element, "transcript");
  const note = stringAttr(element, "note");
  const duration = stringAttr(element, "duration");
  const aspect = stringAttr(element, "aspect");
  const images = stringAttr(element, "images")?.split(",").map((image) => image.trim()).filter((image) => image.length > 0);
  const moments = parseMoments(element, diagnostics);
  const sound = parseSound(element, diagnostics, profile);
  const cleanup = parseUnitInterval(element, "cleanup", "VML_ASSET_CLEANUP", diagnostics);
  const cleanupEcho = booleanAttr(element, "cleanupEcho", diagnostics);
  const processors = parseVoiceProcessors(element, diagnostics);

  if (!id || !file) {
    return undefined;
  }
  const log = parseLog(element, file, diagnostics);

  return {
    id,
    file,
    ...(slate !== undefined ? { slate } : {}),
    ...(photo !== undefined ? { photo } : {}),
    ...(transcript ? { transcript } : {}),
    ...(note ? { note } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(duration ? { duration } : {}),
    ...(aspect ? { aspect } : {}),
    ...(images && images.length > 0 ? { images } : {}),
    moments,
    ...(sound ? { sound } : {}),
    ...(cleanup ? { cleanup } : {}),
    ...(cleanupEcho ? { cleanupEcho } : {}),
    ...(log ? { log } : {}),
    ...(processors ? { processors } : {}),
    element
  };
}

function parseLog(element: VmlElement, file: string, diagnostics: Diagnostic[]): LogEncoding | undefined {
  const written = attribute(element, "log");
  if (!written) return undefined;
  const log = LOG_ENCODINGS.find((encoding) => written.value.kind === "string" && encoding === written.value.value);
  if (!log) diagnostics.push(error("VML_ASSET_LOG", `log must be ${LOG_ENCODINGS.join(" or ")}. Leave it out for footage that isn't log.`, written.range));
  else if (mediaKind(file) !== "video") diagnostics.push(error("VML_ASSET_LOG", "log belongs on video footage.", written.range));
  else return log;
  return undefined;
}

const PROCESSOR_TAGS: ReadonlySet<string> = new Set(["EQ", "DeEsser", "Compressor"]);

function parseVoiceProcessors(asset: VmlElement, diagnostics: Diagnostic[]): VoiceProcessors | undefined {
  const processors: VoiceProcessors = {};
  const seen = new Set<string>();
  for (const child of elements(asset.children)) {
    if (!PROCESSOR_TAGS.has(child.name)) continue;
    if (seen.has(child.name)) {
      diagnostics.push(error("VML_ASSET_VOICE", `An asset has at most one ${child.name}.`, child.range));
      continue;
    }
    seen.add(child.name);
    requireOnly(child, child.name === "EQ" ? ["lowCut", "bands"] : child.name === "DeEsser" ? ["frequency", "max"] : ["threshold", "ratio", "attack", "release", "makeup"], [], "VML_ASSET_VOICE", diagnostics);
    const errors = diagnostics.length;
    const number = (name: string, fallback: number) => numericAttribute(child, name, diagnostics) ?? fallback;
    let problem: string | undefined;
    if (child.name === "EQ") {
      const lowCut = numericAttribute(child, "lowCut", diagnostics);
      const eq = { ...(lowCut !== undefined ? { lowCut } : {}), bands: parseEqBands(child, diagnostics) };
      problem = eqProblem(eq);
      processors.eq = eq;
    } else if (child.name === "DeEsser") {
      const deEsser = { frequency: number("frequency", 6500), max: number("max", 0) };
      problem = deEsserProblem(deEsser);
      processors.deEsser = deEsser;
    } else {
      const time = (name: string, fallback: number) => {
        const written = stringAttr(child, name);
        if (written === undefined && !attribute(child, name)) return fallback;
        try { return toNumber(parseDuration(written ?? "")); }
        catch { diagnostics.push(error("VML_ASSET_VOICE", `Compressor ${name} must be a time, such as "12ms".`, child.range)); return fallback; }
      };
      const compressor = { threshold: number("threshold", 0), ratio: number("ratio", 1), attack: time("attack", 0.01), release: time("release", 0.12), makeup: number("makeup", 0) };
      problem = compressorProblem(compressor);
      processors.compressor = compressor;
    }
    if (problem && diagnostics.length === errors) diagnostics.push(error("VML_ASSET_VOICE", problem, child.range));
  }
  return seen.size > 0 ? processors : undefined;
}

function parseEqBands(element: VmlElement, diagnostics: Diagnostic[]): EqBand[] {
  const written = attribute(element, "bands");
  if (!written) return [];
  const wrong = () => { diagnostics.push(error("VML_ASSET_VOICE", 'EQ bands must be a list of [kind, Hz, dB] or [kind, Hz, dB, Q], such as bands={[["bell",420,-3,1.4]]}.', written.range)); return []; };
  if (written.value.kind !== "literal" || !Array.isArray(written.value.value)) return wrong();
  const bands: EqBand[] = [];
  for (const band of written.value.value) {
    if (!Array.isArray(band) || band.length < 3 || band.length > 4) return wrong();
    const [kind, frequency, gain, q] = band;
    if ((kind !== "bell" && kind !== "lowShelf" && kind !== "highShelf") || typeof frequency !== "number" || typeof gain !== "number" || (q !== undefined && typeof q !== "number")) return wrong();
    bands.push({ kind, frequency, gain, q: q ?? EQ_DEFAULT_Q[kind] });
  }
  return bands;
}

/** Reports every attribute and child element a tag does not take: a misspelled one must not pass for a setting. */
function requireOnly(element: VmlElement, attributes: readonly string[], children: readonly string[], code: string, diagnostics: Diagnostic[]): void {
  for (const written of element.attrs) {
    if (written.name !== "uid" && !attributes.includes(written.name)) diagnostics.push(error(code, `${element.name} takes ${attributes.join(", ")}, not ${written.name}.`, written.range));
  }
  for (const child of elements(element.children)) {
    if (!children.includes(child.name)) diagnostics.push(error(code, children.length > 0 ? `${element.name} holds ${children.join(", ")}, not ${child.name}.` : `${element.name} holds nothing, not ${child.name}.`, child.range));
  }
}

function parseSound(asset: VmlElement, diagnostics: Diagnostic[], profile: VideoProfile): SoundDefinition | undefined {
  const [element, ...extra] = elements(asset.children).filter((child) => child.name === "Sound");
  for (const child of extra) diagnostics.push(error("VML_DUPLICATE_SOUND", "An asset has at most one Sound.", child.range));
  if (!element) return undefined;
  const ref = requiredString(element, "ref", diagnostics), offset = requiredString(element, "offset", diagnostics);
  if (!ref || offset === undefined) return undefined;
  try {
    return { ref, offset: parseDuration(offset, profile), element };
  } catch (cause) {
    diagnostics.push(error("VML_DURATION", messageOf(cause), element.range));
    return undefined;
  }
}

function parseProject(element: VmlElement): ProjectDefinition {
  const id = stringAttr(element, "id");
  const uid = stringAttr(element, "uid");
  const name = stringAttr(element, "name");
  const description = stringAttr(element, "description");
  const defaultOutput = stringAttr(element, "defaultOutput");
  return {
    ...(id !== undefined ? { id } : {}),
    ...(uid !== undefined ? { uid } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(defaultOutput !== undefined ? { defaultOutput } : {}),
    element
  };
}

function parseMoments(asset: VmlElement, diagnostics: Diagnostic[]): MomentDefinition[] {
  const moments: MomentDefinition[] = [];
  const seen = new Set<string>();

  for (const child of elements(asset.children)) {
    if (child.name === "Sound" || PROCESSOR_TAGS.has(child.name)) continue;
    if (child.name !== "Moment") {
      diagnostics.push(error("VML_ASSET_CHILD", `Asset children must be Moment, Sound, EQ, DeEsser or Compressor tags, not ${child.name}.`, child.range));
      continue;
    }

    const id = requiredString(child, "id", diagnostics);
    const range = stringAttr(child, "range");
    const at = stringAttr(child, "at");
    if (!id) {
      continue;
    }
    if ((range === undefined) === (at === undefined)) {
      diagnostics.push(error("VML_MOMENT_ANCHOR", `Moment "${id}" must declare exactly one of "range" or "at".`, child.range));
      continue;
    }

    if (seen.has(id)) {
      diagnostics.push(error("VML_DUPLICATE_MOMENT", `Duplicate moment id "${id}" in asset.`, child.range));
    }
    seen.add(id);

    const nested = elements(child.children);
    if (nested.length > 0) {
      diagnostics.push(error("VML_MOMENT_CHILDREN", "Moment children must be prose text.", nested[0]?.range ?? child.range));
    }

    try {
      if (range !== undefined) parseRange(range);
      else if (at !== undefined) parseDuration(at);
    } catch (cause) {
      diagnostics.push(error("VML_RANGE", messageOf(cause), child.range));
    }

    const text = compactText(textContent(child.children));
    moments.push({ id, ...(range !== undefined ? { range } : {}), ...(at !== undefined ? { at } : {}), ...(text ? { text } : {}), element: child });
  }

  return moments;
}

function parseSequence(
  element: VmlElement,
  document: SourceDocument,
  graph: ProjectGraph,
  diagnostics: Diagnostic[],
  inheritedProfile: VideoProfile
): SequenceDefinition | undefined {
  const id = requiredString(element, "id", diagnostics);
  if (!id) {
    return undefined;
  }

  const uid = stringAttr(element, "uid");
  const name = stringAttr(element, "name");
  const output = stringAttr(element, "output");
  const fps = scalarString(element, "fps", diagnostics);
  const rawSize = stringAttr(element, "size");
  if (attr(element, "size") && rawSize === undefined) diagnostics.push(error("VML_SEQUENCE_SIZE", "size requires a width x height string, such as 1920x1080.", element.range));
  const timecodeStart = stringAttr(element, "timecodeStart");
  let frameRate: Rational | undefined;
  let size: { width: number; height: number } | undefined;
  if (fps !== undefined) {
    try { frameRate = parseFrameRate(fps); } catch (cause) { diagnostics.push(error("VML_SEQUENCE_FPS", messageOf(cause), element.range)); }
  }
  if (rawSize !== undefined) {
    const match = /^(\d+)x(\d+)$/.exec(rawSize);
    if (match && Number(match[1]) > 0 && Number(match[2]) > 0) size = { width: Number(match[1]), height: Number(match[2]) };
    else diagnostics.push(error("VML_SEQUENCE_SIZE", "Sequence size must be positive width x height, e.g. 3840x2160.", element.range));
  }
  const profile = { ...inheritedProfile, ...(size ?? {}), ...(frameRate ? { frameRate } : {}) };
  const sampleRate = numericAttribute(element, "sampleRate", diagnostics);
  const channels = numericAttribute(element, "audioChannels", diagnostics);
  let audioOutput: { sampleRate: number; channels: 1 | 2 } | undefined;
  if (sampleRate !== undefined || channels !== undefined) {
    if ((sampleRate !== undefined && (!Number.isInteger(sampleRate) || sampleRate <= 0)) || (channels !== undefined && channels !== 1 && channels !== 2)) diagnostics.push(error("VML_AUDIO_OUTPUT", "Sequence audio output requires a positive sample rate and one or two channels.", element.range));
    else audioOutput = { sampleRate: sampleRate ?? 48000, channels: channels === 1 ? 1 : 2 };
  }
  const childElements = elements(element.children);
  const storylines = childElements.filter((child) => child.name === "Storyline");
  if (storylines.length !== 1) {
    diagnostics.push(error("VML_STORYLINE_COUNT", `Sequence "${id}" must contain exactly one Storyline.`, element.range));
  }

  const storylineElement = storylines[0];
  const storyline = storylineElement ? parseStoryline(storylineElement, document, graph, diagnostics, profile) : [];
  const tracks: TrackDefinition[] = [];
  const connected: TimelineItem[] = [];
  const beats: BeatDefinition[] = [];
  const audio: AudioDefinition[] = [];
  const buses: BusDefinition[] = [];
  let captions: CaptionsDefinition | undefined;

  for (const child of childElements) {
    if (child === storylineElement) {
      continue;
    }

    if (child.name === "Bus") {
      const bus = parseBus(child, diagnostics, profile);
      if (bus) buses.push(bus);
      continue;
    }

    if (child.name === "Track") {
      const track = parseTrack(child, diagnostics);
      if (track) {
        tracks.push(track);
      }
      continue;
    }

    if (child.name === "Beat") {
      const beat = parseBeat(child, diagnostics, profile);
      if (beat) {
        beats.push(beat);
      }
      continue;
    }

    if (child.name === "Audio") {
      const track = parseAudio(child, diagnostics, profile);
      if (track) {
        audio.push(track);
      }
      continue;
    }

    if (child.name === "Captions") {
      if (captions) {
        diagnostics.push(error("VML_CAPTIONS_COUNT", "A Sequence may declare at most one <Captions>.", child.range));
        continue;
      }
      captions = parseCaptions(child, diagnostics);
      continue;
    }

    if (!SEQUENCE_CHILD_TAGS.has(child.name) && !isImportedComponent(child, document)) {
      diagnostics.push(error("VML_SEQUENCE_CHILD", `Sequence child ${child.name} is not supported.`, child.range));
      continue;
    }

    const item = parseTimelineItem(child, document, graph, diagnostics, profile);
    if (!item) {
      continue;
    }

    // An Adjustment with no `on` spans its sequence, as a bed does.
    if ((!("on" in item) || !item.on) && item.kind !== "adjustment") {
      diagnostics.push(error("VML_CONNECTED_ON", `Connected ${child.name} must target a hook with "on".`, child.range));
    }

    connected.push(item);
  }

  return {
    id,
    ...(uid !== undefined ? { uid } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(frameRate ? { frameRate } : {}),
    ...(size ? { size } : {}),
    ...(timecodeStart ? { timecodeStart } : {}),
    ...(audioOutput ? { audioOutput } : {}),
    documentPath: document.path,
    element,
    tracks,
    storyline,
    connected,
    beats,
    audio,
    buses,
    ...(captions ? { captions } : {})
  };
}

function captionsToggle(element: VmlElement, diagnostics: Diagnostic[]): boolean | undefined {
  return onOffAttr(element, "captions", element.name, diagnostics);
}

function onOffAttr(element: VmlElement, name: string, label: string, diagnostics: Diagnostic[]): boolean | undefined {
  const value = stringAttr(element, name);
  if (value === undefined) return undefined;
  if (value === "on" || value === "off") return value === "on";
  diagnostics.push(error("VML_CAPTIONS_TOGGLE", `${label}.${name} must be "on" or "off".`, element.range));
  return undefined;
}

// Captions attributes mirror <Component>: the declaration names the component and its
// chunking, and every other attribute crosses into the renderer as a serializable prop.
function parseCaptions(element: VmlElement, diagnostics: Diagnostic[]): CaptionsDefinition | undefined {
  const component = requiredString(element, "component", diagnostics);
  const declared = attr(element, "wordsPerChunk");
  let wordsPerChunk = 1;
  if (declared) {
    if (declared.kind === "literal" && typeof declared.value === "number" && Number.isInteger(declared.value) && declared.value >= 1) {
      wordsPerChunk = declared.value;
    } else {
      diagnostics.push(error("VML_CAPTIONS_WORDS_PER_CHUNK", "Captions.wordsPerChunk must be an integer literal of at least 1.", element.range));
    }
  }
  const declaredChars = attr(element, "maxChars");
  let maxChars: number | undefined;
  if (declaredChars) {
    if (declaredChars.kind === "literal" && typeof declaredChars.value === "number" && Number.isInteger(declaredChars.value) && declaredChars.value >= 1) {
      maxChars = declaredChars.value;
    } else {
      diagnostics.push(error("VML_CAPTIONS_MAX_CHARS", "Captions.maxChars must be an integer literal of at least 1.", element.range));
    }
  }
  const { pauseBreak, breaks } = captionsPauseBreak(element, diagnostics);

  const defaultOn = onOffAttr(element, "default", "Captions", diagnostics) ?? true;
  // Not `y` or `offsetY`, which a caption component can have as a prop of its own.
  const moved: Pick<CaptionsDefinition, "offsetY"> = {};
  assignStringOrNumber(moved, "offsetY", element, "captionsOffsetY");
  const uid = stringAttr(element, "uid");
  const props = parseSerializableAttrs(element, diagnostics, RESERVED_CAPTIONS_ATTRS, {
    code: "VML_CAPTIONS_PROP",
    label: "Captions prop"
  });

  if (elements(element.children).length > 0) {
    diagnostics.push(error("VML_CAPTIONS_CHILDREN", "<Captions> does not take children.", element.range));
  }

  if (!component) {
    return undefined;
  }

  return {
    component,
    wordsPerChunk,
    ...(maxChars !== undefined ? { maxChars } : {}),
    ...(pauseBreak !== undefined ? { pauseBreak } : {}),
    ...(breaks !== undefined ? { breaks } : {}),
    defaultOn,
    ...moved,
    props,
    ...(uid !== undefined ? { uid } : {}),
    element
  };
}

// `pauseBreak="0.4s"` (any duration) or `pauseBreak="off"`; absent keeps the default. `phrases` after it, or alone, also
// breaks a sentence by its phrases. It is a word of this attribute because any other name may be a prop of a project's own
// caption component, and because a compiler that doesn't know it refuses it instead of paging the project another way.
function captionsPauseBreak(element: VmlElement, diagnostics: Diagnostic[]): Pick<CaptionsDefinition, "pauseBreak" | "breaks"> {
  const value = attr(element, "pauseBreak");
  if (!value) return {};
  if (value.kind === "string") {
    const words = value.value.trim().split(/\s+/);
    const breaks = words.at(-1) === "phrases" ? { breaks: "phrases" as const } : {};
    const pause = breaks.breaks ? words.slice(0, -1).join(" ") : value.value;
    if (breaks.breaks && pause === "") return breaks;
    if (pause === "off") return { pauseBreak: false, ...breaks };
    try {
      const parsed = parseDuration(pause);
      if (parsed.num > 0) return { pauseBreak: parsed, ...breaks };
    } catch {
      // Reported below with the attribute's own message.
    }
  }
  diagnostics.push(error("VML_CAPTIONS_PAUSE_BREAK", 'Captions.pauseBreak must be a positive duration such as "0.5s" or "off", with "phrases" after it or alone to break by phrase.', element.range));
  return {};
}

const TRACK_ROLES = new Set(["storyline", "video", "graphics", "captions", "audio"]);
export const AUDIO_ROLES = ["bed", "sfx", "music", "voiceover", "ambience"] as const;
const AUDIO_ROLE_NAMES = new Set<string>(AUDIO_ROLES);

function parseTrack(element: VmlElement, diagnostics: Diagnostic[]): TrackDefinition | undefined {
  const id = requiredString(element, "id", diagnostics);
  const role = requiredString(element, "role", diagnostics);
  if (!id || !role) {
    return undefined;
  }

  if (!TRACK_ROLES.has(role)) {
    diagnostics.push(error("VML_TRACK_ROLE", `Unknown track role "${role}". Use storyline, video, graphics, captions, or audio.`, element.range));
  }

  const name = stringAttr(element, "name");
  const enabled = booleanAttr(element, "enabled", diagnostics);
  const locked = booleanAttr(element, "locked", diagnostics);
  return {
    id,
    role,
    ...(name !== undefined ? { name } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(locked !== undefined ? { locked } : {})
  };
}

function parseAudio(element: VmlElement, diagnostics: Diagnostic[], profile: VideoProfile): AudioDefinition | undefined {
  const ref = requiredString(element, "ref", diagnostics);
  const role = requiredString(element, "role", diagnostics);
  if (!ref || !role) {
    return undefined;
  }

  if (!AUDIO_ROLE_NAMES.has(role)) {
    diagnostics.push(error("VML_AUDIO_ROLE", `Unknown audio role "${role}". Use bed, music, voiceover, ambience, or sfx.`, element.range));
  }

  const uid = stringAttr(element, "uid");
  const id = stringAttr(element, "id");
  const on = stringAttr(element, "on");
  const offset = stringAttr(element, "offset");
  const range = stringAttr(element, "range");
  const gain = parseClipGain(element, diagnostics);
  const routing = parseAudioRouting(element, diagnostics);
  const animations = parseAnimations(element, diagnostics);
  const autoLevel = parseUnitInterval(element, "autoLevel", "VML_AUDIO_AUTO_LEVEL", diagnostics);
  const under = stringAttr(element, "under");
  const fadeIn = stringAttr(element, "fadeIn");
  const fadeOut = stringAttr(element, "fadeOut");
  const enabled = booleanAttr(element, "enabled", diagnostics);

  validateOptionalDuration(offset, element.range, diagnostics, true, profile);
  validateOptionalDuration(fadeIn, element.range, diagnostics, false, profile);
  validateOptionalDuration(fadeOut, element.range, diagnostics, false, profile);
  if (range !== undefined) {
    validateClipRange(ref, range, element.range, undefined, diagnostics, profile);
  }

  return {
    ref,
    role,
    ...(routing ? { routing } : {}),
    ...(animations ? { animations } : {}),
    ...(uid !== undefined ? { uid } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(on !== undefined ? { on } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(range !== undefined ? { range } : {}),
    ...(gain !== undefined ? { gain } : {}),
    ...(autoLevel !== undefined ? { autoLevel } : {}),
    ...(under !== undefined ? { under } : {}),
    ...(fadeIn !== undefined ? { fadeIn } : {}),
    ...(fadeOut !== undefined ? { fadeOut } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    element
  };
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function parseOutput(element: VmlElement, diagnostics: Diagnostic[]): OutputDefinition | undefined {
  const profile = stringAttr(element, "profile");
  const background = stringAttr(element, "background");

  if (profile !== undefined && !(profile in namedProfiles)) {
    diagnostics.push(error("VML_OUTPUT_PROFILE", `Unknown output profile "${profile}". Known: ${Object.keys(namedProfiles).join(", ")}.`, element.range));
  }
  if (background !== undefined && !HEX_COLOR_RE.test(background)) {
    diagnostics.push(error("VML_OUTPUT_BACKGROUND", `Invalid background color "${background}". Use a hex color like #0a0d18.`, element.range));
  }

  return {
    ...(profile !== undefined ? { profile } : {}),
    ...(background !== undefined ? { background } : {}),
    element
  };
}

function parseBeat(element: VmlElement, diagnostics: Diagnostic[], profile: VideoProfile): BeatDefinition | undefined {
  const id = requiredString(element, "id", diagnostics);
  if (!id) {
    return undefined;
  }

  const at = stringAttr(element, "at");
  const after = stringAttr(element, "after");
  const on = stringAttr(element, "on");
  const word = stringAttr(element, "word");
  const occurrence = numericAttribute(element, "occurrence", diagnostics);
  const lent = booleanAttr(element, "export", diagnostics);
  const offset = stringAttr(element, "offset");

  if ([at, after, on].filter((anchor) => anchor !== undefined).length !== 1) {
    diagnostics.push(error("VML_BEAT_ANCHOR", `Beat "${id}" must declare exactly one of "at", "after" or "on".`, element.range));
  }
  if (on === id || after === id) {
    diagnostics.push(error("VML_BEAT_ANCHOR", `Beat "${id}" hangs on itself; to export a subcomp's anchor under its own name, name the placement: on="placement.${id}".`, element.range));
  }
  if (word !== undefined && on === undefined) {
    diagnostics.push(error("VML_BEAT_WORD", `Beat "${id}" names a word, so it needs the hook that says it in "on".`, element.range));
  }
  if (occurrence !== undefined && (word === undefined || !Number.isInteger(occurrence) || occurrence < 1)) {
    diagnostics.push(error("VML_BEAT_WORD", `Beat "${id}" picks which saying of its word with a whole number from 1, and only with "word".`, element.range));
  }

  validateOptionalDuration(at, element.range, diagnostics, false, profile);
  validateOptionalDuration(offset, element.range, diagnostics, true, profile);

  return {
    id,
    ...(at !== undefined ? { at } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(on !== undefined ? { on } : {}),
    ...(word !== undefined ? { word } : {}),
    ...(occurrence !== undefined ? { occurrence } : {}),
    ...(lent ? { export: true } : {}),
    ...(offset !== undefined ? { offset } : {}),
    element
  };
}

function parseStoryline(
  element: VmlElement,
  document: SourceDocument,
  graph: ProjectGraph,
  diagnostics: Diagnostic[],
  profile: VideoProfile
): TimelineItem[] {
  const items: TimelineItem[] = [];

  for (const child of elements(element.children)) {
    if (!STORYLINE_TAGS.has(child.name) && !isImportedComponent(child, document)) {
      diagnostics.push(error("VML_STORYLINE_CHILD", `Storyline child ${child.name} is not supported.`, child.range));
      continue;
    }

    const item = parseTimelineItem(child, document, graph, diagnostics, profile);
    if (!item) {
      continue;
    }

    if ("on" in item && item.on) {
      diagnostics.push(error("VML_STORYLINE_ON", "Storyline items are sequential and cannot use the on attribute.", child.range));
    }

    items.push(item);
  }

  return items;
}

function parseTimelineItem(
  element: VmlElement,
  document: SourceDocument | TranscriptDocument,
  graph: ProjectGraph,
  diagnostics: Diagnostic[],
  profile: VideoProfile
): TimelineItem | undefined {
  if (element.name === "Transcript") {
    const ref = identifierAttr(element, "ref");
    if (!ref) {
      diagnostics.push(error("VML_TRANSCRIPT_REF", "Transcript ref must be an imported identifier.", element.range));
      return undefined;
    }

    const refPath = importPath(document, graph, ref, diagnostics, element.range);
    if (!refPath) {
      return undefined;
    }

    if (elements(element.children).length > 0) {
      diagnostics.push(
        error(
          "VML_TRANSCRIPT_CHILDREN",
          'Transcript shorthand cannot contain children. Author cuts as flat <Clip segment="..."> items.',
          element.range
        )
      );
    }

    return { kind: "transcript", refPath, element };
  }

  if (element.name === "Clip") {
    const ref = requiredString(element, "ref", diagnostics);
    if (!ref) {
      return undefined;
    }

    const id = stringAttr(element, "id");
    const range = stringAttr(element, "range");
    const moment = stringAttr(element, "moment");
    const segment = stringAttr(element, "segment");
    const className = stringAttr(element, "class");
    const edit = stringAttr(element, "edit");
    const captionText = stringAttr(element, "words");
    const block = stringAttr(element, "block");
    const captions = captionsToggle(element, diagnostics);
    const audio = onOffAttr(element, "audio", element.name, diagnostics);
    const autoLevel = parseUnitInterval(element, "autoLevel", "VML_AUDIO_AUTO_LEVEL", diagnostics), under = stringAttr(element, "under"), fadeIn = stringAttr(element, "fadeIn"), fadeOut = stringAttr(element, "fadeOut");
    validateOptionalDuration(fadeIn, element.range, diagnostics, false, profile);
    validateOptionalDuration(fadeOut, element.range, diagnostics, false, profile);
    const audioSettings = { ...(autoLevel !== undefined ? { autoLevel } : {}), ...(under ? { under } : {}), ...(fadeIn ? { fadeIn } : {}), ...(fadeOut ? { fadeOut } : {}) };
    const offset = stringAttr(element, "offset");
    const presentation = parsePresentation(element, diagnostics, { clipGain: true, pixels: true, grades: true });
    const angle = stringAttr(element, "angle"), audioAngle = stringAttr(element, "audioAngle");
    const speed = scalarString(element, "speed", diagnostics);
    const playback = stringAttr(element, "playback");
    diagnostics.push(...compileClasses("Clip", className, element.range).diagnostics);
    validateOptionalDuration(offset, element.range, diagnostics, true, profile);
    validateTimeRemap(speed, playback, element.range, diagnostics);

    const on = stringAttr(element, "on");
    return {
      kind: "clip",
      ref,
      element,
      ...(id ? { id } : {}),
      ...(stringAttr(element, "uid") ? { uid: stringAttr(element, "uid") } : {}),
      ...(range ? { range } : {}),
      ...(moment ? { moment } : {}),
      ...(segment ? { segment } : {}),
      ...(className ? { className } : {}),
      ...(edit !== undefined ? { edit } : {}),
      ...(captionText !== undefined ? { captionText } : {}),
      ...(block ? { block } : {}),
      ...(captions !== undefined ? { captions } : {}),
      ...(audio !== undefined ? { audio } : {}),
      ...(Object.keys(audioSettings).length ? { audioSettings } : {}),
      ...(offset ? { offset } : {}),
      ...(on ? { on } : {}),
      ...(angle !== undefined ? { angle } : {}),
      ...(audioAngle !== undefined ? { audioAngle } : {}),
      ...(speed ? { speed } : {}),
      ...(playback ? { playback } : {}),
      ...presentation
    };
  }

  if (element.name === "Gap") {
    const duration = requiredString(element, "duration", diagnostics);
    if (!duration) {
      return undefined;
    }

    validateOptionalDuration(duration, element.range, diagnostics, false, profile);

    if (stringAttr(element, "class")) {
      diagnostics.push(...compileClasses("Gap", stringAttr(element, "class"), element.range).diagnostics);
    }

    const uid = stringAttr(element, "uid");
    return { kind: "gap", duration, element, ...(uid ? { uid } : {}) };
  }

  if (element.name === "Draft") {
    const text = storyText(element, diagnostics);
    const block = stringAttr(element, "block");
    const duration = stringAttr(element, "duration");
    validateOptionalDuration(duration, element.range, diagnostics, false, profile);
    if (text === undefined) {
      return undefined;
    }
    const uid = stringAttr(element, "uid");
    return { kind: "draft", text, element, ...(uid ? { uid } : {}), ...(block ? { block } : {}), ...(duration ? { duration } : {}) };
  }

  if (element.name === "Heading") {
    const text = storyText(element, diagnostics);
    const block = stringAttr(element, "block");
    const level = attr(element, "level");
    const depth = level === undefined ? 1 : level.kind === "identifier" ? undefined : Number(level.value);
    if (depth !== 1 && depth !== 2 && depth !== 3) {
      diagnostics.push(error("VML_HEADING_LEVEL", "Heading level must be 1, 2 or 3.", element.range));
      return undefined;
    }
    if (text === undefined) {
      return undefined;
    }
    return { kind: "heading", level: depth, text, element, ...(block ? { block } : {}) };
  }

  if (element.name === "Transition") {
    const kind = requiredString(element, "kind", diagnostics);
    const duration = requiredString(element, "duration", diagnostics);
    if (kind !== undefined && !isTransitionKind(kind)) {
      diagnostics.push(error("VML_TRANSITION_KIND", `Unknown transition kind "${kind}". Use ${TRANSITION_KINDS.join(", ")}.`, element.range));
    }
    if (duration !== undefined) {
      try {
        parseDuration(duration, profile);
      } catch (cause) {
        diagnostics.push(error("VML_DURATION", messageOf(cause), element.range));
      }
    }
    if (elements(element.children).length > 0 || compactText(directTextContent(element.children)).length > 0) {
      diagnostics.push(error("VML_TRANSITION_CHILDREN", "Transition cannot contain children.", element.range));
    }
    const params = parseSerializableAttrs(element, diagnostics, RESERVED_TRANSITION_ATTRS, {
      code: "VML_TRANSITION_PARAM",
      label: "Transition param"
    });
    const easing = stringAttr(element, "easing");
    if (easing !== undefined && !isSupportedAnimationEasing(easing)) {
      diagnostics.push(error("VML_TRANSITION_PARAM", `Unknown transition easing "${easing}". Use linear, easeIn, easeOut, easeInOut.`, element.range));
      return undefined;
    }
    if (kind === undefined || duration === undefined || !isTransitionKind(kind)) {
      return undefined;
    }
    return {
      kind: "transition",
      transitionKind: kind,
      duration,
      element,
      ...(easing !== undefined ? { easing } : {}),
      ...(Object.keys(params).length > 0 ? { params } : {})
    };
  }

  if (element.name === "Title") {
    const duration = stringAttr(element, "duration");
    const className = stringAttr(element, "class");
    const offset = stringAttr(element, "offset");
    const presentation = parsePresentation(element, diagnostics);
    const text = titleText(element, presentation.typography);
    diagnostics.push(...compileClasses("Title", className, element.range).diagnostics);
    validateOptionalDuration(duration, element.range, diagnostics, false, profile);
    validateOptionalDuration(offset, element.range, diagnostics, true, profile);

    const id = stringAttr(element, "id");
    const on = stringAttr(element, "on");
    return {
      kind: "title",
      text,
      element,
      ...(id ? { id } : {}),
      ...(stringAttr(element, "uid") ? { uid: stringAttr(element, "uid") } : {}),
      ...(duration ? { duration } : {}),
      ...(className ? { className } : {}),
      ...(offset ? { offset } : {}),
      ...(on ? { on } : {}),
      ...presentation
    };
  }

  if (element.name === "Text") {
    const duration = stringAttr(element, "duration");
    const className = stringAttr(element, "class");
    const offset = stringAttr(element, "offset");
    const presentation = parsePresentation(element, diagnostics);
    const text = titleText(element, presentation.typography);
    diagnostics.push(...compileClasses("Title", className, element.range).diagnostics);
    validateOptionalDuration(duration, element.range, diagnostics, false, profile);
    validateOptionalDuration(offset, element.range, diagnostics, true, profile);

    const id = stringAttr(element, "id");
    const on = stringAttr(element, "on");
    return {
      kind: "text",
      text,
      element,
      ...(id ? { id } : {}),
      ...(stringAttr(element, "uid") ? { uid: stringAttr(element, "uid") } : {}),
      ...(duration ? { duration } : {}),
      ...(className ? { className } : {}),
      ...(offset ? { offset } : {}),
      ...(on ? { on } : {}),
      ...presentation
    };
  }

  if (element.name === "Image") {
    const ref = requiredString(element, "ref", diagnostics);
    if (!ref) {
      return undefined;
    }

    const id = stringAttr(element, "id");
    const range = stringAttr(element, "range");
    const duration = stringAttr(element, "duration");
    const className = stringAttr(element, "class");
    const offset = stringAttr(element, "offset");
    const presentation = parsePresentation(element, diagnostics, { pixels: true, grades: true });
    diagnostics.push(...compileClasses("Clip", className, element.range).diagnostics);
    validateOptionalDuration(duration, element.range, diagnostics, false, profile);
    validateOptionalDuration(offset, element.range, diagnostics, true, profile);

    const on = stringAttr(element, "on");
    return {
      kind: "image",
      ref,
      element,
      ...(id ? { id } : {}),
      ...(stringAttr(element, "uid") ? { uid: stringAttr(element, "uid") } : {}),
      ...(range ? { range } : {}),
      ...(duration ? { duration } : {}),
      ...(className ? { className } : {}),
      ...(offset ? { offset } : {}),
      ...(on ? { on } : {}),
      ...presentation
    };
  }

  if (element.name === "Shape") {
    const shape = parseShapeIntent(element, diagnostics);
    const duration = stringAttr(element, "duration");
    const className = stringAttr(element, "class");
    const offset = stringAttr(element, "offset");
    const presentation = parsePresentation(element, diagnostics);
    diagnostics.push(...compileClasses("Title", className, element.range).diagnostics);
    validateOptionalDuration(duration, element.range, diagnostics, false, profile);
    validateOptionalDuration(offset, element.range, diagnostics, true, profile);

    const id = stringAttr(element, "id");
    const on = stringAttr(element, "on");
    return {
      kind: "shape",
      shape,
      element,
      ...(id ? { id } : {}),
      ...(stringAttr(element, "uid") ? { uid: stringAttr(element, "uid") } : {}),
      ...(duration ? { duration } : {}),
      ...(className ? { className } : {}),
      ...(offset ? { offset } : {}),
      ...(on ? { on } : {}),
      ...presentation
    };
  }

  if (element.name === "Adjustment") {
    const duration = stringAttr(element, "duration");
    const offset = stringAttr(element, "offset");
    // Its effects process the footage beneath it; its mask says where and its opacity how much.
    const { routing: _routing, gain: _gain, transform: _transform, layout: _layout, typography: _typography, ...presentation } = parsePresentation(element, diagnostics, { pixels: true, grades: true });
    const unsupported = [
      ...["region", "fit", "blend", "class"].filter((name) => attribute(element, name) !== undefined),
      ...elements(element.children).filter((child) => child.name === "Transform" || child.name === "Layout" || child.name === "Typography").map((child) => `<${child.name}>`)
    ];
    if (unsupported.length > 0) diagnostics.push(error("VML_ADJUSTMENT", `An Adjustment takes on, offset, duration, opacity, Effects, Mask and Animate, not ${unsupported.join(", ")}.`, element.range));
    // Its mask and opacity mix one processed picture over the one beneath, and corrections take several steps to make it.
    const mixes = presentation.masks?.length || (presentation.visual?.opacity ?? 1) !== 1 || presentation.animations?.some((animation) => animation.property === "opacity");
    if (mixes && presentation.visualEffects?.some((effect) => effect.kind === "correction")) diagnostics.push(error("VML_ADJUSTMENT_CORRECTION", "An Adjustment with a Correction takes no Mask or opacity of its own. Put the Mask on its corrections, and set how much of each effect shows with amount or intensity.", element.range));
    validateOptionalDuration(duration, element.range, diagnostics, false, profile);
    validateOptionalDuration(offset, element.range, diagnostics, true, profile);
    const id = stringAttr(element, "id");
    const on = stringAttr(element, "on");
    return {
      kind: "adjustment",
      element,
      ...(id ? { id } : {}),
      ...(stringAttr(element, "uid") ? { uid: stringAttr(element, "uid") } : {}),
      ...(duration ? { duration } : {}),
      ...(offset ? { offset } : {}),
      ...(on ? { on } : {}),
      ...presentation
    };
  }

  if (element.name === "Component") {
    const name = requiredString(element, "name", diagnostics);
    const duration = stringAttr(element, "duration");
    const offset = stringAttr(element, "offset");
    const presentation = parsePresentation(element, diagnostics);
    validateOptionalDuration(duration, element.range, diagnostics, false, profile);
    validateOptionalDuration(offset, element.range, diagnostics, true, profile);

    const props = parseComponentProps(element, diagnostics);
    const componentElements = parseComponentElements(element, diagnostics);
    const id = stringAttr(element, "id");
    const on = stringAttr(element, "on");
    const block = stringAttr(element, "block");
    if (!name) {
      return undefined;
    }

    return {
      kind: "component",
      name,
      props,
      ...(componentElements !== undefined ? { elements: componentElements } : {}),
      element,
      ...(id ? { id } : {}),
      ...(block ? { block } : {}),
      ...(stringAttr(element, "uid") ? { uid: stringAttr(element, "uid") } : {}),
      ...(duration ? { duration } : {}),
      ...(offset ? { offset } : {}),
      ...(on ? { on } : {}),
      ...presentation
    };
  }

  if (isImportedComponent(element, document)) {
    const refPath = importPath(document, graph, element.name, diagnostics, element.range);
    if (!refPath) {
      return undefined;
    }

    const on = stringAttr(element, "on");
    const offset = stringAttr(element, "offset");
    const range = stringAttr(element, "range");
    const speed = scalarString(element, "speed", diagnostics);
    if (speed) validateTimeRemap(speed, undefined, element.range, diagnostics);
    if (stringAttr(element, "playback")) diagnostics.push(error("VML_SEQUENCE_REMAP", "Nested sequences support a source range and constant forward speed.", element.range));
    // A subcomp's effects grade the footage inside it and its masks cut its picture as a whole.
    const presentation = parsePresentation(element, diagnostics, { pixels: true, grades: true });
    validateOptionalDuration(offset, element.range, diagnostics, true, profile);
    const id = stringAttr(element, "id");
    return {
      kind: "sequence",
      ...(id ? { id } : {}),
      refName: element.name,
      ...(range ? { range } : {}),
      ...(speed ? { speed } : {}),
      refPath,
      element,
      ...(stringAttr(element, "uid") ? { uid: stringAttr(element, "uid") } : {}),
      ...(offset ? { offset } : {}),
      ...(on ? { on } : {}),
      ...presentation
    };
  }

  diagnostics.push(error("VML_TAG", `Unsupported tag ${element.name}.`, element.range));
  return undefined;
}

// Component props are every non-reserved attribute. They cross into the renderer's
// JSON inputProps, so only serializable values (string + JSON literals) are allowed;
// an imported identifier as a prop is rejected.
function parseComponentProps(element: VmlElement, diagnostics: Diagnostic[]): Record<string, unknown> {
  return parseSerializableAttrs(element, diagnostics, RESERVED_COMPONENT_ATTRS, {
    code: "VML_COMPONENT_PROP",
    label: "Component prop"
  });
}

function parseComponentElements(element: VmlElement, diagnostics: Diagnostic[]): ComponentElementOffsets | undefined {
  const declared = attribute(element, "elements");
  if (!declared) {
    return undefined;
  }
  if (declared.value.kind !== "literal" || !isJsonRecord(declared.value.value)) {
    diagnostics.push(error("VML_COMPONENT_ELEMENTS", "Component elements must be an object mapping ids to finite x/y offsets.", declared.range));
    return undefined;
  }

  const parsed: ComponentElementOffsets = {};
  for (const [id, value] of Object.entries(declared.value.value)) {
    if (!isJsonRecord(value) || !isFiniteNumber(value.x) || !isFiniteNumber(value.y)) {
      diagnostics.push(error("VML_COMPONENT_ELEMENTS", `Component element "${id}" must declare finite numeric x and y offsets.`, declared.range));
      continue;
    }
    parsed[id] = { x: value.x, y: value.y };
  }
  return parsed;
}

function parseSerializableAttrs(
  element: VmlElement,
  diagnostics: Diagnostic[],
  reserved: ReadonlySet<string>,
  messages: { code: string; label: string }
): Record<string, JsonValue> {
  const props: Record<string, JsonValue> = {};
  for (const attribute of element.attrs) {
    if (reserved.has(attribute.name)) {
      continue;
    }

    if (attribute.value.kind === "string" || attribute.value.kind === "literal") {
      props[attribute.name] = attribute.value.value;
      continue;
    }

    diagnostics.push(
      error(messages.code, `${messages.label} "${attribute.name}" must be a string or JSON literal, not an identifier.`, attribute.range)
    );
  }

  return props;
}

function isTransitionKind(value: string): value is TransitionKind {
  return TRANSITION_KINDS.some((kind) => kind === value);
}

function parsePresentation(element: VmlElement, diagnostics: Diagnostic[], options: { clipGain?: boolean; pixels?: boolean; grades?: boolean } = {}): TimelinePresentation {
  const routing = options.clipGain ? parseAudioRouting(element, diagnostics) : undefined;
  const visual = parseVisualIntent(element, diagnostics, options.grades === true);
  const transform = parseTransformIntent(childElement(element, "Transform"), diagnostics);
  const layout = parseLayoutIntent(childElement(element, "Layout"), diagnostics);
  const style = parseStyleIntent(childElement(element, "Style"));
  const typography = parseTypographyIntent(childElement(element, "Typography"));
  const backdrop = element.name === "Title" || element.name === "Text" ? parseBackdrop(childElement(element, "Backdrop"), diagnostics) : undefined;
  const animations = parseAnimations(element, diagnostics);
  // Effects and masks work on decoded pixels, which only footage and stills have.
  const pixels = options.pixels === true;
  if (!pixels && elements(element.children).some((child) => child.name === "Effects" || child.name === "Mask")) {
    diagnostics.push(error("VML_VISUAL_EFFECT", "Effects and masks apply to clips, images, subcomps and adjustments.", element.range));
  }
  const visualEffects = pixels ? parseVisualEffects(element, visual, style, diagnostics, animations) : [];
  const masks = pixels ? parseMasks(element, diagnostics) : [];
  const uid = stringAttr(element, "uid");
  const trackId = stringAttr(element, "track");
  const layer = stringAttr(element, "layer");
  // A component may have had a setting of that name before it had this meaning: it is still given it, whatever it says.
  const stackOrder = integerAttr(element, "stackOrder", element.name === "Component" ? [] : diagnostics);
  const enabled = booleanAttr(element, "enabled", diagnostics);
  const locked = booleanAttr(element, "locked", diagnostics);
  const gain = options.clipGain ? parseClipGain(element, diagnostics) : undefined;
  return {
    ...(visualEffects.length ? { visualEffects } : {}),
    ...(masks.length ? { masks } : {}),
    ...(routing ? { routing } : {}),
    ...(uid !== undefined ? { uid } : {}),
    ...(trackId !== undefined ? { trackId } : {}),
    ...(layer !== undefined ? { layer } : {}),
    ...(stackOrder !== undefined ? { stackOrder } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(locked !== undefined ? { locked } : {}),
    ...(gain !== undefined ? { gain } : {}),
    ...(visual ? { visual } : {}),
    ...(transform ? { transform } : {}),
    ...(layout ? { layout } : {}),
    ...(style ? { style } : {}),
    ...(typography ? { typography } : {}),
    ...(backdrop ? { backdrop } : {}),
    ...(animations ? { animations } : {})
  };
}

function parseVisualEffects(element: VmlElement, visual: VisualIntent | undefined, style: StyleIntent | undefined, diagnostics: Diagnostic[], parentAnimations: AnimationIntent[] | undefined): GradeEffect[] {
  const effects: GradeEffect[] = [];
  const filterAnimations = (name: string, property: "blur" | "brightness" | "contrast") => {
    const tracks = parentAnimations?.filter((animation) => animation.property === name || animation.property === `style.${name}`);
    const value = (input: JsonValue): JsonValue => {
      if (typeof input === "string" || typeof input === "number") return legacyFilterNumber(input, property, element, diagnostics) ?? input;
      diagnostics.push(error("VML_VISUAL_EFFECT", `${name} animation requires numeric scalar values.`, element.range));
      return input;
    };
    return tracks?.length ? { animations: tracks.map((animation) => ({ ...animation, property: property === "blur" ? "radius" : property,
      keys: animation.keys.map((key): Keyframe => ({ ...key, value: value(key.value), ...(key.controls ? { controls: { ...key.controls, values: [value(key.controls.values[0]), value(key.controls.values[1])] } } : {}) })) })) } : {};
  };
  if (visual?.lut) effects.push({ kind: "lut", ...visual.lut });
  const blur = filterAnimations("filterBlur", "blur"), brightnessTracks = filterAnimations("filterBrightness", "brightness"), contrastTracks = filterAnimations("filterContrast", "contrast");
  if (style?.filterBlur !== undefined || blur.animations) {
    const radius = legacyFilterNumber(style?.filterBlur ?? 0, "blur", element, diagnostics);
    if (radius !== undefined) effects.push({ kind: "blur", radius, workingSpace: "display", ...blur });
  }
  if (style?.filterBrightness !== undefined || brightnessTracks.animations) {
    const brightness = legacyFilterNumber(style?.filterBrightness ?? 1, "brightness", element, diagnostics);
    if (brightness !== undefined) effects.push({ kind: "color", exposure: 0, brightness, contrast: 1, saturation: 1, temperature: 0, tint: 0, workingSpace: "display", ...brightnessTracks });
  }
  if (style?.filterContrast !== undefined || contrastTracks.animations) {
    const contrast = legacyFilterNumber(style?.filterContrast ?? 1, "contrast", element, diagnostics);
    if (contrast !== undefined) effects.push({ kind: "color", exposure: 0, contrast, saturation: 1, temperature: 0, tint: 0, workingSpace: "display", ...contrastTracks });
  }
  const declarations = elements(element.children).filter((child) => child.name === "Effects");
  if (declarations.length > 1) diagnostics.push(error("VML_VISUAL_EFFECT", "An item may declare one ordered Effects chain.", element.range));
  for (const declaration of declarations) {
    for (const child of elements(declaration.children)) {
      const effect = child.name === "Correction" ? parseCorrection(child, diagnostics) : parseCheckedEffect(child, diagnostics);
      if (effect) effects.push(effect);
    }
    // Edits written before these tags may run past the native renderer's limits, and it says so where they are drawn.
    if (gradeIsNew(effects) && gradeOverflows(gradeSize(effects))) diagnostics.push(error("VML_GRADE_LIMIT", tooMuchGrade, declaration.range));
  }
  return effects;
}

/** Keyframes outside a correction, of tags older than it, were not held to their values: those keep compiling. */
function parseCheckedEffect(element: VmlElement, diagnostics: Diagnostic[], corrected = false): VisualEffect | undefined {
  const animations = parseAnimations(element, diagnostics);
  const effect = parseVisualEffect(element, diagnostics);
  if (!effect) return undefined;
  const problem = visualEffectProblem(effect);
  if (problem) diagnostics.push(error("VML_VISUAL_EFFECT", problem, element.range));
  if (corrected || effect.kind === "wheels" || effect.kind === "hueCurve") checkKeys(element, animations, (property, value) => effectKeyProblem(effect, property, value), "VML_VISUAL_EFFECT", diagnostics);
  return { ...effect, ...(animations ? { animations } : {}) };
}

/** One element read on its own, for an edit that compares what is written with what should be. What is wrong with it was said when the project was read. */
const alone = (element: VmlElement): VmlElement => ({ ...element, children: [element] });
export const readEffect = (element: VmlElement): GradeEffect | undefined => (element.name === "Correction" ? parseCorrection(element, []) : parseCheckedEffect(element, []));
export const readColorKey = (element: VmlElement): ColorKey => parseColorKey(element, []);
export const readMask = (element: VmlElement): MaskIntent | undefined => parseMasks(alone(element), [])[0];
export const readAnimation = (element: VmlElement): AnimationIntent | undefined => parseAnimations(alone(element), [])?.[0];
export const readKeyframe = (element: VmlElement): Keyframe | undefined => parseKeyframes(alone(element), [])[0];
export const readVoiceProcessor = (element: VmlElement): VoiceProcessors | undefined => parseVoiceProcessors(alone(element), []);

const CORRECTION_CHILDREN = ["Key", "Mask", "Color", "Wheels", "Levels", "Curves", "HueCurve", "Lut", "Blur", "Sharpen", "Animate"];

function parseCorrection(element: VmlElement, diagnostics: Diagnostic[]): Correction {
  requireOnly(element, ["name", "enabled", "amount"], CORRECTION_CHILDREN, "VML_CORRECTION", diagnostics);
  const name = stringAttr(element, "name");
  const animations = parseAnimations(element, diagnostics);
  const children = elements(element.children);
  const [keyElement, ...extraKeys] = children.filter((child) => child.name === "Key");
  for (const extra of extraKeys) diagnostics.push(error("VML_CORRECTION", "A Correction has at most one Key.", extra.range));
  const key = keyElement ? parseColorKey(keyElement, diagnostics) : undefined;
  const masks = parseMasks(element, diagnostics, true);
  if (!keyElement && !children.some((child) => child.name === "Mask")) diagnostics.push(error("VML_CORRECTION", "A Correction needs a Key, a Mask or both to say where it applies.", element.range));
  const correction: Correction = {
    kind: "correction",
    ...(name !== undefined ? { name } : {}),
    enabled: booleanAttr(element, "enabled", diagnostics) ?? true,
    amount: numericAttribute(element, "amount", diagnostics) ?? 1,
    ...(key ? { key } : {}),
    ...(masks.length ? { masks } : {}),
    effects: children.filter((child) => CORRECTION_CHILDREN.includes(child.name) && !["Key", "Mask", "Animate"].includes(child.name)).flatMap((child) => parseCheckedEffect(child, diagnostics, true) ?? []),
    ...(animations ? { animations } : {})
  };
  checkKeys(element, animations, (property, value) => effectKeyProblem(correction, property, value), "VML_CORRECTION", diagnostics);
  const problem = correctionProblem(correction);
  if (problem) diagnostics.push(error("VML_CORRECTION", problem, element.range));
  return correction;
}

function parseColorKey(element: VmlElement, diagnostics: Diagnostic[]): ColorKey {
  requireOnly(element, ["hue", "saturation", "brightness", "softness", "invert"], [], "VML_CORRECTION", diagnostics);
  const range = (name: string): [number, number] | undefined => {
    const written = attribute(element, name);
    if (!written) return undefined;
    const value = written.value.kind === "literal" ? written.value.value : undefined;
    if (Array.isArray(value) && value.length === 2 && isFiniteNumber(value[0]) && isFiniteNumber(value[1])) return [value[0], value[1]];
    diagnostics.push(error("VML_CORRECTION", `Key ${name} must be [from, to].`, written.range));
    return undefined;
  };
  const hue = range("hue"), saturation = range("saturation"), brightness = range("brightness");
  return {
    ...(hue ? { hue } : {}),
    ...(saturation ? { saturation } : {}),
    ...(brightness ? { brightness } : {}),
    softness: numericAttribute(element, "softness", diagnostics) ?? 0,
    invert: booleanAttr(element, "invert", diagnostics) ?? false
  };
}

/** Holds an element's keyframes to the properties it has and the values they take. */
function checkKeys(element: VmlElement, animations: AnimationIntent[] | undefined, check: (property: string, value: JsonValue) => string | undefined, code: string, diagnostics: Diagnostic[]): void {
  const problem = tracksProblem(animations, check);
  if (problem) diagnostics.push(error(code, problem, element.range));
}

/** One `<Effects>` child as its effect, its values checked by the caller. */
function parseVisualEffect(child: VmlElement, diagnostics: Diagnostic[]): VisualEffect | undefined {
  const number = (name: string, fallback: number) => numericAttribute(child, name, diagnostics) ?? fallback;
  if (child.name === "Color") {
    const grade: ColorGrade = {};
    for (const name of COLOR_PARAMETER_NAMES) {
      const value = numericAttribute(child, name, diagnostics);
      if (value !== undefined) grade[name] = value;
    }
    return colorEffect(grade);
  }
  if (child.name === "Lut") {
    const file = requiredString(child, "file", diagnostics);
    if (file && !isProjectRelativeCubePath(file)) diagnostics.push(error("VML_LUT_PATH", "LUTs require a project-relative .cube path.", child.range));
    return file ? { kind: "lut", file, intensity: number("intensity", 1) } : undefined;
  }
  if (child.name === "Blur") return { kind: "blur", radius: number("radius", 0) };
  if (child.name === "Sharpen") return { kind: "sharpen", amount: number("amount", 0) };
  if (child.name === "Levels") {
    return { kind: "levels", channel: toneChannel(child, diagnostics), blackPoint: number("blackPoint", 0), whitePoint: number("whitePoint", 1), gamma: number("gamma", 1), outputBlack: number("outputBlack", 0), outputWhite: number("outputWhite", 1) };
  }
  if (child.name === "Wheels") {
    requireOnly(child, [...WHEEL_NAMES, "amount"], ["Animate"], "VML_VISUAL_EFFECT", diagnostics);
    const push = (name: WheelName): WheelPush => {
      const written = attribute(child, name);
      if (!written) return [0, 0, 0];
      if (written.value.kind === "literal" && isWheelPush(written.value.value)) return written.value.value;
      diagnostics.push(error("VML_VISUAL_EFFECT", `Wheels ${name} must be [red, blue, brightness] in stops, each within -${WHEEL_LIMIT}..${WHEEL_LIMIT}.`, written.range));
      return [0, 0, 0];
    };
    return { kind: "wheels", shadows: push("shadows"), midtones: push("midtones"), highlights: push("highlights"), overall: push("overall"), amount: number("amount", 1) };
  }
  if (child.name === "HueCurve") {
    requireOnly(child, ["changes", "points", "amount"], ["Animate"], "VML_VISUAL_EFFECT", diagnostics);
    const changes = HUE_CURVE_CHANGES.find((candidate) => candidate === stringAttr(child, "changes"));
    if (!changes) { diagnostics.push(error("VML_VISUAL_EFFECT", "HueCurve changes must be hue, saturation or brightness.", child.range)); return undefined; }
    const points = numberPairs(attr(child, "points"));
    if (!points) { diagnostics.push(error("VML_VISUAL_EFFECT", "HueCurve points must be a list of [hue, change] pairs.", child.range)); return undefined; }
    return { kind: "hueCurve", changes, points, amount: number("amount", 1) };
  }
  if (child.name === "Curves") {
    const interpolation = stringAttr(child, "interpolation") ?? "smooth";
    if (interpolation !== "smooth" && interpolation !== "linear") {
      diagnostics.push(error("VML_VISUAL_EFFECT", "Curves interpolation must be smooth or linear.", child.range));
      return undefined;
    }
    const declared = attr(child, "points");
    const points: [number, number][] = [];
    if (declared?.kind === "literal" && Array.isArray(declared.value)) {
      for (const point of declared.value) {
        if (Array.isArray(point) && point.length === 2 && typeof point[0] === "number" && typeof point[1] === "number") points.push([point[0], point[1]]);
        else { diagnostics.push(error("VML_VISUAL_EFFECT", "Curves points must be [input, output] pairs within 0..1.", child.range)); return undefined; }
      }
    } else if (declared) { diagnostics.push(error("VML_VISUAL_EFFECT", "Curves points must be [input, output] pairs within 0..1.", child.range)); return undefined; }
    const identity: [number, number][] = [[0, 0], [1, 1]];
    return { kind: "curves", channel: toneChannel(child, diagnostics), points: points.length > 0 ? points : identity, interpolation, amount: number("amount", 1) };
  }
  diagnostics.push(error("VML_VISUAL_EFFECT", `Unsupported effect ${child.name}.`, child.range));
  return undefined;
}

/** A literal list of number pairs, or nothing where it is written any other way. */
function numberPairs(value: AttributeValue | undefined): [number, number][] | undefined {
  if (value?.kind !== "literal" || !Array.isArray(value.value)) return undefined;
  const pairs: [number, number][] = [];
  for (const pair of value.value) {
    if (!Array.isArray(pair) || pair.length !== 2 || !isFiniteNumber(pair[0]) || !isFiniteNumber(pair[1])) return undefined;
    pairs.push([pair[0], pair[1]]);
  }
  return pairs;
}

function toneChannel(element: VmlElement, diagnostics: Diagnostic[]): ToneChannel {
  const channel = stringAttr(element, "channel") ?? "rgb";
  const known = TONE_CHANNELS.find((candidate) => candidate === channel);
  if (!known) diagnostics.push(error("VML_VISUAL_EFFECT", `${element.name} channel must be rgb, red, green or blue.`, element.range));
  return known ?? "rgb";
}

function legacyFilterNumber(value: string | number, kind: string, element: VmlElement, diagnostics: Diagnostic[]): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string") {
    const match = /^(\d+(?:\.\d+)?)(px|%)?$/.exec(value.trim());
    if (match && (kind !== "blur" || match[2] !== "%")) return Number(match[1]) / (match[2] === "%" ? 100 : 1);
  }
  diagnostics.push(error("VML_VISUAL_EFFECT", `${kind} requires a supported nonnegative numeric filter value.`, element.range));
  return undefined;
}

function parseMasks(element: VmlElement, diagnostics: Diagnostic[], corrected = false): MaskIntent[] {
  return elements(element.children).filter((child) => child.name === "Mask").flatMap((child): MaskIntent[] => {
    const shape = stringAttr(child, "shape") ?? "rectangle";
    if (shape !== "rectangle" && shape !== "ellipse" && shape !== "polygon") { diagnostics.push(error("VML_MASK", "Mask shape must be rectangle, ellipse or polygon.", child.range)); return []; }
    const x = numericAttribute(child, "x", diagnostics), y = numericAttribute(child, "y", diagnostics), width = numericAttribute(child, "width", diagnostics), height = numericAttribute(child, "height", diagnostics), feather = numericAttribute(child, "feather", diagnostics) ?? 0, rotation = numericAttribute(child, "rotation", diagnostics) ?? 0, invert = booleanAttr(child, "invert", diagnostics) ?? false;
    let rect: RenderRect | undefined;
    if (x !== undefined || y !== undefined || width !== undefined || height !== undefined) {
      if (width !== undefined && height !== undefined && width > 0 && height > 0) rect = { x: x ?? 0, y: y ?? 0, width, height };
      else diagnostics.push(error("VML_MASK", "Explicit mask rectangles need positive width and height in owning-canvas pixels.", child.range));
    }
    let points: [number, number][] | undefined;
    const declared = attr(child, "points");
    if (declared?.kind === "literal" && Array.isArray(declared.value)) {
      points = [];
      for (const point of declared.value) {
        if (Array.isArray(point) && point.length === 2 && typeof point[0] === "number" && typeof point[1] === "number" && point.every(Number.isFinite)) points.push([point[0], point[1]]);
        else diagnostics.push(error("VML_MASK", "Polygon points must be finite pixel coordinate pairs.", child.range));
      }
    } else if (declared) diagnostics.push(error("VML_MASK", "Polygon points must be coordinate pairs.", child.range));
    if ((shape === "polygon" && (!points || points.length < 3)) || feather < 0) diagnostics.push(error("VML_MASK", "Polygon masks need at least three points and feather must not be negative.", child.range));
    const animations = parseAnimations(child, diagnostics);
    if (shape === "polygon" && attr(child, "rotation")) diagnostics.push(error("VML_MASK", "A polygon mask turns by its points; rotation is for rectangles and ellipses.", child.range));
    const mask: MaskIntent = { shape, feather, invert, ...(rect ? { rect } : {}), ...(points ? { points } : {}), ...(rotation !== 0 ? { rotation } : {}), ...(animations ? { animations } : {}) };
    // As with effects: a mask outside a correction is held to what is new in it, its rotation.
    checkKeys(child, corrected ? animations : animations?.filter(({ property }) => property === "rotation"), (property, value) => maskKeyProblem(mask, property, value), "VML_MASK", diagnostics);
    return [mask];
  });
}

function parseClipGain(element: VmlElement, diagnostics: Diagnostic[]): number | undefined {
  const value = attr(element, "gain");
  if (!value) return undefined;
  if (value.kind === "literal" && typeof value.value === "number" && Number.isFinite(value.value) && value.value >= 0) return value.value;
  if (value.kind === "string" && /^[-+]?\d+(?:\.\d+)?dB$/i.test(value.value)) {
    const gain = 10 ** (Number(value.value.slice(0, -2)) / 20);
    if (Number.isFinite(gain)) return gain;
  }
  diagnostics.push(error("VML_CLIP_GAIN", "gain must be a nonnegative linear number or a decibel value such as -6dB.", element.range));
  return undefined;
}

function numericAttribute(element: VmlElement, name: string, diagnostics: Diagnostic[]): number | undefined {
  const value = attr(element, name);
  if (!value) return undefined;
  const number = value.kind === "literal" && typeof value.value === "number" ? value.value : value.kind === "string" && /^[-+]?\d+(?:\.\d+)?$/.test(value.value) ? Number(value.value) : undefined;
  if (number !== undefined && Number.isFinite(number)) return number;
  diagnostics.push(error("VML_AUDIO_VALUE", `${name} requires a finite number.`, element.range));
  return undefined;
}

function parseAudioRouting(element: VmlElement, diagnostics: Diagnostic[]): AudioRouting | undefined {
  const rawChannels = stringAttr(element, "channels");
  if (attr(element, "channels") && rawChannels === undefined) diagnostics.push(error("VML_AUDIO_CHANNEL", "channels requires one-based CSV source indices, such as channels=\"1,2\".", element.range));
  let channels: number[] | undefined;
  if (rawChannels !== undefined) {
    const parsed = rawChannels.split(",").map((channel) => Number(channel.trim()) - 1);
    if (parsed.length > 0 && parsed.length <= 2 && parsed.every((channel) => Number.isInteger(channel) && channel >= 0)) channels = parsed;
    else diagnostics.push(error("VML_AUDIO_CHANNEL", "channels selects one or two source channels using one-based indices.", element.range));
  }
  const bus = stringAttr(element, "bus");
  const pan = numericAttribute(element, "pan", diagnostics);
  if (pan !== undefined && (pan < -1 || pan > 1)) diagnostics.push(error("VML_AUDIO_PAN", "pan must be between -1 and 1.", element.range));
  const mute = booleanAttr(element, "mute", diagnostics);
  const routing: AudioRouting = { ...(channels ? { channels } : {}), ...(bus ? { bus } : {}), ...(pan !== undefined ? { pan } : {}), ...(mute !== undefined ? { mute } : {}) };
  return Object.keys(routing).length ? routing : undefined;
}

function parseBus(element: VmlElement, diagnostics: Diagnostic[], profile: VideoProfile): BusDefinition | undefined {
  const id = requiredString(element, "id", diagnostics);
  if (!id) return undefined;
  const route = stringAttr(element, "route"), gain = parseClipGain(element, diagnostics), pan = numericAttribute(element, "pan", diagnostics), mute = booleanAttr(element, "mute", diagnostics), under = stringAttr(element, "under"), limiter = numericAttribute(element, "limiter", diagnostics), release = stringAttr(element, "release"), animations = parseAnimations(element, diagnostics);
  const duck = parseBusDuck(element, diagnostics), loudness = masterLevel(element, id, "loudness", diagnostics), ceiling = masterLevel(element, id, "ceiling", diagnostics);
  if (duck && !under) diagnostics.push(error("VML_AUDIO_DUCK", "duck says how a bus steps back, so it needs under to say which bus it steps back for.", element.range));
  if (pan !== undefined && (pan < -1 || pan > 1)) diagnostics.push(error("VML_AUDIO_PAN", "Bus pan must be between -1 and 1.", element.range));
  if (limiter !== undefined && (id !== "master" || limiter <= 0 || limiter > 1)) diagnostics.push(error("VML_AUDIO_LIMITER", "Only the master bus supports a limiter ceiling in (0,1].", element.range));
  validateOptionalDuration(release, element.range, diagnostics, false, profile);
  if (animations?.some((animation) => animation.domain === "source")) diagnostics.push(error("VML_ANIMATION_SOURCE", "Buses have a sequence clock, not a source media clock.", element.range));
  return { id, element, ...(route ? { route } : {}), ...(gain !== undefined ? { gain } : {}), ...(pan !== undefined ? { pan } : {}), ...(mute !== undefined ? { mute } : {}), ...(under ? { under } : {}), ...(limiter !== undefined ? { limiter } : {}), ...(release ? { release } : {}), ...(duck ? { duck } : {}), ...(loudness !== undefined ? { loudness } : {}), ...(ceiling !== undefined ? { ceiling } : {}), ...(animations ? { animations } : {}) };
}

function masterLevel(element: VmlElement, id: string, name: "loudness" | "ceiling", diagnostics: Diagnostic[]): number | undefined {
  const value = numericAttribute(element, name, diagnostics);
  if (value === undefined) return undefined;
  const { min, max, unit } = LOUDNESS_LIMITS[name];
  if (id !== "master") diagnostics.push(error("VML_AUDIO_LOUDNESS", `${name} belongs on the master bus.`, element.range));
  else if (value < min || value > max) diagnostics.push(error("VML_AUDIO_LOUDNESS", `${name} must be within ${min}..${max} ${unit}.`, element.range));
  return value;
}

function parseBusDuck(element: VmlElement, diagnostics: Diagnostic[]): BusDuck | undefined {
  const written = attribute(element, "duck");
  if (!written) return undefined;
  const wrong = (message: string) => { diagnostics.push(error("VML_AUDIO_DUCK", message, written.range)); return undefined; };
  if (written.value.kind !== "literal" || !isJsonRecord(written.value.value)) return wrong('duck must be an object, such as duck={{ by: 9, follow: "speech", attack: "120ms", release: "650ms" }}.');
  const { by, follow, attack, release, ...unknown } = written.value.value;
  const [extra] = Object.keys(unknown);
  if (extra !== undefined) return wrong(`duck takes by, follow, attack and release, not ${extra}.`);
  if (by !== undefined && !(typeof by === "number" && by >= 0 && by <= 60)) return wrong("duck by must be within 0..60 dB.");
  if (follow !== undefined && follow !== "speech" && follow !== "words") return wrong('duck follow must be "speech", for whatever is heard, or "words", for the words that are said. Leave it out to go by where the items are placed.');
  const duck: BusDuck = { ...(by !== undefined ? { by } : {}), ...(follow ? { follow } : {}) };
  for (const [name, value] of [["attack", attack], ["release", release]] as const) {
    if (value === undefined) continue;
    try {
      if (typeof value !== "string") throw new Error();
      const time = parseDuration(value);
      if (time.num < 0 || cmp(time, rational(10)) > 0) throw new Error();
      duck[name] = time;
    } catch { return wrong(`duck ${name} must be a time within 0..10s, such as "120ms".`); }
  }
  return duck;
}

function parseUnitInterval(element: VmlElement, name: string, code: string, diagnostics: Diagnostic[]): number | undefined {
  const value = attribute(element, name);
  if (!value) {
    return undefined;
  }
  if (value.value.kind === "literal" && typeof value.value.value === "number" && Number.isFinite(value.value.value) && value.value.value >= 0 && value.value.value <= 1) {
    return value.value.value;
  }
  diagnostics.push(error(code, `${name} must be a number from 0 to 1.`, value.range));
  return undefined;
}

function parseTransformIntent(element: VmlElement | undefined, diagnostics: Diagnostic[]): TransformIntent | undefined {
  if (!element) {
    return undefined;
  }
  const transform: TransformIntent = {};
  assignStringOrNumber(transform, "x", element, "x");
  assignStringOrNumber(transform, "y", element, "y");
  assignStringOrNumber(transform, "z", element, "z");
  assignJson(transform, "position", element, "position", diagnostics);
  assignJson(transform, "scale", element, "scale", diagnostics);
  assignNumber(transform, "scaleX", element, "scaleX");
  assignNumber(transform, "scaleY", element, "scaleY");
  assignNumber(transform, "scaleZ", element, "scaleZ");
  assignJson(transform, "rotation", element, "rotation", diagnostics);
  assignStringOrNumber(transform, "rotationX", element, "rotationX");
  assignStringOrNumber(transform, "rotationY", element, "rotationY");
  assignStringOrNumber(transform, "rotationZ", element, "rotationZ");
  assignJson(transform, "anchor", element, "anchor", diagnostics);
  assignStringOrNumber(transform, "perspective", element, "perspective");
  return Object.keys(transform).length > 0 ? transform : undefined;
}

function parseLayoutIntent(element: VmlElement | undefined, diagnostics: Diagnostic[]): LayoutIntent | undefined {
  if (!element) {
    return undefined;
  }
  const layout: LayoutIntent = {};
  assignStringOrNumber(layout, "width", element, "width");
  assignStringOrNumber(layout, "height", element, "height");
  assignString(layout, "fit", element, "fit");
  const crop = attribute(element, "crop");
  if (crop) {
    if (crop.value.kind === "literal") {
      const parsed = parseCropInsets(crop.value.value);
      if (parsed) {
        layout.crop = parsed;
      } else {
        diagnostics.push(error("VML_LAYOUT_CROP", "crop must be {left,top,right,bottom} normalized from 0 to 1.", crop.range));
      }
    } else {
      diagnostics.push(error("VML_LAYOUT_CROP", "crop must be {left,top,right,bottom} normalized from 0 to 1.", crop.range));
    }
  }
  assignString(layout, "objectPosition", element, "objectPosition");
  if (layout.objectPosition !== undefined && !parseObjectPosition(layout.objectPosition)) {
    // The picture is shown with the CSS value as it is; only carrying a mask onto it under effects needs to read it.
    diagnostics.push(warning("VML_LAYOUT_OBJECT_POSITION", `objectPosition "${layout.objectPosition}" uses units a mask cannot be placed through (it reads keywords, percentages, pixels and calc() of them): the picture shows as written, but a mask on it under effects or an adjustment cannot be placed.`, attribute(element, "objectPosition")?.range ?? element.range));
  }
  assignString(layout, "safeArea", element, "safeArea");
  assignString(layout, "align", element, "align");
  return Object.keys(layout).length > 0 ? layout : undefined;
}

function parseStyleIntent(element: VmlElement | undefined): StyleIntent | undefined {
  if (!element) {
    return undefined;
  }
  const style: StyleIntent = {};
  assignBoolean(style, "visible", element, "visible");
  assignNumber(style, "opacity", element, "opacity");
  assignString(style, "blendMode", element, "blendMode");
  assignString(style, "background", element, "background");
  assignString(style, "backgroundColor", element, "backgroundColor");
  assignStringOrNumber(style, "borderWidth", element, "borderWidth");
  assignString(style, "borderStyle", element, "borderStyle");
  assignString(style, "borderColor", element, "borderColor");
  assignStringOrNumber(style, "borderRadius", element, "borderRadius");
  assignStringOrNumber(style, "radius", element, "radius");
  assignString(style, "fill", element, "fill");
  assignString(style, "strokeColor", element, "strokeColor");
  assignStringOrNumber(style, "strokeWidth", element, "strokeWidth");
  assignString(style, "shadow", element, "shadow");
  assignStringOrNumber(style, "filterBlur", element, "filterBlur");
  assignStringOrNumber(style, "filterBrightness", element, "filterBrightness");
  assignStringOrNumber(style, "filterContrast", element, "filterContrast");
  return Object.keys(style).length > 0 ? style : undefined;
}

function parseTypographyIntent(element: VmlElement | undefined): TypographyIntent | undefined {
  if (!element) {
    return undefined;
  }
  const typography: TypographyIntent = {};
  assignString(typography, "font", element, "font");
  assignString(typography, "fontFamily", element, "fontFamily");
  assignStringOrNumber(typography, "fontSize", element, "fontSize");
  assignStringOrNumber(typography, "size", element, "size");
  assignStringOrNumber(typography, "fontWeight", element, "fontWeight");
  assignStringOrNumber(typography, "weight", element, "weight");
  assignString(typography, "fontStyle", element, "fontStyle");
  assignString(typography, "color", element, "color");
  assignString(typography, "textAlign", element, "textAlign");
  assignString(typography, "align", element, "align");
  assignString(typography, "verticalAlign", element, "verticalAlign");
  assignStringOrNumber(typography, "padding", element, "padding");
  assignString(typography, "textStroke", element, "textStroke");
  assignStringOrNumber(typography, "textStrokeWidth", element, "textStrokeWidth");
  assignString(typography, "textStrokeColor", element, "textStrokeColor");
  assignString(typography, "textShadow", element, "textShadow");
  assignStringOrNumber(typography, "letterSpacing", element, "letterSpacing");
  assignStringOrNumber(typography, "lineHeight", element, "lineHeight");
  assignString(typography, "textTransform", element, "textTransform");
  assignString(typography, "textDecoration", element, "textDecoration");
  assignStringOrNumber(typography, "wordSpacing", element, "wordSpacing");
  assignString(typography, "direction", element, "direction");
  assignBooleanOrString(typography, "wrap", element, "wrap");
  return Object.keys(typography).length > 0 ? typography : undefined;
}

/** The corners and the room each one has where its element says none. */
export const BACKDROPS = { highlight: { corners: 0.16, spacing: 0.22 }, card: { corners: 0.3, spacing: 0.46 } } as const;

function parseBackdrop(element: VmlElement | undefined, diagnostics: Diagnostic[]): BackdropIntent | undefined {
  if (!element) return undefined;
  const kind = stringAttr(element, "kind"), color = stringAttr(element, "color");
  if (kind !== "highlight" && kind !== "card") {
    diagnostics.push(error("VML_BACKDROP", 'A Backdrop needs a kind, "highlight" or "card".', element.range));
    return undefined;
  }
  if (color === undefined || !/^#(?:[\da-f]{6}|[\da-f]{8})$/i.test(color)) {
    diagnostics.push(error("VML_BACKDROP", 'A Backdrop needs a color like "#0c0a09", or "#0c0a09cc" to see through it.', element.range));
    return undefined;
  }
  const share = (name: "corners" | "spacing"): number => {
    const value = attribute(element, name)?.value;
    if (value === undefined) return BACKDROPS[kind][name];
    const given = value.kind === "literal" ? value.value : value.kind === "string" && value.value.trim() !== "" ? Number(value.value) : undefined;
    if (typeof given === "number" && given >= 0 && given <= 4) return given;
    diagnostics.push(error("VML_BACKDROP", `A Backdrop's ${name} is a share of the font size, like ${name}={0.2}.`, element.range));
    return BACKDROPS[kind][name];
  };
  return { kind, color, corners: share("corners"), spacing: share("spacing") };
}

function parseAnimations(element: VmlElement, diagnostics: Diagnostic[]): AnimationIntent[] | undefined {
  const animations: AnimationIntent[] = [];
  for (const child of elements(element.children)) {
    if (child.name !== "Animate" && child.name !== "Animation") {
      continue;
    }

    const property = requiredString(child, "property", diagnostics);
    if (!property) {
      continue;
    }
    const keys = parseKeyframes(child, diagnostics);
    if (keys.length === 0) {
      diagnostics.push(error("VML_KEYFRAMES", `Animation "${property}" must declare at least one Keyframe.`, child.range));
      continue;
    }
    const domain = parseAnimationDomain(attribute(child, "domain"), diagnostics);
    const interpolation = stringAttr(child, "interpolation");
    for (const key of keys) {
      if (key.easing !== undefined && !isSupportedAnimationEasing(key.easing)) {
        diagnostics.push(error("VML_ANIMATION_EASING", `Animation easing "${key.easing}" is not supported.`, child.range));
      }
    }
    try { validateAnimationValues({ keys }); }
    catch (cause) { diagnostics.push(error("VML_ANIMATION_VALUE_SHAPE", messageOf(cause), child.range)); }
    animations.push({
      property,
      domain,
      ...(interpolation !== undefined ? { interpolation } : {}),
      keys
    });
  }
  return animations.length > 0 ? animations : undefined;
}

function parseKeyframes(element: VmlElement, diagnostics: Diagnostic[]): Keyframe[] {
  const children = elements(element.children).filter((child) => child.name === "Keyframe");
  const keyframeElements = children.length > 0 ? children : [element].filter((candidate) => attribute(candidate, "at") && attribute(candidate, "value"));
  const keyframes: Keyframe[] = [];
  for (const child of keyframeElements) {
    const at = parseKeyframeAt(child, diagnostics);
    const value = keyframeValue(child, diagnostics);
    if (at === undefined || value === undefined) {
      continue;
    }
    const easing = stringAttr(child, "easing");
    const range = attr(child, "easingRange");
    let easingRange: [number, number] | undefined;
    if (range) {
      if (range.kind === "literal" && Array.isArray(range.value) && range.value.length === 2 && typeof range.value[0] === "number" && typeof range.value[1] === "number" && range.value[0] >= 0 && range.value[1] <= 1 && range.value[1] > range.value[0]) {
        easingRange = [range.value[0], range.value[1]];
      } else diagnostics.push(error("VML_ANIMATION_CURVE", "easingRange must be an increasing [start,end] interval within 0..1.", child.range));
    }
    const rawControls = attr(child, "controls");
    let controls: Keyframe["controls"];
    if (rawControls) {
      const control = rawControls.kind === "literal" ? rawControls.value : undefined;
      if (control && typeof control === "object" && !Array.isArray(control) && Array.isArray(control.time) && control.time.length === 2 && control.time.every((point) => typeof point === "number" && Number.isFinite(point) && point >= 0 && point <= 1) && Array.isArray(control.values) && control.values.length === 2) {
        const [a, b] = control.time;
        const [left, right] = control.values;
        if (typeof a === "number" && typeof b === "number" && left !== undefined && right !== undefined) controls = { time: [a, b], values: [left, right] };
      }
      if (!controls) diagnostics.push(error("VML_ANIMATION_CONTROLS", "controls requires two normalized time values and two control values.", child.range));
    }
    keyframes.push({ at, value, ...(easing !== undefined ? { easing } : {}), ...(easingRange ? { easingRange } : {}), ...(controls ? { controls } : {}) });
  }
  return keyframes;
}

function parseKeyframeAt(element: VmlElement, diagnostics: Diagnostic[]): Keyframe["at"] | undefined {
  const value = attribute(element, "at");
  if (!value) {
    diagnostics.push(error("VML_KEYFRAME_AT", "Keyframe requires an at attribute.", element.range));
    return undefined;
  }
  if (value.value.kind === "string") {
    if (value.value.value === "start" || value.value.value === "end") {
      return value.value.value;
    }
    try {
      return parseDuration(value.value.value);
    } catch {
      if (/^\d+(?:\.\d+)?f$/.test(value.value.value)) return value.value.value;
      diagnostics.push(error("VML_KEYFRAME_AT", `Invalid keyframe time "${value.value.value}".`, value.range));
      return undefined;
    }
  }
  if (value.value.kind === "literal" && typeof value.value.value === "number") {
    return parseDuration(`${value.value.value}s`);
  }
  diagnostics.push(error("VML_KEYFRAME_AT", "Keyframe at must be start, end, a duration string, or seconds.", value.range));
  return undefined;
}

function keyframeValue(element: VmlElement, diagnostics: Diagnostic[]): JsonValue | undefined {
  const value = attribute(element, "value");
  if (!value) {
    diagnostics.push(error("VML_KEYFRAME_VALUE", "Keyframe requires a value attribute.", element.range));
    return undefined;
  }
  if (value.value.kind === "string" || value.value.kind === "literal") {
    return value.value.value;
  }
  diagnostics.push(error("VML_KEYFRAME_VALUE", "Keyframe value must be a string or JSON literal.", value.range));
  return undefined;
}

function parseAnimationDomain(domain: VmlAttribute | undefined, diagnostics: Diagnostic[]): AnimationIntent["domain"] {
  if (!domain) {
    return "local";
  }
  if (domain.value.kind !== "string") {
    diagnostics.push(warning("VML_ANIMATION_DOMAIN", "Animation domain must be local, sequence, or source; evaluating as local.", domain.range));
    return "local";
  }
  switch (domain.value.value) {
    case "local":
      return "local";
    case "sequence":
    case "source":
      return domain.value.value;
    default:
      diagnostics.push(error("VML_ANIMATION_DOMAIN", `Unknown animation domain "${domain.value.value}".`, domain.range));
      return "local";
  }
}

function parseShapeIntent(element: VmlElement, diagnostics: Diagnostic[]): ShapeIntent {
  const kind = stringAttr(element, "kind") ?? "rectangle";
  const shape: ShapeIntent = { kind };
  assignStringOrNumber(shape, "width", element, "width");
  assignStringOrNumber(shape, "height", element, "height");
  assignString(shape, "fill", element, "fill");
  assignString(shape, "strokeColor", element, "strokeColor");
  assignStringOrNumber(shape, "strokeWidth", element, "strokeWidth");
  assignStringOrNumber(shape, "cornerRadius", element, "cornerRadius");
  assignNumber(shape, "sides", element, "sides");
  assignStringOrNumber(shape, "innerRadius", element, "innerRadius");
  const style = parseStyleIntent(childElement(element, "Style"));
  if (style?.fill !== undefined) {
    shape.fill = style.fill;
  }
  if (style?.strokeColor !== undefined) {
    shape.strokeColor = style.strokeColor;
  }
  if (style?.strokeWidth !== undefined) {
    shape.strokeWidth = style.strokeWidth;
  }
  if (style?.borderRadius !== undefined) {
    shape.cornerRadius = style.borderRadius;
  }
  if (kind.length === 0) {
    diagnostics.push(error("VML_SHAPE_KIND", "Shape kind cannot be empty.", element.range));
  }
  return shape;
}

function assignString<T extends object, K extends keyof T & string>(target: T, key: K, element: VmlElement, attributeName: string): void {
  const value = attribute(element, attributeName)?.value;
  if (value?.kind === "string") {
    setField(target, key, value.value);
  }
}

function assignBoolean<T extends object, K extends keyof T & string>(target: T, key: K, element: VmlElement, attributeName: string): void {
  const value = attribute(element, attributeName)?.value;
  if (value?.kind === "literal" && typeof value.value === "boolean") {
    setField(target, key, value.value);
  }
  if (value?.kind === "string" && (value.value === "true" || value.value === "false")) {
    setField(target, key, value.value === "true");
  }
}

function assignBooleanOrString<T extends object, K extends keyof T & string>(target: T, key: K, element: VmlElement, attributeName: string): void {
  const value = attribute(element, attributeName)?.value;
  if (value?.kind === "literal" && typeof value.value === "boolean") {
    setField(target, key, value.value);
  }
  if (value?.kind === "string") {
    setField(target, key, value.value);
  }
}

function assignNumber<T extends object, K extends keyof T & string>(target: T, key: K, element: VmlElement, attributeName: string): void {
  const value = attribute(element, attributeName)?.value;
  if (value?.kind === "literal" && typeof value.value === "number" && Number.isFinite(value.value)) {
    setField(target, key, value.value);
  }
}

function assignStringOrNumber<T extends object, K extends keyof T & string>(target: T, key: K, element: VmlElement, attributeName: string): void {
  const value = attribute(element, attributeName)?.value;
  if (value?.kind === "string") {
    setField(target, key, value.value);
  }
  if (value?.kind === "literal" && typeof value.value === "number" && Number.isFinite(value.value)) {
    setField(target, key, value.value);
  }
}

function assignJson<T extends object, K extends keyof T & string>(
  target: T,
  key: K,
  element: VmlElement,
  attributeName: string,
  diagnostics: Diagnostic[]
): void {
  const value = attribute(element, attributeName);
  if (!value) {
    return;
  }
  if (value.value.kind === "string" || value.value.kind === "literal") {
    setField(target, key, value.value.value);
    return;
  }
  diagnostics.push(error("VML_PROPERTY_VALUE", `${attributeName} must be a string or JSON literal.`, value.range));
}

function assignJsonIfPresent<T extends object, K extends keyof T & string>(target: T, key: K, element: VmlElement, attributeName: string): void {
  const value = attribute(element, attributeName)?.value;
  if (value?.kind === "string" || value?.kind === "literal") {
    setField(target, key, value.value);
  }
}

function setField<T extends object, K extends keyof T & string>(target: T, key: K, value: unknown): void {
  target[key] = value as T[K];
}

function booleanAttr(element: VmlElement, name: string, diagnostics: Diagnostic[]): boolean | undefined {
  const value = attribute(element, name);
  if (!value) {
    return undefined;
  }
  if (value.value.kind === "literal" && typeof value.value.value === "boolean") {
    return value.value.value;
  }
  if (value.value.kind === "string" && (value.value.value === "true" || value.value.value === "false")) {
    return value.value.value === "true";
  }
  diagnostics.push(error("VML_BOOLEAN", `${name} must be true or false.`, value.range));
  return undefined;
}

function integerAttr(element: VmlElement, name: string, diagnostics: Diagnostic[]): number | undefined {
  const value = attribute(element, name);
  if (!value) return undefined;
  const number = value.value.kind === "literal" ? value.value.value : value.value.kind === "string" && value.value.value.trim() !== "" ? Number(value.value.value) : undefined;
  if (typeof number === "number" && Number.isSafeInteger(number)) return number;
  diagnostics.push(error("VML_INTEGER", `${name} must be a whole number, like ${name}={-1}.`, value.range));
  return undefined;
}


function childElement(element: VmlElement, name: string): VmlElement | undefined {
  return elements(element.children).find((child) => child.name === name);
}

function childText(element: VmlElement, name: string): string | undefined {
  const child = childElement(element, name);
  const text = child ? compactText(directTextContent(child.children)) : "";
  return text.length > 0 ? text : undefined;
}

// A title's words run on over the lines of its source, unless its type keeps the breaks. Entities are read after that
// spacing is tidied: `renderVmlText` writes them.
function titleText(element: VmlElement, typography: TypographyIntent | undefined): string {
  const words = directTextContent(element.children);
  return decodeJsxEntities(typography?.wrap === "pre-line" ? compactLines(words) : compactText(words));
}

function directTextContent(nodes: VmlNode[]): string {
  return nodes.map((node) => (node.kind === "text" ? node.text : "")).join("");
}

function parseVisualIntent(element: VmlElement, diagnostics: Diagnostic[], grades = false): VisualIntent | undefined {
  const visual: VisualIntent = {};
  const region = attribute(element, "region");
  const fit = attribute(element, "fit");
  const opacity = attribute(element, "opacity");
  const blend = attribute(element, "blend");
  const lut = parseLutIntent(element, diagnostics, grades);

  if (region) {
    const parsed = parseRegion(region, diagnostics);
    if (parsed) {
      visual.region = parsed;
    }
  }

  if (fit) {
    if (fit.value.kind === "string" && (fit.value.value === "cover" || fit.value.value === "contain" || fit.value.value === "fill")) {
      visual.fit = fit.value.value;
    } else {
      diagnostics.push(error("VML_VISUAL_FIT", "fit must be cover, contain, or fill.", fit.range));
    }
  }

  if (opacity) {
    if (opacity.value.kind === "literal" && typeof opacity.value.value === "number" && Number.isFinite(opacity.value.value) && opacity.value.value >= 0 && opacity.value.value <= 1) {
      visual.opacity = opacity.value.value;
    } else {
      diagnostics.push(error("VML_VISUAL_OPACITY", "opacity must be a number from 0 to 1.", opacity.range));
    }
  }

  if (blend) {
    if (blend.value.kind === "string" && (blend.value.value === "normal" || blend.value.value === "screen")) {
      visual.blendMode = blend.value.value;
    } else {
      diagnostics.push(error("VML_VISUAL_BLEND", "blend must be normal or screen.", blend.range));
    }
  }

  if (lut) {
    visual.lut = lut;
  }

  return visual.region !== undefined || visual.fit !== undefined || visual.opacity !== undefined || visual.blendMode !== undefined || visual.lut !== undefined
    ? visual
    : undefined;
}

function parseLutIntent(element: VmlElement, diagnostics: Diagnostic[], grades: boolean): VisualIntent["lut"] | undefined {
  const lut = attribute(element, "lut");
  const intensity = attribute(element, "lutIntensity");
  if (!lut && !intensity) {
    return undefined;
  }

  if (!grades) {
    diagnostics.push(error("VML_VISUAL_LUT_TARGET", "lut and lutIntensity are only supported on clips, images, subcomps and adjustments.", (lut ?? intensity)!.range));
    return undefined;
  }

  if (!lut) {
    diagnostics.push(error("VML_VISUAL_LUT_INTENSITY", "lutIntensity requires lut.", intensity!.range));
    return undefined;
  }

  if (lut.value.kind !== "string" || !isProjectRelativeCubePath(lut.value.value)) {
    diagnostics.push(error("VML_VISUAL_LUT", "lut must be a nonempty project-relative .cube path.", lut.range));
    return undefined;
  }

  let lutIntensity = 1;
  if (intensity) {
    if (intensity.value.kind === "literal" && typeof intensity.value.value === "number" && Number.isFinite(intensity.value.value) && intensity.value.value >= 0 && intensity.value.value <= 1) {
      lutIntensity = intensity.value.value;
    } else {
      diagnostics.push(error("VML_VISUAL_LUT_INTENSITY", "lutIntensity must be a finite number from 0 to 1.", intensity.range));
      return undefined;
    }
  }

  return { file: lut.value.value, intensity: lutIntensity };
}

function isProjectRelativeCubePath(value: string): boolean {
  if (value.length === 0 || value !== value.trim() || value.includes("\\") || value.includes("\0")) {
    return false;
  }
  if (value.startsWith("/") || value.startsWith("~") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) {
    return false;
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment === "..")) {
    return false;
  }
  const file = segments.at(-1) ?? "";
  return file.length > ".cube".length && file.endsWith(".cube");
}

function parseRegion(attribute: VmlAttribute, diagnostics: Diagnostic[]): RegionPreset | RenderRect | undefined {
  const value = attribute.value;
  if (value.kind === "string") {
    if (REGION_PRESETS.has(value.value as RegionPreset)) {
      return value.value as RegionPreset;
    }
    diagnostics.push(error("VML_VISUAL_REGION", `Unknown region "${value.value}".`, attribute.range));
    return undefined;
  }

  if (value.kind === "literal") {
    const rect = parseRenderRect(value.value);
    if (rect) {
      return rect;
    }
    diagnostics.push(error("VML_VISUAL_RECT", "region rect must use normalized x, y, width, and height within 0..1.", attribute.range));
    return undefined;
  }

  diagnostics.push(error("VML_VISUAL_REGION", "region must be a preset string or normalized rect literal.", attribute.range));
  return undefined;
}

function attribute(element: VmlElement, name: string): VmlAttribute | undefined {
  return element.attrs.find((candidate) => candidate.name === name);
}

function parseRenderRect(value: JsonValue): RenderRect | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }

  const x = value.x;
  const y = value.y;
  const width = value.width;
  const height = value.height;
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(width) || !isFiniteNumber(height)) {
    return undefined;
  }
  if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1 || y + height > 1) {
    return undefined;
  }
  return { x, y, width, height };
}

function parseCropInsets(value: JsonValue): CropInsets | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }

  const keys = Object.keys(value);
  if (keys.length !== 4) {
    return undefined;
  }

  const { left, top, right, bottom } = value;
  if (!isUnitNumber(left) || !isUnitNumber(top) || !isUnitNumber(right) || !isUnitNumber(bottom)) {
    return undefined;
  }

  return { left, top, right, bottom };
}

function isJsonRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isUnitNumber(value: JsonValue | undefined): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

const PLAYBACK_PRESETS = new Set(["slow", "fast", "reverse"]);

function validateTimeRemap(speed: string | undefined, playback: string | undefined, source: SourceRange, diagnostics: Diagnostic[]): void {
  if (speed !== undefined && playback !== undefined) {
    diagnostics.push(error("VML_SPEED_CONFLICT", "A clip cannot set both speed and playback.", source));
  }

  if (speed !== undefined) {
    try {
      parsePlaybackRate(speed);
    } catch (cause) {
      diagnostics.push(error("VML_SPEED", messageOf(cause), source));
    }
  }

  if (playback !== undefined && !PLAYBACK_PRESETS.has(playback)) {
    diagnostics.push(error("VML_PLAYBACK", `Unknown playback "${playback}". Use slow, fast, or reverse.`, source));
  }
}

function validateOptionalDuration(value: string | undefined, source: SourceRange, diagnostics: Diagnostic[], signed = false, profile?: VideoProfile): void {
  if (!value) {
    return;
  }

  try {
    const duration = parseDuration(value, profile);
    if (!signed && duration.num < 0) throw new Error("Duration must not be negative.");
  } catch (cause) {
    diagnostics.push(error("VML_DURATION", messageOf(cause), source));
  }
}

function validateReferences(project: ResolvedProject, facts: HostFacts | undefined): void {
  for (const definition of project.multicams.values()) {
    if (project.assets.has(definition.id)) project.diagnostics.push(error("VML_MULTICAM_ID", "Multicam and asset identifiers must be distinct.", definition.element.range));
    for (const angle of definition.angles) if (!project.assets.has(angle.ref)) project.diagnostics.push(error("VML_UNKNOWN_ASSET", `Unknown angle asset "${angle.ref}".`, angle.element.range));
    try { projectMulticamClock(project, definition, facts); } catch (cause) { project.diagnostics.push(error("VML_MULTICAM_CLOCK", messageOf(cause), definition.element.range)); }
  }
  for (const asset of project.assets.values()) {
    if (asset.transcript && !project.transcripts.has(asset.transcript)) {
      project.diagnostics.push(error("VML_ASSET_TRANSCRIPT", `Asset "${asset.id}" transcript "${asset.transcript}" did not load.`, asset.element.range));
    }
    const sound = asset.sound && soundProblem(project.assets, asset, asset.sound);
    if (sound) project.diagnostics.push(sound);
  }

  // What each subcomp says, shared by every sequence that places it.
  const told = new Map<SequenceDefinition, string[]>();
  for (const sequence of project.sequences.values()) {
    validateAudioBuses(sequence, project.diagnostics);
    const known = new Set([...BUILT_IN_BUSES, ...sequence.buses.map((bus) => bus.id)]);
    const checkDucking = (element: VmlElement) => {
      const under = stringAttr(element, "under");
      if (under && !known.has(under)) project.diagnostics.push(error("VML_AUDIO_BUS", `Unknown ducking bus "${under}".`, element.range));
    };
    // `heard` is the asset whose stream the channels pick from; nothing is read where no sound plays.
    const checkRouting = (routing: AudioRouting, element: VmlElement, heard: string | undefined) => {
      if (routing.bus && !known.has(routing.bus)) project.diagnostics.push(error("VML_AUDIO_BUS", `Unknown audio bus "${routing.bus}".`, element.range));
      const streams = heard === undefined ? undefined : facts?.assets?.[heard]?.audioStreams;
      const channelCount = (streams?.find((candidate) => candidate.default) ?? streams?.[0])?.channels;
      if (channelCount !== undefined && routing.channels?.some((channel) => channel >= channelCount)) project.diagnostics.push(error("VML_AUDIO_CHANNEL", `Channel selection exceeds the source's ${channelCount} channels.`, element.range));
    };
    for (const item of [...sequence.storyline, ...sequence.connected]) {
      checkDucking(item.element);
      if (item.kind !== "clip" || !item.routing) continue;
      const asset = project.assets.get(item.ref);
      // A clip is heard from its asset, or from the recording its asset is synced with.
      checkRouting(item.routing, item.element, asset && !clipAudioOn(sequence, item, asset) ? undefined : (asset?.sound?.ref ?? item.ref));
    }
    for (const track of sequence.audio) {
      checkDucking(track.element);
      if (track.routing) checkRouting(track.routing, track.element, track.ref);
    }
    const hooks = exposedHooks(sequence, project);
    const hookIds = new Set<string>();

    for (const hook of hooks) {
      if (hookIds.has(hook.id)) {
        project.diagnostics.push(
          error("VML_DUPLICATE_HOOK", `Duplicate hook "${hook.id}" in sequence "${sequence.id}". Add explicit ids to repeated segment occurrences.`, hook.source)
        );
      }
      hookIds.add(hook.id);
    }

    // Storyline items can also expose an anchor via an explicit `id`; those ids share
    // the same namespace as transcript segment hooks so `on=` is never ambiguous.
    for (const item of sequence.storyline) {
      if ("id" in item && item.id) {
        // A clip whose id is the name of the segment it says is one anchor, not two.
        if (hookIds.has(item.id) && !hooks.some((hook) => hook.id === item.id && hook.source === item.element.range)) {
          project.diagnostics.push(
            error("VML_DUPLICATE_HOOK", `Duplicate hook "${item.id}" in sequence "${sequence.id}". Add explicit ids to repeated segment occurrences.`, item.element.range)
          );
        }
        hookIds.add(item.id);
      }
    }

    // Beats publish authored anchors into the same hook namespace; resolve their ids
    // before validating `after` so a beat can follow a storyline hook or an earlier beat.
    for (const beat of sequence.beats) {
      if (hookIds.has(beat.id)) {
        project.diagnostics.push(
          error("VML_DUPLICATE_HOOK", `Duplicate hook "${beat.id}" in sequence "${sequence.id}". Add explicit ids to repeated segment occurrences.`, beat.element.range)
        );
      }
      hookIds.add(beat.id);
    }

    const claim = (name: string, range: SourceRange, why = "") => {
      if (hookIds.has(name)) project.diagnostics.push(error("VML_DUPLICATE_HOOK", `Duplicate hook "${name}" in sequence "${sequence.id}"${why}.`, range));
      hookIds.add(name);
    };
    const moment = (id: string) => `: it names a moment of what "${id}" plays`;
    // The moments of the footage a storyline clip with an id plays are anchors as `id.moment`.
    for (const item of sequence.storyline) {
      if (item.kind === "clip" && item.id) for (const name of momentAnchors(item.id, item.ref, project.assets)) claim(name, item.element.range, moment(item.id));
    }
    // A story paragraph is a hook under its `block` id, wherever it plays on the storyline. A name a
    // storyline item or a beat already has stays that one's, so it is never a duplicate.
    for (const item of sequence.storyline) {
      const block = paragraphOf(item);
      if (block !== undefined) hookIds.add(block);
    }
    // Connected items and sound with an id are anchors once placed, and so are the moments of the
    // footage they play, under the names nothing else here has (`placedAnchors`).
    for (const names of placedAnchors(sequence, project).values()) names.forEach((name) => hookIds.add(name));
    // And what subcomps on the storyline lend: what they say and the beats they export.
    for (const name of lentNames(project, sequence, told)) hookIds.add(name);

    for (const beat of sequence.beats) {
      if (beat.after !== undefined && !hookIds.has(beat.after)) {
        project.diagnostics.push(error("VML_UNKNOWN_HOOK", `Unknown hook "${beat.after}" in sequence "${sequence.id}".`, beat.element.range));
      }
      if (beat.on !== undefined && !hookIds.has(beat.on)) {
        project.diagnostics.push(error("VML_UNKNOWN_HOOK", `Unknown hook "${beat.on}" in sequence "${sequence.id}".`, beat.element.range));
      }
    }

    for (const track of sequence.audio) {
      if (!project.assets.has(track.ref)) {
        project.diagnostics.push(error("VML_UNKNOWN_ASSET", `Unknown asset "${track.ref}".`, track.element.range));
      }
      if (track.on !== undefined && !hookIds.has(track.on)) {
        project.diagnostics.push(error("VML_UNKNOWN_HOOK", `Unknown hook "${track.on}" in sequence "${sequence.id}".`, track.element.range));
      }
      if (track.range !== undefined) {
        if (facts?.assets?.[track.ref]?.hasAudio === false) project.diagnostics.push(error("VML_AUDIO_STREAM", "Authored Audio requires a source with sound.", track.element.range));
        validateClipRange(track.ref, track.range, track.element.range, facts, project.diagnostics, { ...project.profile, ...(sequence.size ?? {}), ...(sequence.frameRate ? { frameRate: sequence.frameRate } : {}) });
      }
    }

    for (const item of [...sequence.storyline, ...sequence.connected]) {
      validateTimelineItemReferences(project, sequence, item, hookIds, facts);
    }
  }

  for (const asset of project.assets.values()) {
    for (const moment of asset.moments) {
      if (moment.range !== undefined) validateClipRange(asset.id, moment.range, moment.element.range, facts, project.diagnostics);
    }
  }
}

/** Whether a clip's sound is on: storyline clips and sound files play unless turned off. */
function clipAudioOn(sequence: SequenceDefinition, item: Extract<TimelineItem, { kind: "clip" }>, asset: AssetDefinition): boolean {
  return item.audio ?? (sequence.storyline.includes(item) || mediaKind(asset.file) === "audio");
}

function soundProblem(assets: Map<string, AssetDefinition>, asset: AssetDefinition, sound: SoundDefinition): Diagnostic | undefined {
  const problem = (code: string, message: string) => error(code, message, sound.element.range);
  if (sound.ref === asset.id) return problem("VML_SOUND_REF", `Asset "${asset.id}" cannot be its own Sound.`);
  const recording = assets.get(sound.ref);
  if (!recording) return problem("VML_UNKNOWN_ASSET", `Unknown sound asset "${sound.ref}".`);
  if (mediaKind(recording.file) !== "audio") return problem("VML_SOUND_REF", `Sound "${sound.ref}" of asset "${asset.id}" is not an audio file.`);
  if (recording.sound) return problem("VML_SOUND_REF", `Sound "${sound.ref}" of asset "${asset.id}" has a Sound of its own.`);
  return undefined;
}

function validateMulticamPlacement(project: ResolvedProject, sequence: SequenceDefinition, item: Extract<TimelineItem, { kind: "clip" }>, definition: MulticamDefinition, facts?: HostFacts): void {
  if (!item.range) { project.diagnostics.push(error("VML_MULTICAM_RANGE", "Multicam placements require an explicit shared-clock range.", item.element.range)); return; }
  if (item.playback === "reverse") project.diagnostics.push(error("VML_MULTICAM_PLAYBACK", "A multicam placement cannot play in reverse.", item.element.range));
  let clock: MulticamClock;
  try { clock = projectMulticamClock(project, definition, facts); } catch (cause) { project.diagnostics.push(error("VML_MULTICAM_CLOCK", messageOf(cause), item.element.range)); return; }
  const angle = clock.angles.find((candidate) => candidate.id === (item.angle ?? definition.angles.find((candidate) => mediaKind(project.assets.get(candidate.ref)?.file ?? "") !== "audio")?.id));
  if (!angle) { project.diagnostics.push(error("VML_MULTICAM_ANGLE", `Unknown picture angle "${item.angle ?? ""}".`, item.element.range)); return; }
  if (mediaKind(project.assets.get(angle.assetId)?.file ?? "") === "audio" || facts?.assets?.[angle.assetId]?.videoStreams?.length === 0) project.diagnostics.push(error("VML_MULTICAM_ANGLE", `Picture angle "${angle.id}" has no video stream.`, item.element.range));
  const audio = item.audio === false || item.audioAngle === "off" ? undefined : clock.angles.find((candidate) => candidate.id === (item.audioAngle ?? clock.audioAngle));
  if (item.audioAngle && item.audioAngle !== "off" && !audio) project.diagnostics.push(error("VML_MULTICAM_ANGLE", `Unknown audio angle "${item.audioAngle}".`, item.element.range));
  if (audio && facts?.assets?.[audio.assetId]?.hasAudio === false) project.diagnostics.push(error("VML_MULTICAM_ANGLE", `Audio angle "${audio.id}" has no sound.`, item.element.range));
  const profile = { ...project.profile, ...(sequence.size ?? {}), ...(sequence.frameRate ? { frameRate: sequence.frameRate } : {}) };
  const range = parseRange(item.range, profile);
  for (const selected of [angle, audio]) {
    if (!selected) continue;
    const start = sub(range.start, selected.offset), end = sub(range.end, selected.offset), duration = facts?.assets?.[selected.assetId]?.duration;
    if (start.num < 0 || (duration && end.num * parseDuration(duration).den > parseDuration(duration).num * end.den)) project.diagnostics.push(error("VML_MULTICAM_RANGE", `Shared range is outside angle "${selected.id}" coverage.`, item.element.range));
  }
}

function validateAudioBuses(sequence: SequenceDefinition, diagnostics: Diagnostic[]): void {
  const known = new Set([...BUILT_IN_BUSES, ...sequence.buses.map((bus) => bus.id)]);
  const declared = new Set<string>();
  for (const bus of sequence.buses) {
    if (bus.id === "master" && (bus.route || bus.under)) diagnostics.push(error("VML_AUDIO_BUS", "Master is the output bus and cannot route or duck under another bus.", bus.element.range));
    if (declared.has(bus.id)) diagnostics.push(error("VML_AUDIO_BUS", `Duplicate audio bus "${bus.id}".`, bus.element.range));
    declared.add(bus.id);
    if ((bus.route && !known.has(bus.route)) || (bus.under && !known.has(bus.under))) diagnostics.push(error("VML_AUDIO_BUS", `Bus "${bus.id}" refers to an unknown route or ducking bus.`, bus.element.range));
    const visited = new Set([bus.id]);
    let route = bus.route;
    while (route) {
      if (visited.has(route)) { diagnostics.push(error("VML_AUDIO_BUS_CYCLE", "Audio bus routes must be acyclic.", bus.element.range)); break; }
      visited.add(route);
      route = sequence.buses.find((candidate) => candidate.id === route)?.route;
    }
    if (bus.duck?.follow === "speech" && bus.under && hearsBus(sequence.buses, bus.under, bus.id)) {
      diagnostics.push(error("VML_AUDIO_BUS_CYCLE", `Bus "${bus.id}" follows what is heard on "${bus.under}", which "${bus.id}" is part of or changes.`, bus.element.range));
    }
  }
}

/** Whether what is heard on bus `id` depends on bus `other`: by being it, by its sound routing in, or by ducking to what is heard on it. */
function hearsBus(buses: readonly BusDefinition[], id: string, other: string, seen = new Set<string>()): boolean {
  if (id === other) return true;
  if (seen.has(id)) return false;
  seen.add(id);
  const heard = buses.filter((bus) => bus.id !== "master" && (bus.route ?? "master") === id).map((bus) => bus.id);
  const own = buses.find((bus) => bus.id === id);
  if (own?.duck?.follow === "speech" && own.under) heard.push(own.under);
  // Every sequence's own buses are part of its master, declared or not.
  if (id === "master") heard.push(...[...BUILT_IN_BUSES].filter((built) => built !== "master" && !buses.some((bus) => bus.id === built)));
  return heard.some((next) => hearsBus(buses, next, other, seen));
}

function validateTimelineItemReferences(
  project: ResolvedProject,
  sequence: SequenceDefinition,
  item: TimelineItem,
  hookIds: Set<string>,
  facts: HostFacts | undefined
): void {
  if (item.kind === "transition") {
    return;
  }

  if (item.kind === "clip") {
    if (item.audio === true && facts?.assets?.[item.ref]?.hasAudio === false && !project.assets.get(item.ref)?.sound) project.diagnostics.push(error("VML_AUDIO_STREAM", "audio=on cannot enable sound on a silent source.", item.element.range));
    const multicam = project.multicams.get(item.ref);
    if (multicam) {
      validateMulticamPlacement(project, sequence, item, multicam, facts);
    } else {
    const asset = project.assets.get(item.ref);
    if (!asset) {
      project.diagnostics.push(error("VML_UNKNOWN_ASSET", `Unknown asset "${item.ref}".`, item.element.range));
      return;
    }

    if (item.range && item.moment) {
      project.diagnostics.push(error("VML_CLIP_RANGE_OR_MOMENT", `Clip "${item.ref}" cannot use both range and moment.`, item.element.range));
    }

    if (asset.sound && item.playback === "reverse" && clipAudioOn(sequence, item, asset)) {
      project.diagnostics.push(error("VML_SOUND_PLAYBACK", `Clip "${item.ref}" cannot play its separate recording in reverse; set audio="off".`, item.element.range));
    }

    if (item.segment && item.moment) {
      project.diagnostics.push(error("VML_CLIP_SEGMENT_OR_MOMENT", `Clip "${item.ref}" cannot use both segment and moment.`, item.element.range));
    }

    if (item.segment && item.range) {
      project.diagnostics.push(warning("VML_SEGMENT_RANGE_OVERRIDE", `Clip "${item.ref}" uses both segment and range; range wins.`, item.element.range));
    }

    if (item.segment && item.captionText) {
      project.diagnostics.push(error("VML_CLIP_WORDS_OR_SEGMENT", `Clip "${item.ref}" cannot use both segment and words; correct the wording on the Segment.`, item.element.range));
    }

    if (item.moment && !asset.moments.some((moment) => moment.id === item.moment)) {
      project.diagnostics.push(error("VML_UNKNOWN_MOMENT", `Unknown moment "${item.moment}" for asset "${item.ref}".`, item.element.range));
    }
    if (item.moment && asset.moments.some((moment) => moment.id === item.moment && moment.range === undefined)) {
      project.diagnostics.push(error("VML_MOMENT_INSTANT", `Moment "${item.moment}" is an instant; a clip plays a moment that lasts.`, item.element.range));
    }

    if (item.segment) {
      if (!asset.transcript) {
        project.diagnostics.push(error("VML_SEGMENT_WITHOUT_TRANSCRIPT", `Clip "${item.ref}" cannot use segment without an asset transcript.`, item.element.range));
      } else {
        const transcript = project.transcripts.get(asset.transcript);
        if (transcript && !transcript.segments.some((segment) => segment.id === item.segment)) {
          project.diagnostics.push(error("VML_UNKNOWN_SEGMENT", `Unknown segment "${item.segment}" for asset "${item.ref}".`, item.element.range));
        }
      }
    }

    validateClipRange(item.ref, item.range, item.element.range, facts, project.diagnostics, { ...project.profile, ...(sequence.size ?? {}), ...(sequence.frameRate ? { frameRate: sequence.frameRate } : {}) });
    }
  }

  if (item.kind === "image") {
    if (!project.assets.has(item.ref)) {
      project.diagnostics.push(error("VML_UNKNOWN_ASSET", `Unknown asset "${item.ref}".`, item.element.range));
      return;
    }
    validateClipRange(item.ref, item.range, item.element.range, facts, project.diagnostics, { ...project.profile, ...(sequence.size ?? {}), ...(sequence.frameRate ? { frameRate: sequence.frameRate } : {}) });
  }

  if (item.kind === "transcript") {
    const transcript = project.transcripts.get(item.refPath);
    if (!transcript) {
      project.diagnostics.push(error("VML_UNKNOWN_TRANSCRIPT", `Unknown transcript import "${item.refPath}".`, item.element.range));
      return;
    }

    const assetMatches = [...project.assets.values()].filter((asset) => asset.transcript === item.refPath);
    if (assetMatches.length > 1) {
      project.diagnostics.push(
        error("VML_TRANSCRIPT_AMBIGUOUS", `Transcript "${item.refPath}" is bound to more than one asset; author explicit <Clip segment="..."> cuts.`, item.element.range)
      );
    }
  }

  if (item.kind === "sequence" && !project.sequenceByPath.has(item.refPath)) {
    project.diagnostics.push(error("VML_UNKNOWN_SEQUENCE", `Imported component "${item.refName}" does not resolve to a sequence.`, item.element.range));
  }

  if ("on" in item && item.on && !hookIds.has(item.on)) {
    project.diagnostics.push(error("VML_UNKNOWN_HOOK", `Unknown hook "${item.on}" in sequence "${sequence.id}".`, item.element.range));
  }
}

/** The story paragraph a storyline item plays, if any. */
export function paragraphOf(item: TimelineItem): string | undefined {
  switch (item.kind) {
    case "clip":
    case "draft":
    case "heading":
    case "component":
      return item.block;
    default:
      return undefined;
  }
}

/** Whether a storyline clip other than `item` is named after a segment: that one is the segment's occurrence by name. */
export function namedAfter(sequence: SequenceDefinition, segment: string, item: TimelineItem): boolean {
  return sequence.storyline.some((other) => other !== item && other.kind === "clip" && other.id === segment);
}

/** Whether a sequence's storyline plays a segment through an occurrence without an id: a clip, or a placed transcript. */
export function saysPlainly(sequence: SequenceDefinition, segment: string, transcripts?: ReadonlyMap<string, TranscriptDefinition>): boolean {
  return sequence.storyline.some(
    (item) =>
      (item.kind === "clip" && item.segment === segment && !item.id) ||
      (item.kind === "transcript" && transcripts !== undefined && (transcripts.get(item.refPath)?.segments.some((candidate) => candidate.id === segment) ?? false))
  );
}

/**
 * The names a sequence can reach through the subcomps on its storyline: what each says (its
 * segments, its paragraphs, and what its own subcomps say), the beats it exports, and all of
 * those as `id.name` under a placement with an id. `told` keeps what each subcomp says.
 */
function lentNames(project: ResolvedProject, sequence: SequenceDefinition, told: Map<SequenceDefinition, string[]>): string[] {
  return sequence.storyline.flatMap((item) => {
    if (item.kind !== "sequence") return [];
    const child = project.sequenceByPath.get(item.refPath);
    if (!child) return [];
    const names = lentBy(project, child, told);
    return item.id ? [...names, ...names.map((name) => `${item.id}.${name}`)] : names;
  });
}

/** The names a subcomp lends a parent that places it on its storyline: what it says, and the beats it exports. `told` keeps what each subcomp says. */
export function lentBy(project: ResolvedProject, child: SequenceDefinition, told: Map<SequenceDefinition, string[]> = new Map()): string[] {
  const said = (sequence: SequenceDefinition): string[] => {
    const known = told.get(sequence);
    if (known) return known;
    // A subcomp that (through an import cycle, already reported) places itself says nothing more.
    told.set(sequence, []);
    const names = [
      ...exposedHooks(sequence, project).map((hook) => hook.id),
      ...sequence.storyline.flatMap((item) => {
        const block = paragraphOf(item);
        return block !== undefined ? [block] : [];
      }),
      ...sequence.storyline.flatMap((item) => {
        const placed = item.kind === "sequence" ? project.sequenceByPath.get(item.refPath) : undefined;
        return placed ? said(placed) : [];
      })
    ];
    told.set(sequence, names);
    return names;
  };
  return [...said(child), ...child.beats.flatMap((beat) => (beat.export ? [beat.id] : []))];
}

export function exposedHooks(sequence: SequenceDefinition, project: Pick<ResolvedProject, "assets" | "transcripts">): Array<{ id: string; segment: SegmentDefinition; source: SourceRange }> {
  const hooks: Array<{ id: string; segment: SegmentDefinition; source: SourceRange }> = [];

  // A clip with an id is an anchor under that id, and says its segment under the segment's name too
  // unless an occurrence without an id says it (an id is how a repeated occurrence is told apart).
  // Nor where the name is already another storyline item's id, a beat's or a paragraph's: before
  // segments named a clip with an id, that name was theirs, and it stays theirs.
  const authored = new Set([
    ...sequence.storyline.flatMap((item) => ("id" in item && item.id ? [item.id] : [])),
    ...sequence.beats.map((beat) => beat.id),
    ...sequence.storyline.flatMap((item) => paragraphOf(item) ?? [])
  ]);
  for (const item of sequence.storyline) {
    if (item.kind !== "clip" || !item.segment || !item.id || saysPlainly(sequence, item.segment, project.transcripts) || namedAfter(sequence, item.segment, item) || hooks.some((hook) => hook.id === item.segment)) continue;
    if (item.segment !== item.id && authored.has(item.segment)) continue;
    const asset = project.assets.get(item.ref);
    const transcript = asset?.transcript ? project.transcripts.get(asset.transcript) : undefined;
    const segment = transcript?.segments.find((candidate) => candidate.id === item.segment);
    if (segment?.hook) hooks.push({ id: segment.id, segment, source: item.element.range });
  }

  for (const item of sequence.storyline) {
    if (item.kind === "clip" && item.segment && !item.id) {
      const asset = project.assets.get(item.ref);
      const transcript = asset?.transcript ? project.transcripts.get(asset.transcript) : undefined;
      const segment = transcript?.segments.find((candidate) => candidate.id === item.segment);
      if (segment?.hook) {
        hooks.push({ id: segment.id, segment, source: item.element.range });
      }
      continue;
    }

    if (item.kind !== "transcript") {
      continue;
    }

    const transcript = project.transcripts.get(item.refPath);
    if (!transcript) {
      continue;
    }

    for (const segment of transcript.segments) {
      if (segment.hook) {
        hooks.push({ id: segment.id, segment, source: item.element.range });
      }
    }
  }

  return hooks;
}

function validateClipRange(assetId: string, range: string | undefined, source: SourceRange, facts: HostFacts | undefined, diagnostics: Diagnostic[], profile?: VideoProfile): void {
  if (!range) {
    return;
  }

  let parsed;
  try {
    parsed = parseRange(range, profile);
  } catch (cause) {
    diagnostics.push(error("VML_RANGE", messageOf(cause), source));
    return;
  }

  if (parsed.start.num < 0) {
    diagnostics.push(error("VML_RANGE_OUT_OF_BOUNDS", `Range "${range}" starts before source media.`, source));
  }

  const duration = facts?.assets?.[assetId]?.duration;
  if (!duration) {
    return;
  }

  const assetDuration = parseDuration(duration);
  if (parsed.end.num * assetDuration.den > assetDuration.num * parsed.end.den) {
    diagnostics.push(error("VML_RANGE_OUT_OF_BOUNDS", `Range "${range}" exceeds duration "${duration}" for asset "${assetId}".`, source));
  }
}

function importPath(document: SourceDocument | TranscriptDocument, graph: ProjectGraph, name: string, diagnostics: Diagnostic[], source: SourceRange): string | undefined {
  const binding = document.imports.find((candidate) => candidate.name === name);
  if (!binding) {
    diagnostics.push(error("VML_IMPORT_REF", `Unknown import "${name}".`, source));
    return undefined;
  }

  return graph.documents.has(binding.path) ? binding.path : binding.path;
}

function isImportedComponent(element: VmlElement, document: SourceDocument | TranscriptDocument): boolean {
  return /^[A-Z]/.test(element.name) && document.imports.some((binding) => binding.name === element.name);
}

// The words of a story item. Written prose holds quotes and line breaks, which a quoted
// attribute cannot, so it is kept as a braced string: text={"…"}.
function storyText(element: VmlElement, diagnostics: Diagnostic[]): string | undefined {
  const value = attr(element, "text");
  if (value && value.kind !== "identifier" && typeof value.value === "string") {
    return value.value;
  }
  diagnostics.push(error("VML_STORY_TEXT", `${element.name} requires its words as text={"…"}.`, element.range));
  return undefined;
}

function requiredString(element: VmlElement, name: string, diagnostics: Diagnostic[]): string | undefined {
  const value = attr(element, name);
  if (!value) {
    diagnostics.push(error("VML_REQUIRED_ATTR", `${element.name} requires "${name}".`, element.range));
    return undefined;
  }

  if (value.kind !== "string") {
    diagnostics.push(error("VML_STRING_ATTR", `${element.name}.${name} must be a string.`, element.range));
    return undefined;
  }

  return value.value;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
