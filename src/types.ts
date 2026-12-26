export interface SourcePosition {
  line: number;
  column: number;
  offset: number;
}

export interface SourceRange {
  file: string;
  start: SourcePosition;
  end: SourcePosition;
}

export interface Diagnostic {
  code: string;
  message: string;
  severity: "error" | "warning";
  range?: SourceRange;
  /** Source edits that resolve this diagnostic, applied only on request (`vml check --fix`). */
  fix?: SourcePatch[];
  /**
   * The words of the project the message quotes, such as what is said in a clip, each as it stands in the message between
   * quotation marks. They are the project's and not the compiler's, for a caller that keeps the two apart.
   */
  quotes?: string[];
}

export interface ImportBinding {
  name?: string;
  path: string;
  range: SourceRange;
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type AttributeValue =
  | { kind: "string"; value: string }
  | { kind: "identifier"; value: string }
  | { kind: "literal"; value: JsonValue };

export interface VmlAttribute {
  name: string;
  value: AttributeValue;
  range: SourceRange;
}

export interface VmlText {
  kind: "text";
  text: string;
  range: SourceRange;
}

export interface VmlElement {
  kind: "element";
  name: string;
  attrs: VmlAttribute[];
  children: VmlNode[];
  selfClosing: boolean;
  range: SourceRange;
}

export type VmlNode = VmlText | VmlElement;

export interface SourceDocument {
  kind: "source";
  path: string;
  text: string;
  imports: ImportBinding[];
  nodes: VmlNode[];
  diagnostics: Diagnostic[];
}

export interface TranscriptDocument {
  kind: "transcript";
  path: string;
  text: string;
  imports: ImportBinding[];
  nodes: VmlNode[];
  diagnostics: Diagnostic[];
}

export interface DrawingStroke {
  /** `#rrggbb`. */
  color: string;
  /** Left out when the line is solid. */
  opacity?: number;
  /** The drawn width, in the drawing's space. */
  width: number;
  /** The control points of a uniform cubic B-spline, as they are written: `x,y x,y …`. */
  points: string;
  /** For a line of the pencil, which has grain: how dark it is pressed, above 0 and up to 1. Left out for every other line. */
  pencil?: number;
  /** Where a pencil's line changes along its way: for each point, `width,dark`, in hundredths of the line's own `width` and `pencil`. */
  press?: string;
}

export interface DrawingFrame {
  /** How many seconds the frame shows for, in a drawing of several. The last one stays. */
  hold?: number;
  strokes: DrawingStroke[];
}

/** A drawing's ink, in a space of its own: the canvas's shape when it was made. */
export interface DrawingInk {
  width: number;
  height: number;
  frames: DrawingFrame[];
}

/** The ink of a drawing: the third kind of file a project holds, beside its edits and its transcripts. */
export interface DrawingDocument {
  kind: "drawing";
  path: string;
  text: string;
  imports: ImportBinding[];
  /** Always empty. The strokes are data, not markup that an edit can reach. */
  nodes: VmlNode[];
  /** What is wrong with the file, as warnings: the project still opens. */
  diagnostics: Diagnostic[];
  /** Absent when the file is missing or can't be read. */
  ink?: DrawingInk;
  /** The timeline names it, and it is not there. */
  missing?: boolean;
}

export type VmlDocument = SourceDocument | TranscriptDocument | DrawingDocument;

export interface FileHost {
  readFile(path: string): Promise<string>;
  resolve(from: string, specifier: string): string;
}

export interface SyncFileHost {
  readFile(path: string): string;
  resolve(from: string, specifier: string): string;
}

export interface ProjectGraph {
  entry: string;
  documents: Map<string, VmlDocument>;
  diagnostics: Diagnostic[];
}

export interface Rational {
  num: number;
  den: number;
}

export interface TimeRange {
  start: Rational;
  end: Rational;
}

export interface TimeMapSegment {
  start: Rational;
  end: Rational;
  sourceStart: Rational;
  sourceEnd: Rational;
}

export interface TimeMap {
  segments: TimeMapSegment[];
  /** Composition: segment output is local time in this inner mapping. */
  parent?: TimeMap;
}

export interface AnimationContext {
  local: Rational;
  sequence: Rational;
  source?: Rational;
  sequenceDuration?: Rational;
  sourceDuration?: Rational;
}

export interface VideoProfile {
  frameRate: Rational;
  width: number;
  height: number;
}

export interface TranscriptWord {
  id?: string;
  text: string;
  start: Rational;
  end: Rational;
}

export interface Observation {
  range: string;
  text: string;
  tags?: string[];
}

export interface MediaStreamFacts {
  index: number;
  default?: boolean | undefined;
  id?: string | undefined;
  timeBase?: Rational | undefined;
  startPts?: number | undefined;
  startTime?: Rational | undefined;
  timecode?: string | undefined;
}

export interface VideoStreamFacts extends MediaStreamFacts {
  codec?: string | undefined;
  pixelFormat?: string | undefined;
  frameRate?: Rational | undefined;
  averageFrameRate?: Rational | undefined;
  width?: number | undefined;
  height?: number | undefined;
  rotation?: number | undefined;
  pixelAspect?: Rational | undefined;
  color?: { range?: string | undefined; space?: string | undefined; transfer?: string | undefined; primaries?: string | undefined; chromaLocation?: string | undefined } | undefined;
}

export interface AudioStreamFacts extends MediaStreamFacts {
  sampleRate?: number | undefined;
  channels?: number | undefined;
  channelLayout?: string | undefined;
}

/** A file holding `[start, end)` of its asset's source: the file's time 0 is the source's `start`. */
export interface FileStretch {
  file: string;
  start: Rational;
  end: Rational;
}

export interface AssetFacts {
  hasAudio?: boolean;
  hasVideo?: boolean;
  /** Container start clock; source seeks remain relative to the media's beginning. */
  mediaStart?: Rational;
  /**
   * The files that hold stretches of the source, when a host plays those instead of the whole
   * source (a render cut out what the timeline plays, a player fetched excerpts). Ranges stay in
   * source time; each layer reads the stretch that holds what it plays.
   */
  stretches?: FileStretch[];
  timecode?: string;
  videoStreams?: VideoStreamFacts[];
  audioStreams?: AudioStreamFacts[];
  duration?: string;
  width?: number;
  height?: number;
  observations?: Observation[];
  proxy?: {
    path: string;
    profile?: string;
  };
  /** The camera's log its picture is encoded in, as the file itself says. Footage takes it when first placed; an edit's own `log` decides. */
  log?: LogEncoding;
  /** The camera's model, as the file itself says. */
  camera?: string;
  /** Detected sub-threshold audio intervals, in source time. */
  silences?: TimeRange[];
  /** A music track's measured beats, each the second into the source it falls on. */
  musicBeats?: number[];
  /**
   * Of footage that plays a separate recording: the transcript it was given the recording's words
   * in, and the one it showed before, both from the project's root.
   */
  soundTranscript?: { file: string; camera?: string };
  /** The project declared this recording for a `<Sound>`: it leaves with the last one that names it. */
  declaredForSound?: boolean;
}

export interface AssetMoment {
  id: string;
  range: TimeRange;
  text?: string;
}

export interface TranscriptFacts {
  words: TranscriptWord[];
}

export interface HostFacts {
  version?: "vml/facts@1" | "vml/facts@2";
  assets?: Record<string, AssetFacts>;
  transcripts?: Record<string, TranscriptFacts>;
}

export interface SourceOrigin {
  uid?: string;
  id?: string;
  file: string;
  sourceRange: SourceRange;
  kind:
    | "asset"
    | "moment"
    | "sequence"
    | "transcript"
    | "segment"
    | "segment-group"
    | "line"
    | "clip"
    | "image"
    | "audio"
    | "gap"
    | "pause"
    | "title"
    | "text"
    | "captions"
    | "caption"
    | "shape"
    | "group"
    | "component"
    | "beat"
    | "marker"
    | "draft"
    | "adjustment"
    | "heading"
    | "track"
    | "style"
    | "translation";
}

export interface AssetSummary {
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
  /** Project-relative image paths referenced by generation. */
  images?: string[];
  moments?: AssetMoment[];
  /** The separate recording its clips play in place of its own sound (`<Sound>`). */
  sound?: { ref: string; offset: Rational };
  /** How far the noise of its sound is taken away wherever it plays, 0..1; with `cleanupEcho`, its echo too. */
  cleanup?: number;
  cleanupEcho?: boolean;
  log?: LogEncoding;
  /** What its sound goes through after cleanup, wherever it plays (`<EQ>`, `<DeEsser>`, `<Compressor>`). */
  processors?: VoiceProcessors;
  facts?: AssetFacts;
  range: SourceRange;
}

export interface TimelineHook {
  id: string;
  sequenceId: string;
  segmentId: string;
  range: TimeRange;
  text: string;
  source: SourceRange;
  /**
   * Set on the hook every story paragraph has, named by the paragraph's `block` id: it spans
   * the paragraph wherever it plays — its slot while it is a draft, its clips once recorded —
   * so what hangs on a paragraph stays on it through recording, trims and moves.
   */
  block?: true;
  /** Set on a hook for what the sequence says (a segment it plays): a parent that places the sequence on its storyline can name it. */
  said?: true;
  /** Set on a beat the sequence exports: a parent that places the sequence on its storyline can name it. */
  exported?: true;
  /** Set on a name a subcomp on the storyline lends: where the sequence has the name itself, its own hook is the one it means. */
  lent?: true;
}

export interface ConnectedSummary {
  id: string;
  kind: "clip" | "image" | "title" | "text" | "shape" | "sequence" | "component" | "adjustment";
  on: string;
  ref?: string;
  /** Registered Remotion component name, for kind === "component". */
  name?: string;
  text?: string;
  range?: TimeRange;
  source: SourceRange;
}

export interface EditingContext {
  version: "vml/context@2";
  sourceHash: string;
  diagnostics: Diagnostic[];
  assets: AssetSummary[];
  hooks: TimelineHook[];
  connected: ConnectedSummary[];
  usage: UsageMap;
  warnings: Diagnostic[];
  /** Transcripts wired into a storyline via <Transcript>, even with zero kept segments. */
  transcripts: TranscriptWiring[];
}

export interface TranscriptWiring {
  /** Absolute path of the wired .vmlt. */
  refPath: string;
  /** Asset id the transcript is cut from, if this wiring is asset-bound. */
  assetId?: string;
  sequenceIds: string[];
}

export interface PeekResult {
  assetId: string;
  range: TimeRange;
  observations: Observation[];
}

export interface ExplainResult {
  id: string;
  hook?: TimelineHook;
  connected: ConnectedSummary[];
  diagnostics: Diagnostic[];
}

export interface UsageMap {
  assets: Record<string, string[]>;
  hooks: Record<string, string[]>;
}

/** Named, qualitative motion an author directs; the renderer owns the actual keyframes. */
export type MotionStyle =
  | "fade"
  | "slide-up"
  | "slide-down"
  | "pop"
  | "push-in"
  | "push-out"
  | "punch";

export interface Effect {
  kind:
    | "framing"
    | "background-removal"
    | "edit"
    | "padding"
    | "jcut"
    | "lcut"
    | "enter"
    | "exit"
    | "emphasis"
    | "motion"
    | "speed"
    | "reverse"
    | "visual"
    | "audio"
    | "voice-cleanup"
    | "voice-cleanup-echo"
    | "extension";
  /** Seconds for padding/jcut/lcut; the playback rate (e.g. 1/2) for speed. */
  value?: Rational;
  /** The directed motion, for enter/exit/emphasis/motion. */
  style?: MotionStyle;
  /** Prompt text for prompt-parameterized effects (kind "edit"). */
  prompt?: string;
  /** Backend namespace for kind === "extension" (e.g. "vf"). */
  namespace?: string;
  /** Backend-specific effect name for kind === "extension" (e.g. "slideUp"). */
  name?: string;
}

export interface Caption {
  text: string;
  /** Absolute within the owning sequence's timeline, not relative to the operation. */
  start: Rational;
  duration: Rational;
  sourceMap: SourceRange;
  /** Written by a correction and spread over the recording, rather than one recorded word said as it is. */
  corrected?: true;
}

/** Sequence-level caption presentation: transcript captions rendered by a project-local Remotion component. */
export interface CaptionsDeclaration {
  component: string;
  /** Most words on one caption page. */
  wordsPerChunk: number;
  /** Most characters on one page; absent means the default (`DEFAULT_CAPTION_MAX_CHARS`). */
  maxChars?: number;
  /** Silence that starts a new page; absent means the default, `false` never breaks on a pause. */
  pauseBreak?: Rational | false;
  /** `phrases` shares a sentence out over its pages so no word or two is left alone; absent fills each page to its cap. */
  breaks?: "phrases";
  /** Operations caption unless they set `captionsOn: false` (or, when false, unless they opt in). */
  defaultOn: boolean;
  /** How far every caption is moved down from where its component puts it, as a clip's `y`: negative is up. */
  offsetY?: number | string;
  props: Record<string, JsonValue>;
  uid?: string;
  sourceMap: SourceRange;
}

export interface MediaRegions {
  video?: TimeRange;
  audio?: TimeRange;
}

/** Authored audio intent lowered to a derived mix; the renderer owns the actual gain curve. */
export type AudioEnvelope = number | readonly { sample: number; value: number; hold?: boolean }[];

/** A stretch of talk, in samples of the sequence's own mix. */
export interface SpokenStretch { start: number; end: number }

export interface AudioMixBus {
  id: string;
  route?: string;
  gain?: AudioEnvelope;
  pan?: AudioEnvelope;
  mute?: boolean;
  /**
   * Steps back while `under` is heard. Without `follow` it goes by where the items on `under` are placed; with
   * `follow: "speech"` by what is actually heard on it (after its fader and mutes); with `follow: "words"` by the words
   * said in what plays through it, wherever they are known: `spoken` is where, worked out as the sequence is compiled.
   */
  duck?: { under: string; gain: number; attackSamples: number; releaseSamples: number; follow?: "speech" | "words"; spoken?: readonly SpokenStretch[] };
  /** A subcomp bus's namesake in the parent mix: a duck under that bus hears this one too. Sound still routes by `route`. */
  sidechain?: string;
  channels?: 1 | 2;
  limiter?: { ceiling: number; releaseSeconds: number };
  /** A nested composition's root-to-owning-sequence envelope clock. */
  clock?: { startTime: Rational; timeMap: TimeMap; sampleRate: number };
}

export interface AudioMixGraph {
  channels: 1 | 2;
  sampleRate: number;
  buses: AudioMixBus[];
  master: {
    gain?: AudioEnvelope;
    pan?: AudioEnvelope;
    mute?: boolean;
    limiter?: { ceiling: number; releaseSeconds: number };
    /** Integrated loudness the delivered cut is brought to, in LUFS. The volume change is measured, never written. */
    loudness?: number;
    /** The highest true peak the delivered cut may reach, in dBTP. Always set with `loudness`; alone, it only holds peaks. */
    ceiling?: number;
  };
}

/** A bend of an `<EQ>`: a bell around `frequency` (Hz), or a shelf below or above it, by `gain` dB. */
export interface EqBand {
  kind: "bell" | "lowShelf" | "highShelf";
  frequency: number;
  gain: number;
  q: number;
}

/**
 * What a recording's sound goes through wherever it plays, in this order, after its cleanup and
 * even-out and before the clip's own volume, fades and pan. Only what is written is here.
 */
export interface VoiceProcessors {
  /** `lowCut` is a high-pass in Hz. */
  eq?: { lowCut?: number; bands: EqBand[] };
  /** Takes up to `max` dB off the sharp sounds around `frequency` (Hz). */
  deEsser?: { frequency: number; max: number };
  /** Levels in dB, times in seconds. */
  compressor?: { threshold: number; ratio: number; attack: number; release: number; makeup: number };
}

export interface AudioMix {
  role: "bed" | "sfx" | "music" | "voiceover" | "ambience" | string;
  /** Playback gain, 0..1: the authored `gain`, else the role default. */
  volume: number;
  /** How far to even out loud and quiet passages, 0..1 (`<Audio autoLevel>`); the renderer derives the curve from the source. */
  autoLevel?: number;
  /** How far the recording's noise is taken away, 0..1 (`<Asset cleanup>`), once its cleaned copy is here. */
  cleanup?: number;
  /** What the recording's sound goes through after its cleanup (`<EQ>`, `<DeEsser>`, `<Compressor>` of its `<Asset>`). */
  processors?: VoiceProcessors;
  gain?: string | number;
  pan?: number;
  pitch?: number;
  mute?: boolean;
  bus?: string;
  channels?: number[];
  automation?: AnimationIntent[];
  /** Duck under storyline dialogue; the renderer sidechains, VML does not author the curve. */
  duck?: boolean;
  duckUnder?: string;
  fadeIn?: Rational;
  fadeOut?: Rational;
}

export type RegionPreset =
  | "full"
  | "left"
  | "right"
  | "top"
  | "bottom"
  | "pip-top-left"
  | "pip-top-right"
  | "pip-bottom-left"
  | "pip-bottom-right";

export interface RenderRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VisualIntent {
  region?: RegionPreset | RenderRect;
  fit?: "cover" | "contain" | "fill";
  opacity?: number;
  blendMode?: "normal" | "screen" | string;
  lut?: {
    file: string;
    intensity: number;
  };
}

/**
 * A color correction in linear light, applied in this order: exposure (stops), white balance
 * (temperature, tint), shadows/highlights (stops on the dark and bright tones), blacks/whites (the
 * ends of the range), contrast (a power curve around `pivot`, linear light, default 0.18),
 * saturation and vibrance. Signed tone controls run -1..1 and default to 0. `brightness` and the
 * display working space belong to legacy style filter aliases only.
 */
export interface ColorCorrection {
  kind: "color";
  exposure: number;
  contrast: number;
  saturation: number;
  temperature: number;
  tint: number;
  pivot?: number;
  shadows?: number;
  highlights?: number;
  whites?: number;
  blacks?: number;
  vibrance?: number;
  brightness?: number;
  workingSpace?: "display" | "linear";
}

/** The parameters of a `<Color>` correction. */
export type ColorParameter = "exposure" | "temperature" | "tint" | "shadows" | "highlights" | "whites" | "blacks" | "contrast" | "pivot" | "saturation" | "vibrance";
/** A color grade as authored: the parameters that differ from neutral. */
export type ColorGrade = Partial<Record<ColorParameter, number>>;

/** Which channels a Levels or Curves effect reshapes. */
export type ToneChannel = "rgb" | "red" | "green" | "blue";

/** How a recording is encoded when its picture is a camera's log and not display-ready: S-Log3 in S-Gamut3.Cine, or in S-Gamut3. */
export type LogEncoding = "s-log3-cine" | "s-log3";

/** A wheel's push, in stops: gain on red, gain on blue, and brightness. */
export type WheelPush = [red: number, blue: number, brightness: number];
/** The part of the picture a wheel works on: its dark, middle or bright tones, or all of it. */
export type WheelName = "shadows" | "midtones" | "highlights" | "overall";
/** What a hue curve changes: the hue (in turns), its saturation (in stops) or its brightness (display values). */
export type HueCurveChange = "hue" | "saturation" | "brightness";

/**
 * The colors a correction picks out. Hue is in degrees with red at 0 (`[350, 20]` crosses it),
 * as `keyHues` reads it; saturation is chroma 0..1 and brightness
 * display brightness 0..1. A range left out takes everything.
 */
export interface ColorKey {
  hue?: [number, number];
  saturation?: [number, number];
  brightness?: [number, number];
  /** How far past each range the pick fades out: in turns, chroma and brightness alike. */
  softness: number;
  invert: boolean;
}

export type VisualEffect = (
  | ColorCorrection
  /** Colour wheels in linear light; `amount` scales every push. */
  | ({ kind: "wheels"; amount: number } & Record<WheelName, WheelPush>)
  /** A periodic curve over hue (0..1 around the wheel, red at 0); `amount` scales what it adds. */
  | { kind: "hueCurve"; changes: HueCurveChange; points: [number, number][]; amount: number }
  | { kind: "lut"; file: string; intensity: number }
  /** Input range mapped onto the output range through a midtone gamma, on display-encoded values. */
  | { kind: "levels"; channel: ToneChannel; blackPoint: number; whitePoint: number; gamma: number; outputBlack: number; outputWhite: number }
  /** A tone curve through `points` (input, output pairs in 0..1, inputs increasing) on display-encoded values. */
  | { kind: "curves"; channel: ToneChannel; points: [number, number][]; interpolation: "smooth" | "linear"; amount: number }
  | { kind: "blur"; radius: number; workingSpace?: "display" | "linear" }
  | { kind: "sharpen"; amount: number }
) & { animations?: AnimationIntent[] };

/**
 * A `<Correction>`: effects that apply where its key and masks agree, and never cut the picture
 * out. A plan keeps it whole; the render graph lowers it to a stage.
 */
export interface Correction {
  kind: "correction";
  name?: string;
  enabled: boolean;
  amount: number;
  key?: ColorKey;
  masks?: MaskIntent[];
  effects: VisualEffect[];
  /** Keyframes of `amount`. */
  animations?: AnimationIntent[];
}

/** An entry of an item's `<Effects>`, in written order. */
export type GradeEffect = VisualEffect | Correction;

/** Mask geometry and feather distances use pixels in the owning sequence's canvas. */
export interface MaskIntent {
  shape: "rectangle" | "ellipse" | "polygon";
  rect?: RenderRect;
  points?: [number, number][];
  /** Degrees a rectangle or ellipse is turned about its center, clockwise. Absent when upright. */
  rotation?: number;
  feather: number;
  invert: boolean;
  animations?: AnimationIntent[];
}

export type Scalar = string | number | boolean;

export interface TransformIntent {
  x?: number | string;
  y?: number | string;
  z?: number | string;
  position?: JsonValue;
  scale?: number | string | JsonValue;
  scaleX?: number;
  scaleY?: number;
  scaleZ?: number;
  rotation?: number | string | JsonValue;
  rotationX?: number | string;
  rotationY?: number | string;
  rotationZ?: number | string;
  anchor?: JsonValue;
  perspective?: number | string;
}

export interface LayoutIntent {
  width?: number | string;
  height?: number | string;
  fit?: string;
  crop?: CropInsets;
  objectPosition?: string;
  safeArea?: string;
  align?: string;
}

export interface CropInsets {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface StyleIntent {
  visible?: boolean;
  opacity?: number;
  blendMode?: string;
  background?: string;
  backgroundColor?: string;
  borderWidth?: number | string;
  borderStyle?: string;
  borderColor?: string;
  borderRadius?: number | string;
  radius?: number | string;
  fill?: string;
  strokeColor?: string;
  strokeWidth?: number | string;
  shadow?: string;
  filterBlur?: number | string;
  filterBrightness?: number | string;
  filterContrast?: number | string;
}

export interface TypographyIntent {
  font?: string;
  fontFamily?: string;
  fontSize?: number | string;
  size?: number | string;
  fontWeight?: number | string;
  weight?: number | string;
  fontStyle?: string;
  color?: string;
  textAlign?: string;
  align?: string;
  verticalAlign?: string;
  padding?: number | string;
  textStroke?: string;
  textStrokeWidth?: number | string;
  textStrokeColor?: string;
  textShadow?: string;
  letterSpacing?: number | string;
  lineHeight?: number | string;
  textTransform?: string;
  textDecoration?: string;
  wordSpacing?: number | string;
  direction?: string;
  /** False or `nowrap` keeps the words on one line; `pre-line` keeps the breaks they are written with. */
  wrap?: boolean | string;
}

/**
 * What stands behind a title's or text's words so they read on a picture: a highlight on each line, or one card round all
 * of them. Its own element, `<Backdrop>`, as an edit of the type writes `<Typography>` anew from what it knows.
 */
export interface BackdropIntent {
  kind: "highlight" | "card";
  /** `#rrggbb`, or `#rrggbbaa` to see through it. The words are always whole. */
  color: string;
  /** Shares of the font size, so it keeps its looks when the words grow. */
  corners: number;
  /** The room beside the words. Above and under them it grows in step. */
  spacing: number;
}

export interface Keyframe {
  at: Rational | "start" | "end" | string;
  value: JsonValue;
  easing?: string;
  /** Retained interval of the original curve after trimming or splitting. */
  easingRange?: [number, number];
  controls?: { time: [number, number]; values: [JsonValue, JsonValue] };
}

export interface AnimationIntent {
  property: string;
  domain: "local" | "sequence" | "source";
  interpolation?: "linear" | "hold" | "color" | "number" | "vector" | string;
  keys: Keyframe[];
}

export const TRANSITION_KINDS = ["crossfade", "slide", "wipe", "iris", "clock-wipe", "push-cut", "focus-pull", "whip-pan", "push-through"] as const;
export type TransitionKind = (typeof TRANSITION_KINDS)[number];

/** A boundary transition resolved onto both ops it joins; `id` is shared by the pair. */
export interface TransitionSpec {
  id: string;
  kind: TransitionKind;
  duration: Rational;
  easing?: string;
  params?: Record<string, JsonValue>;
  sourceMap: SourceRange;
}

export interface ShapeIntent {
  kind: "rectangle" | "ellipse" | "polygon" | "star" | string;
  width?: number | string;
  height?: number | string;
  fill?: string;
  strokeColor?: string;
  strokeWidth?: number | string;
  cornerRadius?: number | string;
  sides?: number;
  innerRadius?: number | string;
}

export interface TrackDefinition {
  id: string;
  role: "storyline" | "video" | "graphics" | "captions" | "audio" | string;
  name?: string;
  enabled?: boolean;
  locked?: boolean;
}

export interface PlanOperation {
  id: string;
  uid?: string;
  semanticId?: string;
  kind: "clip" | "gap" | "title" | "text" | "sequence" | "component" | "audio" | "image" | "shape" | "group" | "captions" | "marker" | "draft" | "adjustment";
  sequenceId: string;
  track: "storyline" | "connected";
  /** Author-visible render track identity; defaults are assigned by the compiler. */
  trackId?: string;
  /** Visual stack row: 0 is the storyline, 1 is the first connected row above it. */
  lane: number;
  anchorId?: string;
  /** The hook a connected item hangs on: what its `on=` names. */
  anchorHook?: string;
  /** Connected duration follows the anchored hook when the source omitted duration. */
  durationFromAnchor?: boolean;
  refSequenceId?: string;
  role?: string;
  layer?: string;
  /** Among connected items of its kind that play at the same time, a lower one is drawn farther back; 0 when absent. */
  stackOrder?: number;
  enabled?: boolean;
  locked?: boolean;
  start: Rational;
  duration: Rational;
  timeMap?: TimeMap;
  /** Local time mapped onto an authored logical source such as a multicam clock. */
  editTimeMap?: TimeMap;
  logicalSourceDuration?: Rational;
  linkId?: string;
  multicam?: { id: string; angle: string; audioAngle?: string };
  /**
   * On a synced clip's picture while the clip is heard: the camera's own audio is off, and the audio
   * operation sharing its `linkId` plays this recording at camera source time + `offset`.
   */
  sound?: { assetId: string; offset: Rational };
  /**
   * On a synced clip's recording: the span of the clip it belongs to. The recording covers only part
   * of it where it starts late or ends early, and its local-domain animation keeps this clock.
   * `audio` is the stretch of that clock the clip's sound is cut to, J and L cuts included, whatever
   * the recording holds of it: its fades run across that.
   */
  clipSpan?: { start: Rational; duration: Rational; audio: TimeRange };
  source?: {
    assetId: string;
    file: string;
    range?: TimeRange;
    frameRate?: Rational;
    duration?: Rational;
    log?: LogEncoding;
  };
  transcript?: {
    path: string;
    segment?: string;
  };
  text?: string;
  /** The story paragraph this item belongs to: a draft's own, or the one a storyline clip records. */
  block?: string;
  /** A live, project-local Remotion component placed on the timeline (kind === "component"). */
  component?: {
    name: string;
    props: Record<string, unknown>;
    /** The edit's assets its settings name (`asset:<id>`), which it plays itself. Absent when they name none. */
    assets?: string[];
    elements?: ComponentElementOffsets;
    /** A drawing's strokes, read from the file its `src` names. Absent when they can't be. */
    drawing?: DrawingInk;
  };
  captions?: Caption[];
  /** Authored caption visibility (Segment/Clip `captions="on|off"`); absent follows the sequence default. */
  captionsOn?: boolean;
  media?: MediaRegions;
  /** Derived audio mix, for kind === "audio". */
  mix?: AudioMix;
  visual?: VisualIntent;
  visualEffects?: GradeEffect[];
  masks?: MaskIntent[];
  transform?: TransformIntent;
  layout?: LayoutIntent;
  style?: StyleIntent;
  typography?: TypographyIntent;
  backdrop?: BackdropIntent;
  animations?: AnimationIntent[];
  transitionIn?: TransitionSpec;
  transitionOut?: TransitionSpec;
  shape?: ShapeIntent;
  children?: PlanOperation[];
  effects: Effect[];
  origin: SourceOrigin;
  sourceMap: SourceRange;
}

export interface ComponentElementOffset {
  x: number;
  y: number;
}

export type ComponentElementOffsets = Record<string, ComponentElementOffset>;

/**
 * A story item that takes no time on the storyline: a heading, or a paragraph's draft
 * once it holds no words to say or clips of the sequence record it.
 */
export interface StoryMarker {
  kind: "heading" | "draft";
  block?: string;
  /** Heading depth, 1–3. */
  level?: number;
  text: string;
  /** Where on the storyline the item sits. */
  at: Rational;
  sourceMap: SourceRange;
}

export interface CompiledSequence {
  id: string;
  uid?: string;
  name?: string;
  output?: string;
  profile?: VideoProfile;
  timecodeStart?: string;
  audioOutput?: { sampleRate: number; channels: 1 | 2 };
  audioGraph?: AudioMixGraph;
  duration: Rational;
  hooks: TimelineHook[];
  markers: StoryMarker[];
  tracks: TrackDefinition[];
  captions?: CaptionsDeclaration;
  operations: PlanOperation[];
}

export interface CompiledPlan {
  version: "vml/plan@3";
  sourceHash: string;
  factsHash: string;
  /** Deprecated alias kept for callers that still read the old generated field. */
  mediaHash: string;
  planHash: string;
  project?: {
    id?: string;
    uid?: string;
    name?: string;
    description?: string;
    defaultOutput?: string;
  };
  profile: VideoProfile;
  /** Authored delivery background color, from <Output background="…" />. */
  background?: string;
  diagnostics?: Diagnostic[];
  /** The entry file's sequence: the one the project plays. Absent when the entry declares none. */
  root?: string;
  sequences: CompiledSequence[];
}

export interface RenderTrack {
  id: string;
  role: "storyline" | "video" | "graphics" | "captions" | "audio" | string;
  name?: string;
  enabled?: boolean;
  locked?: boolean;
  zIndex: number;
}

export interface RenderTimeline {
  /** Exact root clock; frame fields are quantized output projections. */
  startTime?: Rational;
  duration?: Rational;
  startFrame: number;
  lane: number;
  durationInFrames: number;
  trackId: string;
  zIndex: number;
}

export interface RenderMedia {
  assetId: string;
  file: string;
  /** The stretch file this layer reads, when its asset is played from stretches; a media map names it by this. */
  stretch?: string;
  stream: "visual" | "audio";
  sourceStartFrame: number;
  /** Exact source seconds; sourceStartFrame is only the root output-grid projection. */
  sourceStartTime?: Rational;
  /** Real source sampling grid, omitted when media facts do not provide it. */
  sourceFrameRate?: Rational;
  trimBefore: number;
  trimAfter?: number;
  audio: boolean;
  /** Source seconds mapped from time local to this rendered layer. */
  timeMap?: TimeMap;
  /** Pictures only: the file holds a camera's log, brought to linear light before anything grades it. */
  log?: LogEncoding;
  /** Positive constant rate of the time map, for consumers that play media at a rate. */
  playbackRate?: number;
  /**
   * Set when `file` is a cleaned recording, which holds the recording and its voice side by side
   *: how far to blend toward the voice, 0..1.
   */
  cleanup?: number;
}

export interface RenderVisual {
  objectFit: "cover" | "contain" | "fill";
  opacity: number;
  blendMode: "normal" | "screen" | string;
  lut?: {
    file: string;
    intensity: number;
  };
  placement?: RenderPlacement;
  transform?: TransformIntent;
  layout?: LayoutIntent;
  style?: StyleIntent;
  typography?: TypographyIntent;
  backdrop?: BackdropIntent;
  animations?: AnimationIntent[];
}

export interface RenderPlacement {
  rect: RenderRect;
}

export interface RenderAudioMix {
  role: AudioMix["role"];
  bus?: string;
  channels?: number[];
  automation?: AnimationIntent[];
  volume: number;
  autoLevel?: number;
  /** What the recording's sound goes through, in order, after cleanup and even-out and before `volume`. */
  processors?: VoiceProcessors;
  gain?: string | number;
  pan?: number;
  pitch?: number;
  mute?: boolean;
  duck?: boolean;
  fadeInFrames?: number;
  fadeOutFrames?: number;
  fadeInTime?: Rational;
  fadeOutTime?: Rational;
  /** The stretch of the layer's local clock its fades run across, J and L cuts included; absent, the clip's own span. */
  fadeSpan?: TimeRange;
}

export interface RenderEffectNode {
  kind: Effect["kind"];
  value?: Rational;
  style?: MotionStyle;
  namespace?: string;
  name?: string;
}

export type RenditionTier = "draft" | "final";

export interface RenderMatte {
  assetId: string;
  file: string;
  mode: "luminance";
  tier: RenditionTier;
  /** Mask local frame = source frame - startInSourceFrames. */
  startInSourceFrames: number;
  startInSourceTime?: Rational;
  /** Artifact no longer fully covers the layer's used range; compositors clamp mask time. */
  stale?: boolean;
}

export interface RenderMaterialization {
  kind: "background-removal" | "edit" | "reverse" | "voice-cleanup" | "voice-cleanup-echo" | "face-track" | "mask" | "object-track";
  status: "missing" | "processing" | "ready" | "failed";
  assetId?: string;
  tier?: RenditionTier;
  sourceOperationId: string;
}

export interface RenderTransition {
  id: string;
  kind: TransitionKind;
  easing?: string;
  params?: Record<string, JsonValue>;
  /** The window's exact edges, on the clock it plays on; its frames are rounded from them. */
  windowStartTime: Rational;
  windowEndTime: Rational;
  windowStartFrame: number;
  windowDurationInFrames: number;
}

/** One spoken word; frames are relative to the start of the layer that carries it. */
export interface RenderCaptionWord {
  startTime?: Rational;
  duration?: Rational;
  text: string;
  startFrame: number;
  durationInFrames: number;
}

/**
 * The clock an effect stage's owner keeps: `localTimeMap` takes time elapsed since the layer's
 * start on the root clock to the owner's local time, `sequenceStart` is where the owner starts in
 * the sequence that holds it, and `localDuration` how long the owner plays.
 */
export interface RenderStageClock {
  localTimeMap: TimeMap;
  sequenceStart: Rational;
  sequenceDuration: Rational;
  localDuration: Rational;
}

/**
 * A pixel effect chain a scope pushes onto a footage layer it covers (D1). A layer's own
 * `visualEffects` run first; its stages follow in order, inner scopes before enclosing ones.
 * A stage runs its chain on its owner's clock, only while that clock is inside `window`, limits
 * where it applies to `effectMask` (owning-canvas pixels) and to the colors its `key` picks out of
 * the picture it receives, when present, and blends `mix` between the picture it receives and the
 * picture it makes. A correction is a stage, and so is each run of effects written after one.
 */
export interface RenderEffectStage {
  /** The scope that owns the chain: a group id, an adjustment's operation path, or the layer's own operation path. */
  owner: string;
  chain: VisualEffect[];
  /** Absent on a layer's own stage, which runs on the layer's clock. */
  clock?: RenderStageClock;
  /** The owner's local time span the stage applies in, start inclusive and end exclusive. Absent, as long as the layer plays. */
  window?: TimeRange;
  /** The place in the owner's `<Effects>` of the correction this stage is, or of the first effect it runs. Absent where the owner has no corrections. */
  entry?: number;
  effectMask?: MaskIntent[];
  key?: ColorKey;
  mix: number;
  /** Keyframes of `mix` on the owner's clock. */
  mixAnimations?: AnimationIntent[];
}

/** What a group applies to its picture as a whole. */
export interface RenderGroupVisual {
  opacity: number;
  blendMode: string;
  transform?: TransformIntent;
  animations?: AnimationIntent[];
}

/**
 * A subcomp instance drawn as one picture. Its members are the layers (and groups) whose
 * `groupPath` names it; compositors draw them inside one wrapper that takes the group's opacity,
 * blend, transform and masks once.
 */
export interface RenderGroup {
  /** The instance's operation path, as its members' `sourceOperationId` paths begin. */
  id: string;
  sourceOperationId: string;
  sequenceId: string;
  refSequenceId: string;
  /** Enclosing groups, outermost first. */
  groupPath: string[];
  /** The owning sequence's canvas and sample grid. */
  profile: VideoProfile;
  /** Where the instance plays on the root clock. */
  timeline: RenderTimeline;
  animationContext: { sequenceStart: Rational; sequenceDuration: Rational; localDuration: Rational; localTimeMap?: TimeMap };
  visual: RenderGroupVisual;
  /** Owning-canvas pixel masks over the group's picture. */
  masks?: MaskIntent[];
  origin?: SourceOrigin;
  sourceMap: SourceRange;
}

export interface RenderLayer {
  /** Owning sequence's authored canvas and sample grid. */
  profile?: VideoProfile;
  animationContext?: { sequenceStart: Rational; sequenceDuration?: Rational; sourceDuration?: Rational; localDuration?: Rational; localTimeMap?: TimeMap; sourceTimeMap?: TimeMap };
  /** The groups the layer is drawn inside, outermost first; absent at the root. */
  groupPath?: string[];
  id: string;
  sourceOperationId: string;
  kind: "video" | "audio" | "image" | "component" | "title" | "text" | "caption" | "captions" | "shape" | "group" | "gap";
  sequenceId: string;
  timeline: RenderTimeline;
  source?: PlanOperation["source"];
  media?: RenderMedia;
  matte?: RenderMatte;
  text?: string;
  /**
   * Kind "caption": the words of the chunk. Kind "component": the storyline words spoken
   * while the layer plays. Timed relative to this layer's start.
   */
  words?: RenderCaptionWord[];
  component?: PlanOperation["component"];
  shape?: ShapeIntent;
  children?: RenderLayer[];
  visual?: RenderVisual;
  visualEffects?: VisualEffect[];
  /** Footage only: the chains its enclosing scopes push onto it, after its own `visualEffects`. */
  stages?: RenderEffectStage[];
  masks?: MaskIntent[];
  mix?: RenderAudioMix;
  transitionIn?: RenderTransition;
  transitionOut?: RenderTransition;
  effects: RenderEffectNode[];
  origin?: SourceOrigin;
  sourceMap: SourceRange;
}

export interface RenderGraph {
  audioGraph?: AudioMixGraph;
  /** Exact selected output clock and canvas; numeric fields below are projections. */
  profile?: VideoProfile;
  version: "vml/render-graph@3";
  sourceHash: string;
  mediaHash: string;
  planHash: string;
  graphHash: string;
  fps: number;
  width: number;
  height: number;
  /** Authored delivery background color, propagated from the compiled plan. */
  background?: string;
  sequenceId: string;
  durationInFrames: number;
  tracks: RenderTrack[];
  layers: RenderLayer[];
  /** One entry per subcomp instance drawn, outer groups before the groups inside them. */
  groups: RenderGroup[];
  materializations: RenderMaterialization[];
  diagnostics: Diagnostic[];
}

export interface EditableCapabilities {
  transform: boolean;
  layout: boolean;
  style: boolean;
  typography: boolean;
  timing: boolean;
  trim: boolean;
  keyframes: boolean;
  text: boolean;
  /** Takes enter, exit and motion presets. */
  motion: boolean;
  /** Takes pixel effects and a LUT grade. */
  grade: boolean;
  /** Draws a picture of its own, so it takes opacity as a fade, a blend mode, a fit and a placement. */
  composite: boolean;
}

export interface EditorTrack extends RenderTrack {}

export interface EditorItem {
  uid?: string;
  id: string;
  kind: PlanOperation["kind"];
  startFrame: number;
  durationFrames: number;
  trackId: string;
  lane: number;
  sourceRange?: TimeRange;
  origin: SourceOrigin;
  editable: EditableCapabilities;
}

export interface EditorTimeline {
  version: "vml/editor-timeline@3";
  sequenceId: string;
  durationFrames: number;
  tracks: EditorTrack[];
  items: EditorItem[];
  diagnostics: Diagnostic[];
}

/**
 * Source edits may carry both addresses. A unique uid remains the durable
 * identity when source ranges have shifted; if a uid is duplicated, an exact
 * source range is required to disambiguate it. UID-only ambiguous targets are
 * rejected rather than selecting the first matching element.
 */
export type PatchTarget = { sourceRange: SourceRange; uid?: string } | { uid: string };

type IntentPatchAddress = { uid: string; target?: never } | { uid?: never; target: PatchTarget };

export type SetTransformPatch = IntentPatchAddress & {
  kind: "setTransform";
  transform: TransformIntent;
  animations?: AnimationIntent[];
};

export interface SetLayoutPatch {
  kind: "setLayout";
  target: PatchTarget;
  layout: LayoutIntent;
}

export interface SetStylePatch {
  kind: "setStyle";
  target: PatchTarget;
  style: StyleIntent;
}

/**
 * Sets an item's color correction: the attributes of the first `<Color>` in its `<Effects>`, which
 * is added at the head of the chain when the item has none. Neutral values are left out; `null` or
 * an all-neutral grade removes the `<Color>` (and an `<Effects>` it leaves empty). Keyframes and
 * attributes it does not name stay as they are.
 */
export interface SetColorPatch {
  kind: "setColor";
  target: PatchTarget;
  color: ColorGrade | null;
}

/**
 * Sets an item's `<Effects>` to these entries, in order; none removes it. An entry the source already
 * says keeps its text, and only what differs in the others is written again.
 */
export interface SetEffectsPatch {
  kind: "setEffects";
  target: PatchTarget;
  effects: GradeEffect[];
}

/** Sets the processors named here on an asset (`<EQ>`, `<DeEsser>`, `<Compressor>`); `null` removes one, and one left out stays. */
export interface SetVoicePatch {
  kind: "setVoice";
  target: PatchTarget;
  voice: { [Name in keyof VoiceProcessors]?: VoiceProcessors[Name] | null };
}

/** Sets an asset's `<Sound>`, the recording its clips play in place of its own sound; `null` removes it. */
export interface SetSoundPatch {
  kind: "setSound";
  target: PatchTarget;
  sound: { ref: string; offset: Rational } | null;
}

export type SetTypographyPatch = IntentPatchAddress & {
  kind: "setTypography";
  typography: TypographyIntent;
};

/** What stands behind a title's or text's words; `null` takes it away. */
export interface SetBackdropPatch {
  kind: "setBackdrop";
  target: PatchTarget;
  backdrop: BackdropIntent | null;
}

export type SetKeyframesPatch = IntentPatchAddress & {
  kind: "setKeyframes";
  property: string;
  keys: Keyframe[];
};

export interface SetAttributePatch {
  kind: "setAttribute";
  target: PatchTarget;
  name: string;
  value: AttributeValue | null;
}

export interface SetElementTextPatch {
  kind: "setElementText";
  target: PatchTarget;
  text: string;
}

export interface RemoveElementPatch {
  kind: "removeElement";
  target: PatchTarget;
}

export interface MoveElementPatch {
  kind: "moveElement";
  target: PatchTarget;
  destinationOffset: number;
}

export interface ReplaceTextPatch {
  kind: "replaceText";
  range: SourceRange;
  text: string;
}

export interface InsertMarkupPatch {
  kind: "insertMarkup";
  sequenceId: string;
  slot: "storyline" | "connected";
  markup: string;
  beforeOperationId?: string;
}

export type SourcePatch =
  | SetTransformPatch
  | SetLayoutPatch
  | SetStylePatch
  | SetColorPatch
  | SetEffectsPatch
  | SetVoicePatch
  | SetSoundPatch
  | SetTypographyPatch
  | SetBackdropPatch
  | SetKeyframesPatch
  | SetAttributePatch
  | SetElementTextPatch
  | RemoveElementPatch
  | MoveElementPatch
  | ReplaceTextPatch
  | InsertMarkupPatch;

export interface PatchResult {
  version: "vml/patch-result@2";
  files: Record<string, string>;
  diagnostics: Diagnostic[];
  injectedUids?: Record<string, string>;
}

export interface MigrationResult {
  version: "vml/migration@2";
  files: Record<string, string>;
  diagnostics: Diagnostic[];
}

export interface CapabilityManifest {
  target: string;
  supportedItemTypes: string[];
  supportedVisualProperties: string[];
  supportedAudioProperties: string[];
  supportedTransitions: string[];
  supportedEffects: string[];
  supportedBlendModes: string[];
  supportedKeyframeInterpolation: string[];
}

export interface PlanExporter<TOutput> {
  format: string;
  export(plan: CompiledPlan): TOutput;
}
