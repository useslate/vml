import { evaluateAnimations } from "./animation.js";
import { itemHooks, lentHooks, MOST_COMPARED, phraseSpan } from "./anchors.js";
import { repeatedParagraphs, toldBy } from "./narrative.js";
import { withSpokenDucks } from "./spoken-duck.js";
import { saidWords, transcriptFactsFor } from "./recorded-words.js";
import { AUDIO_DUCK_GAIN, AUDIO_DUCK_RAMP_FRAMES, DEFAULT_TRUE_PEAK_CEILING, defaultAudioBus } from "./audio-defaults.js";
import { effectAnimations } from "./color-grade.js";
import { gradeLimitProblems } from "./grade-limits.js";
import { basename, dirname, extname, relative, resolve } from "pathe";
import { compileClasses } from "./classes.js";
import { error, hasErrors, warning } from "./diagnostics.js";
import { namedAssets } from "./component-assets.js";
import { DRAWING_COMPONENT, drawingFile } from "./drawing.js";
import { stableHash } from "./hash.js";
import { connectedLayerPriority, isAudioOnlyConnected, packLanes, type LaneSpan } from "./lanes.js";
import { mediaKind } from "./media-kind.js";
import { findPhrase, nearestSaid } from "./speech.js";
import { composeTimeMaps, constantTimeMap, operationTimeMap, sourceOccurrences, timeMapBounds, timeMapDuration, timeMapRate } from "./time-map.js";
import {
  isStorylineOperation,
  hungExtents,
  playedBlocks,
  resolveGraph,
  placedAnchors,
  exposedHooks,
  wordCount,
  projectMulticamClock,
  parseTranscriptDocument,
  type AssetDefinition,
  type MulticamDefinition,
  type AudioDefinition,
  type AudioRouting,
  type BusDefinition,
  type BeatDefinition,
  type MomentDefinition,
  type ResolvedProject,
  type SegmentDefinition,
  type SequenceDefinition,
  type TimelineItem,
  type TranscriptDefinition
} from "./model.js";
import { defaultProfile, namedProfiles } from "./profiles.js";
import { voiceCleanupKind } from "./renditions.js";
import { add, cmp, durationOf, max, min, mul, parseDuration, parsePlaybackRate, parseRange, rangesIntersect, rational, sub, toFrames, toNumber } from "./rational.js";
import type {
  AnimationIntent,
  GradeEffect,
  MaskIntent,
  AudioMix,
  AudioMixGraph,
  AudioEnvelope,
  CompiledPlan,
  CompiledSequence,
  Diagnostic,
  Caption,
  Effect,
  HostFacts,
  LayoutIntent,
  PlanOperation,
  ProjectGraph,
  Rational,
  SourceOrigin,
  SourceRange,
  StoryMarker,
  StyleIntent,
  TimeMap,
  TimeRange,
  TrackDefinition,
  TransformIntent,
  TransitionSpec,
  TranscriptDocument,
  TranscriptFacts,
  TranscriptWord,
  TypographyIntent,
  BackdropIntent,
  VisualIntent,
  VmlElement,
  VmlNode,
  VideoProfile
} from "./types.js";

export class VmlCompileError extends Error {
  readonly diagnostics: Diagnostic[];

  constructor(diagnostics: Diagnostic[]) {
    super(diagnostics.filter((diagnostic) => diagnostic.severity === "error").map((diagnostic) => diagnostic.message).join("\n"));
    this.name = "VmlCompileError";
    this.diagnostics = diagnostics;
  }
}

export { defaultProfile, verticalProfile, portrait4x5Profile, portrait3x4Profile, squareProfile, namedProfiles } from "./profiles.js";

export function check(graph: ProjectGraph, facts?: HostFacts, profile: VideoProfile = defaultProfile): Diagnostic[] {
  return resolveGraph(graph, facts, profile).diagnostics;
}

/** `root` names the sequence the project plays when it is not the entry file's own. */
/**
 * One sequence compiled with only what it places, for reading where its anchors land. Nothing else
 * the project holds is compiled or checked, so a sequence that places it, still waiting for an edit
 * of its own, does not stand in the way. Errors in the sequence itself, or in what it places, throw.
 */
export function compileSubtree(graph: ProjectGraph, facts: HostFacts, profile: VideoProfile, sequenceId: string): CompiledSequence {
  const project = resolveGraph(graph, facts, profile);
  if (hasErrors(project.diagnostics)) throw new VmlCompileError(project.diagnostics);
  const sequence = project.sequences.get(sequenceId);
  if (!sequence) throw new Error(`unknown sequence "${sequenceId}"`);
  const diagnostics: Diagnostic[] = [];
  const [compiled] = compileSequences(project, facts, profile, diagnostics, sequence);
  if (hasErrors(diagnostics)) throw new VmlCompileError(diagnostics);
  if (!compiled) throw new Error(`sequence "${sequenceId}" did not compile`);
  return compiled;
}

export function compile(graph: ProjectGraph, facts: HostFacts = {}, profile: VideoProfile = defaultProfile, options: { root?: string; indexedWords?: ReadonlyMap<string, TranscriptWord[]> } = {}): CompiledPlan {
  const project = resolveGraph(graph, facts, profile);
  if (hasErrors(project.diagnostics)) {
    throw new VmlCompileError(project.diagnostics);
  }

  // A source-level <Output> declares delivery intent and wins over the caller default;
  // its named profile resolves to concrete dimensions the author never writes.
  const requestedProfile = project.output?.profile ?? project.project?.defaultOutput;
  const resolvedProfile = profile !== defaultProfile ? profile : requestedProfile ? namedProfiles[requestedProfile] ?? profile : profile;
  const compileDiagnostics: Diagnostic[] = [];
  const sequences = compileSequences(project, facts, resolvedProfile, compileDiagnostics, undefined, options.indexedWords);
  const root = options.root ?? project.sequenceByPath.get(graph.entry)?.id;
  if (options.root !== undefined && !project.sequences.has(options.root)) {
    compileDiagnostics.push(error("VML_UNKNOWN_SEQUENCE", `The project plays sequence "${options.root}", which no file declares.`));
  } else if (root !== undefined) {
    compileDiagnostics.push(...repeatedParagraphs({ sequences }, root));
  }
  const found = [...project.diagnostics, ...compileDiagnostics];
  if (hasErrors(found)) {
    throw new VmlCompileError(found);
  }

  const sourceHash = hashSource(graph);
  const factsHash = stableHash(facts);
  const mediaHash = factsHash;
  const background = project.output?.background;
  const cut = {
    version: "vml/plan@3" as const,
    sourceHash,
    factsHash,
    mediaHash,
    planHash: "",
    ...(project.project
      ? {
          project: {
            ...(project.project.id !== undefined ? { id: project.project.id } : {}),
            ...(project.project.uid !== undefined ? { uid: project.project.uid } : {}),
            ...(project.project.name !== undefined ? { name: project.project.name } : {}),
            ...(project.project.description !== undefined ? { description: project.project.description } : {}),
            ...(project.project.defaultOutput !== undefined ? { defaultOutput: project.project.defaultOutput } : {})
          }
        }
      : {}),
    profile: resolvedProfile,
    ...(background !== undefined ? { background } : {}),
    ...(root !== undefined ? { root } : {}),
    sequences
  };
  const diagnostics = [...found, ...gradeLimitProblems(cut)];
  if (hasErrors(diagnostics)) {
    throw new VmlCompileError(diagnostics);
  }
  const planWithoutHash = { ...cut, ...(diagnostics.length > 0 ? { diagnostics } : {}) };

  return {
    ...planWithoutHash,
    planHash: stableHash({ ...planWithoutHash, planHash: undefined })
  };
}

export function hashSource(graph: ProjectGraph): string {
  const base = dirname(graph.entry);
  const files = [...graph.documents.values()]
    .map((document) => ({
      path: relative(base, document.path),
      text: document.text
    }))
    .sort((left, right) => left.path.localeCompare(right.path));

  return stableHash(files);
}

function compileSequences(project: ResolvedProject, facts: HostFacts, profile: VideoProfile, diagnostics: Diagnostic[], only?: SequenceDefinition, indexedWords?: ReadonlyMap<string, TranscriptWord[]>): CompiledSequence[] {
  const cache = new Map<string, CompiledSequence>();
  const transcriptCaptionTracks = new Map<string, TranscriptCaptionTrack>();
  const indexedCaptions = new Map<string, TranscriptCaptionTrack["recorded"]>();
  indexedWords?.forEach((words, id) => indexedCaptions.set(id, recordedCaptions(words)));

  function compileSequence(sequence: SequenceDefinition): CompiledSequence {
    const cached = cache.get(sequence.id);
    if (cached) {
      return cached;
    }

    const sequenceProfile = { ...profile, ...(sequence.size ?? {}), ...(sequence.frameRate ? { frameRate: sequence.frameRate } : {}) };
    let compiledSoFar: { sequences: CompiledSequence[] } | undefined;
    const context: SequenceContext = {
      project,
      facts,
      profile: sequenceProfile,
      diagnostics,
      compileSequence,
      transcriptCaptionTracks,
      indexedCaptions,
      cursor: rational(0),
      operations: [],
      linkedAudio: [],
      hooks: [],
      compiledSequence: (id) => cache.get(id),
      // Every subcomp the storyline places is compiled by the time a beat asks what it says.
      told: (placement) => toldBy((compiledSoFar ??= { sequences: [...cache.values()] }), placement),
      unplaced: new Set(),
      lent: new Map(),
      lentFrom: new Map(),
      markers: [],
      playedBlocks: playedBlocks(sequence.storyline, project.assets),
      hung: hungExtents(sequence.connected, sequenceProfile),
      blockAnchors: new Map(),
      transitionCount: 0
    };

    for (const item of sequence.storyline) {
      appendStorylineItem(sequence.id, item, context);
    }
    if (context.pendingTransition) {
      context.diagnostics.push(error("VML_TRANSITION_PLACEMENT", "Transition must be followed by a storyline item.", context.pendingTransition.item.element.range));
      delete context.pendingTransition;
    }

    appendBlockHooks(sequence, context);

    const { connected, audio } = resolveAnchored(sequence, context);
    assignConnectedLanes([...connected, ...audio, ...context.linkedAudio], sequenceProfile);
    context.operations.push(...connected, ...audio, ...context.linkedAudio);
    warnObscuredTransitions(context, connected);
    for (const operation of context.operations) {
      if (operation.source) {
        const assetFacts = facts.assets?.[operation.source.assetId];
        const video = assetFacts?.videoStreams?.find((stream) => stream.default) ?? assetFacts?.videoStreams?.[0];
        const frameRate = video?.frameRate ?? video?.averageFrameRate;
        if (frameRate) operation.source.frameRate = frameRate;
        if (assetFacts?.duration) operation.source.duration = parseDuration(assetFacts.duration);
        const { log, processors } = project.assets.get(operation.source.assetId) ?? {};
        if (log) operation.source.log = log;
        if (operation.media?.audio) {
          const clip = [...sequence.storyline, ...sequence.connected].find((item) => item.kind === "clip" && item.element.range.file === operation.sourceMap.file && item.element.range.start.offset === operation.sourceMap.start.offset);
          const settings = clip?.kind === "clip" ? clip.audioSettings : undefined;
          const mix = operation.mix ?? { role: operation.track === "storyline" ? "dialogue" : "clip", volume: 1 };
          if (settings?.autoLevel !== undefined) mix.autoLevel = settings.autoLevel;
          if (settings?.under) { mix.duck = true; mix.duckUnder = settings.under; }
          if (settings?.fadeIn) mix.fadeIn = parseDuration(settings.fadeIn, context.profile);
          if (settings?.fadeOut) mix.fadeOut = parseDuration(settings.fadeOut, context.profile);
          if (mix.bus === "master") delete mix.bus;
          else if (!mix.bus) mix.bus = defaultAudioBus(operation.track, mix.role);
          const automation = operation.animations?.filter((animation) => ["gain", "pan", "audio.gain", "audio.pan"].includes(animation.property));
          if (automation?.length) mix.automation = automation;
          // Heard as recorded: a reversed clip, whose rendition holds its sound as recorded, and one that picks its
          // channels, since a cleaned recording is one voice. A clip switched off is not heard at all.
          const { cleanup, cleanupEcho = false } = project.assets.get(operation.source.assetId) ?? {};
          const heard = operation.enabled !== false && !mix.mute;
          if (cleanup && heard && !mix.channels && !operation.effects.some((effect) => effect.kind === "reverse")) {
            mix.cleanup = cleanup;
            operation.effects = [...operation.effects, { kind: voiceCleanupKind(cleanupEcho) }];
          }
          if (processors) mix.processors = processors;
          operation.mix = mix;
        }
      }
      const range = operation.media?.video ?? operation.source?.range ?? operation.media?.audio;
      if (range && !operation.timeMap) operation.timeMap = constantTimeMap(range, operation.effects.find((effect) => effect.kind === "speed")?.value ?? rational(1), operation.effects.some((effect) => effect.kind === "reverse"));
      const sourceAnimations = [
        ...(operation.animations ?? []),
        ...effectAnimations(operation.visualEffects),
        ...(operation.masks?.flatMap((mask) => mask.animations ?? []) ?? [])
      ].filter((animation) => animation.domain === "source");
      // A subcomp or an adjustment plays no source media of its own: its clock is its local time.
      if (sourceAnimations.length && (operation.kind === "sequence" || operation.kind === "adjustment")) {
        context.diagnostics.push(error("VML_ANIMATION_SOURCE_CLOCK", `${operation.kind === "sequence" ? "A subcomp" : "An adjustment"} has no source media clock: animate it, its effects and its masks on the local or sequence domain.`, operation.sourceMap));
      } else if (sourceAnimations.length) {
        if (!operation.timeMap) context.diagnostics.push(error("VML_ANIMATION_SOURCE_CLOCK", "Source-domain animation requires mapped media timing.", operation.sourceMap));
        const sourceDuration = operation.editTimeMap ? operation.logicalSourceDuration : operation.source?.duration;
        if (!sourceDuration && sourceAnimations.some((animation) => animation.keys.some((key) => key.at === "end"))) context.diagnostics.push(error("VML_ANIMATION_SOURCE_DURATION", "Source-domain end requires known source duration facts.", operation.sourceMap));
      }
    }

    const compiled = withSpokenDucks({ sequences: [...cache.values()] }, {
      id: sequence.id,
      profile: sequenceProfile,
      ...(sequence.timecodeStart ? { timecodeStart: sequence.timecodeStart } : {}),
      audioOutput: sequence.audioOutput ?? { sampleRate: 48000, channels: 2 },
      audioGraph: compileAudioGraph(sequence, context),
      ...(sequence.uid !== undefined ? { uid: sequence.uid } : {}),
      ...(sequence.name !== undefined ? { name: sequence.name } : {}),
      ...(sequence.output !== undefined ? { output: sequence.output } : {}),
      duration: context.cursor,
      hooks: context.hooks,
      markers: context.markers,
      tracks: sequenceTracks(sequence.tracks, context.operations),
      ...(sequence.captions
        ? {
            captions: {
              component: sequence.captions.component,
              wordsPerChunk: sequence.captions.wordsPerChunk,
              ...(sequence.captions.maxChars !== undefined ? { maxChars: sequence.captions.maxChars } : {}),
              ...(sequence.captions.pauseBreak !== undefined ? { pauseBreak: sequence.captions.pauseBreak } : {}),
              ...(sequence.captions.breaks !== undefined ? { breaks: sequence.captions.breaks } : {}),
              defaultOn: sequence.captions.defaultOn,
              ...(sequence.captions.offsetY !== undefined ? { offsetY: sequence.captions.offsetY } : {}),
              props: sequence.captions.props,
              ...(sequence.captions.uid !== undefined ? { uid: sequence.captions.uid } : {}),
              sourceMap: sequence.captions.element.range
            }
          }
        : {}),
      operations: context.operations
    });

    cache.set(sequence.id, compiled);
    return compiled;
  }

  // One sequence asked for is compiled with what it places, and nothing else.
  return only ? [compileSequence(only)] : [...project.sequences.values()].map(compileSequence);
}

function compileAudioGraph(sequence: SequenceDefinition, context: SequenceContext): AudioMixGraph {
  const output = sequence.audioOutput ?? { sampleRate: 48000, channels: 2 as const };
  const declared = new Map(sequence.buses.map((bus) => [bus.id, bus]));
  const ids = new Set(["dialogue", "music", "sfx", "ambience", ...declared.keys()]);
  ids.delete("master");
  const master = declared.get("master");
  const rampSamples = (time: Rational | undefined) => Math.round(output.sampleRate * (time ? toNumber(time) : AUDIO_DUCK_RAMP_FRAMES / toNumber(context.profile.frameRate)));
  const buses: AudioMixGraph["buses"] = [...ids].map((id) => {
    const bus = declared.get(id);
    return {
      id,
      ...(bus?.route && bus.route !== "master" ? { route: bus.route } : {}),
      ...(bus ? { gain: busControlEnvelope(bus, "gain", context, output.sampleRate, bus.gain ?? 1) } : {}),
      ...(bus ? { pan: busControlEnvelope(bus, "pan", context, output.sampleRate, bus.pan ?? 0) } : {}),
      ...(bus?.mute !== undefined ? { mute: bus.mute } : {}),
      ...(bus?.under ? { duck: {
        under: bus.under,
        gain: bus.duck?.by !== undefined ? 10 ** (-bus.duck.by / 20) : AUDIO_DUCK_GAIN,
        attackSamples: rampSamples(bus.duck?.attack),
        releaseSamples: rampSamples(bus.duck?.release),
        ...(bus.duck?.follow ? { follow: bus.duck.follow } : {})
      } } : {})
    };
  });
  for (const operation of context.operations) {
    if (!operation.mix?.duck || !operation.media?.audio) continue;
    const parent = operation.mix.bus;
    const id = `duck:${operation.id}`;
    buses.push({ id, ...(parent ? { route: parent } : {}), duck: { under: operation.mix.duckUnder ?? "dialogue", gain: AUDIO_DUCK_GAIN, attackSamples: Math.round(output.sampleRate * AUDIO_DUCK_RAMP_FRAMES / toNumber(context.profile.frameRate)), releaseSamples: Math.round(output.sampleRate * AUDIO_DUCK_RAMP_FRAMES / toNumber(context.profile.frameRate)) } });
    operation.mix.bus = id;
  }
  return {
    ...output,
    buses,
    master: {
      ...(master ? { gain: busControlEnvelope(master, "gain", context, output.sampleRate, master.gain ?? 1) } : {}),
      ...(master ? { pan: busControlEnvelope(master, "pan", context, output.sampleRate, master.pan ?? 0) } : {}),
      ...(master?.mute !== undefined ? { mute: master.mute } : {}),
      ...(master?.limiter !== undefined ? { limiter: { ceiling: master.limiter, releaseSeconds: master.release ? toNumber(parseDuration(master.release, context.profile)) : 0.1 } } : {}),
      ...(master?.loudness !== undefined ? { loudness: master.loudness } : {}),
      ...(master?.ceiling !== undefined ? { ceiling: master.ceiling } : master?.loudness !== undefined ? { ceiling: DEFAULT_TRUE_PEAK_CEILING } : {})
    }
  };
}

function busControlEnvelope(bus: BusDefinition, property: "gain" | "pan", context: SequenceContext, sampleRate: number, defaultValue: number): AudioEnvelope {
  const animations = bus.animations?.filter((animation) => animation.property === property || animation.property === `audio.${property}`);
  if (!animations?.length) return defaultValue;
  const count = Math.round(toNumber(context.cursor) * sampleRate), step = Math.max(1, Math.round(sampleRate / 20));
  const samples = new Set<number>([0, count]);
  for (let sample = 0; sample < count; sample += step) samples.add(sample);
  for (const animation of animations) for (const key of animation.keys) {
    const time = key.at === "start" ? rational(0) : key.at === "end" ? context.cursor : typeof key.at === "string" ? parseDuration(key.at, context.profile) : key.at;
    samples.add(Math.round(toNumber(time) * sampleRate));
  }
  return [...samples].sort((a, b) => a - b).map((sample) => {
    const time = rational(sample, sampleRate);
    const values = evaluateAnimations(animations, toNumber(time) * toNumber(context.profile.frameRate), toNumber(context.cursor) * toNumber(context.profile.frameRate), context.profile, { local: time, sequence: time, sequenceDuration: context.cursor });
    const value = values[`audio.${property}`] ?? values[property] ?? defaultValue;
    if (typeof value !== "number" || !Number.isFinite(value) || (property === "gain" ? value < 0 : Math.abs(value) > 1)) throw new VmlCompileError([error("VML_AUDIO_AUTOMATION", `Bus ${property} automation requires valid numeric ${property} values.`, bus.element.range)]);
    return { sample, value };
  });
}

interface SequenceContext {
  project: ResolvedProject;
  facts: HostFacts;
  profile: VideoProfile;
  diagnostics: Diagnostic[];
  compileSequence(sequence: SequenceDefinition): CompiledSequence;
  transcriptCaptionTracks: Map<string, TranscriptCaptionTrack>;
  indexedCaptions: ReadonlyMap<string, TranscriptCaptionTrack["recorded"]>;
  cursor: Rational;
  operations: PlanOperation[];
  linkedAudio: PlanOperation[];
  hooks: import("./types.js").TimelineHook[];
  /** A sequence compiled so far: a subcomp is compiled before the sequence that places it. */
  compiledSequence(id: string): CompiledSequence | undefined;
  /** What a subcomp placed on the storyline says there, on this sequence's clock. */
  told(placement: PlanOperation & { refSequenceId: string; timeMap: TimeMap }): PlanOperation[];
  /** What the storyline says, subcomps telling theirs in place: what a beat can name a phrase of. Gathered once a beat needs it. */
  spoken?: PlanOperation[];
  /** Anchors that failed to place for a reason already reported: what hangs on them is not reported again. */
  unplaced: Set<string>;
  /** The hooks subcomps on the storyline lend this sequence. */
  lent: Map<import("./types.js").TimelineHook, PlanOperation>;
  /** The placement a lent hook starts in: where it spans two placements of one subcomp, the first. */
  lentFrom: Map<import("./types.js").TimelineHook, PlanOperation>;
  markers: StoryMarker[];
  /** Story paragraphs some storyline clip of the sequence records. */
  playedBlocks: Set<string>;
  /** How long what is hung on each hook runs, where it says so itself. */
  hung: Map<string, Rational>;
  /** The storyline operation a paragraph's hook starts on, as connected items name their anchor. */
  blockAnchors: Map<string, string>;
  pendingTransition?: PendingTransition;
  transitionCount: number;
}

interface PendingTransition {
  item: Extract<TimelineItem, { kind: "transition" }>;
}

interface Presentable {
  uid?: string | undefined;
  layer?: string | undefined;
  stackOrder?: number | undefined;
  enabled?: boolean | undefined;
  locked?: boolean | undefined;
  gain?: number | undefined;
  routing?: AudioRouting;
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

function sourceOrigin(kind: SourceOrigin["kind"], element: VmlElement, id?: string, uid?: string): SourceOrigin {
  return {
    ...(uid !== undefined ? { uid } : {}),
    ...(id !== undefined ? { id } : {}),
    file: element.range.file,
    sourceRange: element.range,
    kind
  };
}

function presentationFields(item: Presentable): Partial<Pick<PlanOperation, "uid" | "layer" | "stackOrder" | "enabled" | "locked" | "mix" | "visual" | "visualEffects" | "masks" | "transform" | "layout" | "style" | "typography" | "backdrop" | "animations">> {
  return {
    ...(item.uid !== undefined ? { uid: item.uid } : {}),
    ...(item.layer !== undefined ? { layer: item.layer } : {}),
    ...(item.stackOrder !== undefined ? { stackOrder: item.stackOrder } : {}),
    ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
    ...(item.locked !== undefined ? { locked: item.locked } : {}),
    ...((item.gain !== undefined || item.routing) ? { mix: { role: "clip", volume: item.gain ?? 1, ...(item.routing?.bus ? { bus: item.routing.bus } : {}), ...(item.routing?.pan !== undefined ? { pan: item.routing.pan } : {}), ...(item.routing?.mute !== undefined ? { mute: item.routing.mute } : {}), ...(item.routing?.channels ? { channels: item.routing.channels } : {}) } } : {}),
    ...(item.visual !== undefined ? { visual: item.visual } : {}),
    ...(item.visualEffects ? { visualEffects: item.visualEffects } : {}),
    ...(item.masks ? { masks: item.masks } : {}),
    ...(item.transform !== undefined ? { transform: item.transform } : {}),
    ...(item.layout !== undefined ? { layout: item.layout } : {}),
    ...(item.style !== undefined ? { style: item.style } : {}),
    ...(item.typography !== undefined ? { typography: item.typography } : {}),
    ...(item.backdrop !== undefined ? { backdrop: item.backdrop } : {}),
    ...(item.animations !== undefined ? { animations: item.animations } : {})
  };
}

function defaultUid(prefix: string, id: string): string {
  return `${prefix}_${id.replace(/[^A-Za-z0-9_-]+/g, "_")}`;
}

function appendStorylineItem(sequenceId: string, item: TimelineItem, context: SequenceContext): void {
  if (item.kind === "transition") {
    const previous = lastStorylineOp(context);
    if (!previous || context.pendingTransition) {
      context.diagnostics.push(error("VML_TRANSITION_PLACEMENT", "Transition must sit between two storyline items.", item.element.range));
      delete context.pendingTransition;
      return;
    }
    context.pendingTransition = { item };
    return;
  }

  if (item.kind === "transcript") {
    const transcript = context.project.transcripts.get(item.refPath);
    if (!transcript) {
      return;
    }

    appendTranscriptShorthand(sequenceId, item, transcript, context);
    return;
  }

  if ((item.kind === "heading" || item.kind === "draft") && !isStorylineOperation(item, context.playedBlocks, context.hung)) {
    context.markers.push({
      kind: item.kind,
      ...(item.block !== undefined ? { block: item.block } : {}),
      ...(item.kind === "heading" ? { level: item.level } : {}),
      text: item.text,
      at: context.cursor,
      sourceMap: item.element.range
    });
    return;
  }

  const op = storylineOperation(sequenceId, item, context);
  if (!op) {
    return;
  }

  commitStorylineOperation(op, context);

  // An explicit `id` on a storyline item makes it an anchor: emit a hook spanning the
  // item so connected items can hang off it with an offset (magnetic anchoring to any
  // clip/title/component on the main track, not only transcript segments).
  // A clip that plays a segment says it under the segment's name; an id names the item as well. An
  // occurrence with an id leaves the segment's name to one without (an id tells repeats apart).
  const segmentHook = segmentClipHook(item, context);
  const sequence = context.project.sequences.get(sequenceId);
  // A clip with an id says its segment's name too only where the sequence leaves the name to it (`exposedHooks`).
  const plainly = item.kind === "clip" && item.segment !== undefined && item.id !== undefined && sequence !== undefined && !segmentAliases(sequence, context.project).has(item.element.range);
  // A name a subcomp lends never decides this: a clash with one is ambiguous, whichever comes first.
  const aliased = segmentHook !== undefined && !plainly && !context.hooks.some((hook) => hook.id === segmentHook.id && !context.lent.has(hook));
  if (aliased) {
    context.hooks.push({
      ...segmentHook,
      // An item with an id is anchored to by its id, whichever name hangs on it: what reads an
      // anchor (export, trim previews) finds the item by that id, as before segments named it too.
      ...("id" in item && item.id ? { segmentId: item.id } : {}),
      sequenceId,
      range: { start: op.start, end: add(op.start, op.duration) }
    });
  }
  if ("id" in item && item.id) {
    const hooks = itemHooks({ id: item.id, text: hookText(item, context), source: item.element.range }, op, item.kind === "clip" ? footageMoments(item.ref, context) : [], sequenceId);
    // An id that is its segment's own name names the one occurrence once.
    context.hooks.push(...(aliased && segmentHook.id === item.id ? hooks.slice(1) : hooks));
  }
  // A subcomp on the storyline lends what it says, and the beats it exports, where it plays them.
  if (item.kind === "sequence" && op.enabled !== false && op.refSequenceId !== undefined && op.timeMap !== undefined) {
    const child = context.compiledSequence(op.refSequenceId);
    if (child) {
      const placement = { ...op, timeMap: op.timeMap };
      for (const hook of lentHooks(child, placement, sequenceId, item.id)) {
        // Two placements of one subcomp that pick up where the other leaves off, on the timeline and in
        // the subcomp (a placement split in two), lend what spans both once; a repeat lends it again.
        const continues = (other: import("./types.js").TimelineHook) => {
          const from = context.lent.get(other);
          return from?.timeMap !== undefined && from.refSequenceId === op.refSequenceId && other.id === hook.id && sameSource(other.source, hook.source) && cmp(other.range.end, hook.range.start) === 0 && cmp(timeMapBounds(from.timeMap).end, timeMapBounds(placement.timeMap).start) === 0;
        };
        const index = context.hooks.findIndex(continues);
        const before = context.hooks[index];
        const lent = before ? { ...before, range: { start: before.range.start, end: hook.range.end } } : hook;
        if (before) context.hooks.splice(index, 1, lent);
        else context.hooks.push(lent);
        context.lent.set(lent, placement);
        context.lentFrom.set(lent, (before && context.lentFrom.get(before)) ?? placement);
      }
    }
  }
}

function sameSource(left: SourceRange, right: SourceRange): boolean {
  return left.file === right.file && left.start.offset === right.start.offset && left.end.offset === right.end.offset;
}

// What an item with an id is known by: a clip that plays a segment, by what it says.
function hookText(item: TimelineItem, context: SequenceContext): string {
  switch (item.kind) {
    case "clip":
      return segmentForClip(item, context)?.text ?? item.ref;
    case "title":
      return item.text;
    case "component":
      return item.name;
    default:
      return "";
  }
}

function footageMoments(ref: string, context: SequenceContext): MomentDefinition[] {
  return context.project.assets.get(ref)?.moments ?? [];
}

// Every story paragraph is a hook under its `block` id, spanning where the paragraph plays:
// its slot while it is a draft, its clips once it is recorded. A name already taken by an
// authored hook stays that hook's.
function appendBlockHooks(sequence: SequenceDefinition, context: SequenceContext): void {
  const sequenceId = sequence.id;
  // Connected items and sound never take a paragraph's name (the check refuses it); beats may.
  // Nor to a name a subcomp lends: both stand, and naming it is ambiguous.
  const named = new Set([...context.hooks.filter((hook) => !context.lent.has(hook)).map((hook) => hook.id), ...sequence.beats.map((beat) => beat.id)]);
  const spans = new Map<string, { first: PlanOperation; last: PlanOperation }>();
  for (const op of context.operations) {
    if (op.track !== "storyline" || op.block === undefined) continue;
    const span = spans.get(op.block);
    if (span) span.last = op;
    else spans.set(op.block, { first: op, last: op });
  }
  for (const [block, { first, last }] of spans) {
    if (named.has(block)) continue;
    context.hooks.push({
      id: block,
      sequenceId,
      segmentId: first.semanticId ?? block,
      range: { start: first.start, end: add(last.start, last.duration) },
      text: first.text ?? "",
      source: first.sourceMap,
      block: true
    });
    // Named the way the timeline finds an anchor: by the item's own hook name when it has one.
    context.blockAnchors.set(block, first.semanticId !== undefined ? `${sequenceId}:${first.semanticId}` : first.id);
  }
}

function commitStorylineOperation(op: PlanOperation, context: SequenceContext): void {
  if (context.pendingTransition) {
    const fromOp = lastStorylineOp(context);
    if (fromOp) {
      resolveTransition(context.pendingTransition, fromOp, op, context);
    } else {
      context.diagnostics.push(error("VML_TRANSITION_PLACEMENT", "Transition must be preceded by a storyline item.", context.pendingTransition.item.element.range));
    }
    delete context.pendingTransition;
  }

  context.operations.push(op);
  context.cursor = add(context.cursor, op.duration);
}

function lastStorylineOp(context: SequenceContext): PlanOperation | undefined {
  for (let index = context.operations.length - 1; index >= 0; index -= 1) {
    const operation = context.operations[index];
    if (operation?.track === "storyline") {
      return operation;
    }
  }
  return undefined;
}

function resolveTransition(pending: PendingTransition, fromOp: PlanOperation, toOp: PlanOperation, context: SequenceContext): void {
  const duration = parseDuration(pending.item.duration);
  const diagnostics: Diagnostic[] = [];
  validateTransitionNeighbors(fromOp, toOp, pending.item.element.range, diagnostics);
  validateTransitionTimeRemap(fromOp, toOp, pending.item.element.range, diagnostics);
  validateTransitionWindow(duration, fromOp, toOp, pending.item.element.range, context.profile, diagnostics);
  validateTransitionHandles(duration, fromOp, toOp, pending.item.element.range, context, diagnostics);
  warnTransitionGhosting(duration, fromOp, toOp, pending.item.element.range, diagnostics);
  context.diagnostics.push(...diagnostics);
  if (hasErrors(diagnostics)) {
    return;
  }

  const spec: TransitionSpec = {
    id: `${toOp.sequenceId}:transition:${context.transitionCount}`,
    kind: pending.item.transitionKind,
    duration,
    sourceMap: pending.item.element.range,
    ...(pending.item.easing !== undefined ? { easing: pending.item.easing } : {}),
    ...(pending.item.params !== undefined ? { params: pending.item.params } : {})
  };
  context.transitionCount += 1;
  fromOp.transitionOut = spec;
  toOp.transitionIn = spec;
}

function validateTransitionNeighbors(fromOp: PlanOperation, toOp: PlanOperation, source: SourceRange, diagnostics: Diagnostic[]): void {
  if (!isTransitionVisualNeighbor(fromOp) || !isTransitionVisualNeighbor(toOp)) {
    diagnostics.push(error("VML_TRANSITION_NEIGHBOR", "Transition neighbors must be enabled visual storyline items.", source));
  }
}

/** A placed component. A drawing carries its ink, so that whatever reads the layer sees the strokes change. */
function componentOf(item: Extract<TimelineItem, { kind: "component" }>, context: SequenceContext): NonNullable<PlanOperation["component"]> {
  const src = item.name === DRAWING_COMPONENT ? drawingFile(item.props.src) : undefined;
  const document = src === undefined ? undefined : context.project.graph.documents.get(resolve(dirname(context.project.graph.entry), src));
  const assets = namedAssets(item.props, context.project.assets);
  return {
    name: item.name,
    props: item.props,
    ...(assets.length > 0 ? { assets } : {}),
    ...(item.elements !== undefined ? { elements: item.elements } : {}),
    ...(document?.kind === "drawing" && document.ink ? { drawing: document.ink } : {})
  };
}

// A nested sequence's layers stand in its parent's frame grid and canvas.
function requireSharedProfile(child: CompiledSequence, context: SequenceContext, source: SourceRange): void {
  const profile = child.profile ?? context.profile;
  if (cmp(profile.frameRate, context.profile.frameRate) !== 0 || profile.width !== context.profile.width || profile.height !== context.profile.height) {
    context.diagnostics.push(error("VML_SEQUENCE_PROFILE", "A nested sequence shares its parent's frame rate and canvas.", source));
  }
}

/**
 * D1 grades a subcomp by grading the footage inside it, so pixel effects cannot reach its
 * graphics: a subcomp with effects may hold footage only, through every subcomp inside it.
 * Captions belong to the root and are never graded.
 */
function requireFootageOnly(name: string, child: CompiledSequence, context: SequenceContext, source: SourceRange): void {
  const graphic = graphicInside(child, context, new Set());
  if (!graphic) return;
  const what = graphic.kind === "component" ? `component "${graphic.component?.name ?? graphic.semanticId ?? graphic.id}"` : graphic.kind === "draft" ? "a written draft" : `a ${graphic.kind}`;
  context.diagnostics.push(error(
    "VML_GROUP_EFFECT_GRAPHICS",
    `<${name}> has pixel effects, but its subcomp "${graphic.sequenceId}" holds ${what}. Effects on a subcomp grade the footage inside it and cannot reach graphics: move the graphics out of the subcomp, or put the effects on its clips.`,
    source
  ));
}

function graphicInside(sequence: CompiledSequence, context: SequenceContext, seen: Set<string>): PlanOperation | undefined {
  if (seen.has(sequence.id)) return undefined;
  seen.add(sequence.id);
  for (const operation of sequence.operations) {
    if (operation.enabled === false) continue;
    if (operation.kind === "sequence") {
      const nested = operation.refSequenceId !== undefined ? context.compiledSequence(operation.refSequenceId) : undefined;
      const found = nested ? graphicInside(nested, context, seen) : undefined;
      if (found) return found;
    } else if (!drawsFootageOnly(operation.kind)) return operation;
  }
  return undefined;
}

/** What an effect stage can reach: decoded pixels (footage and stills), or nothing drawn at all. */
function drawsFootageOnly(kind: PlanOperation["kind"]): boolean {
  return kind === "clip" || kind === "image" || kind === "gap" || kind === "audio" || kind === "marker" || kind === "adjustment";
}

function validateTransitionTimeRemap(fromOp: PlanOperation, toOp: PlanOperation, source: SourceRange, diagnostics: Diagnostic[]): void {
  if (hasTimeRemap(fromOp) || hasTimeRemap(toOp)) {
    diagnostics.push(error("VML_TRANSITION_TIME_REMAP", "Transition neighbors cannot use speed or reverse playback.", source));
  }
}

function validateTransitionWindow(
  duration: Rational,
  fromOp: PlanOperation,
  toOp: PlanOperation,
  source: SourceRange,
  profile: VideoProfile,
  diagnostics: Diagnostic[]
): void {
  const halfFrames = transitionHalfFrames(duration, profile);
  const fromFrames = toFrames(fromOp.duration, profile);
  const toFramesCount = toFrames(toOp.duration, profile);
  if (halfFrames > fromFrames || halfFrames > toFramesCount) {
    diagnostics.push(error("VML_TRANSITION_TOO_LONG", "Transition duration is too long for one of its neighboring items.", source));
    return;
  }

  const incomingHalfFrames = fromOp.transitionIn ? transitionHalfFrames(fromOp.transitionIn.duration, profile) : 0;
  if (incomingHalfFrames + halfFrames > fromFrames) {
    diagnostics.push(error("VML_TRANSITION_TOO_LONG", "Transition windows cannot overlap on the same item.", source));
  }

  const outgoingHalfFrames = toOp.transitionOut ? transitionHalfFrames(toOp.transitionOut.duration, profile) : 0;
  if (halfFrames + outgoingHalfFrames > toFramesCount) {
    diagnostics.push(error("VML_TRANSITION_TOO_LONG", "Transition windows cannot overlap on the same item.", source));
  }
}

function validateTransitionHandles(
  duration: Rational,
  fromOp: PlanOperation,
  toOp: PlanOperation,
  source: SourceRange,
  context: SequenceContext,
  diagnostics: Diagnostic[]
): void {
  const halfFrames = transitionHalfFrames(duration, context.profile);
  if (isMediaClip(fromOp)) {
    const sourceRange = transitionSourceRange(fromOp);
    const assetDurationLimit = optionalAssetDuration(fromOp.source.assetId, context.facts);
    if (assetDurationLimit && toFrames(sourceRange.end, context.profile) + halfFrames > toFrames(assetDurationLimit, context.profile)) {
      diagnostics.push(error("VML_TRANSITION_HANDLES", "Transition needs outgoing handle footage after the previous clip's source range.", source));
    }
  }

  if (isMediaClip(toOp)) {
    const sourceRange = transitionSourceRange(toOp);
    if (toFrames(sourceRange.start, context.profile) < halfFrames) {
      diagnostics.push(error("VML_TRANSITION_HANDLES", "Transition needs incoming handle footage before the next clip's source range.", source));
    }
  }

  const half = rational(halfFrames * context.profile.frameRate.den, context.profile.frameRate.num);
  validatePlacementHandles(fromOp, "out", half, source, context, diagnostics);
  validatePlacementHandles(toOp, "in", half, source, context, diagnostics);
}

/**
 * A subcomp placement's handles are its subcomp's own frames just outside the placed range: the
 * subcomp has to play that far, and no transition inside it may fall in the window.
 */
function validatePlacementHandles(operation: PlanOperation, side: "in" | "out", half: Rational, source: SourceRange, context: SequenceContext, diagnostics: Diagnostic[]): void {
  if (operation.kind !== "sequence" || operation.refSequenceId === undefined || operation.timeMap === undefined) return;
  const child = context.compiledSequence(operation.refSequenceId);
  const rate = timeMapRate(operation.timeMap);
  if (!child || !rate) return;
  const bounds = timeMapBounds(operation.timeMap);
  const edge = side === "in" ? bounds.start : bounds.end;
  const reach = mul(half, rate);
  const window = { start: sub(edge, reach), end: add(edge, reach) };
  if (cmp(window.start, rational(0)) < 0 || cmp(window.end, child.duration) > 0) {
    diagnostics.push(error(
      "VML_TRANSITION_HANDLES",
      side === "in" ? "Transition needs incoming handle frames of the subcomp before its placed range." : "Transition needs outgoing handle frames of the subcomp after its placed range.",
      source
    ));
    return;
  }
  const profile = child.profile ?? context.profile;
  const overlaps = child.operations.some((inner) => {
    if (!inner.transitionOut) return false;
    const boundary = add(inner.start, inner.duration);
    const innerHalf = rational(transitionHalfFrames(inner.transitionOut.duration, profile) * profile.frameRate.den, profile.frameRate.num);
    return rangesIntersect(window, { start: sub(boundary, innerHalf), end: add(boundary, innerHalf) });
  });
  if (overlaps) {
    diagnostics.push(error("VML_TRANSITION_HANDLES", "Transition on a subcomp placement overlaps a transition inside the subcomp.", source));
  }
}

function warnTransitionGhosting(duration: Rational, fromOp: PlanOperation, toOp: PlanOperation, source: SourceRange, diagnostics: Diagnostic[]): void {
  if (!isMediaClip(fromOp) || !isMediaClip(toOp) || fromOp.source.assetId !== toOp.source.assetId) {
    return;
  }

  const sourceGap = sub(transitionSourceRange(toOp).start, transitionSourceRange(fromOp).end);
  if (cmp(sourceGap, mul(duration, rational(1, 2))) < 0) {
    diagnostics.push(
      warning(
        "VML_TRANSITION_GHOSTING",
        "Transition cuts the same asset with less than half the transition duration between source ranges, so the window may show near-duplicate footage.",
        source
      )
    );
  }
}

function warnObscuredTransitions(context: SequenceContext, connected: PlanOperation[]): void {
  const connectedVisual = connected.filter(isTransitionVisualNeighbor);
  if (connectedVisual.length === 0) {
    return;
  }

  const seen = new Set<string>();
  for (const operation of context.operations) {
    const outgoing = operation.transitionOut ? { spec: operation.transitionOut, boundary: add(operation.start, operation.duration) } : undefined;
    const incoming = operation.transitionIn ? { spec: operation.transitionIn, boundary: operation.start } : undefined;
    for (const transition of [outgoing, incoming]) {
      if (!transition || seen.has(transition.spec.id)) {
        continue;
      }
      seen.add(transition.spec.id);
      const window = transitionWindowFrames(transition.boundary, transition.spec, context.profile);
      if (connectedVisual.some((candidate) => frameRangesIntersect(window.startFrame, window.durationInFrames, toFrames(candidate.start, context.profile), toFrames(candidate.duration, context.profile)))) {
        context.diagnostics.push(
          warning("VML_TRANSITION_OBSCURED", "A connected visual item overlaps this transition window and may hide the transition.", transition.spec.sourceMap)
        );
      }
    }
  }
}

function isTransitionVisualNeighbor(operation: PlanOperation): boolean {
  if (operation.enabled === false) {
    return false;
  }

  switch (operation.kind) {
    case "clip":
      return operation.source !== undefined && mediaKind(operation.source.file) !== "audio";
    case "image":
      return operation.source !== undefined;
    case "title":
    case "text":
    case "shape":
    case "component":
      return true;
    case "sequence":
      return operation.refSequenceId !== undefined && operation.timeMap !== undefined;
    default:
      return false;
  }
}

function hasTimeRemap(operation: PlanOperation): boolean {
  return operation.effects.some((effect) => effect.kind === "speed" || effect.kind === "reverse");
}

function isMediaClip(operation: PlanOperation): operation is PlanOperation & { source: NonNullable<PlanOperation["source"]> } {
  return operation.kind === "clip" && operation.source !== undefined && mediaKind(operation.source.file) !== "audio";
}

function transitionSourceRange(operation: PlanOperation & { source: NonNullable<PlanOperation["source"]> }): TimeRange {
  return operation.media?.video ?? operation.source.range ?? { start: rational(0), end: operation.duration };
}

function transitionHalfFrames(duration: Rational, profile: VideoProfile): number {
  return Math.round(toFrames(duration, profile) / 2);
}

function transitionWindowFrames(boundary: Rational, spec: Pick<TransitionSpec, "duration">, profile: VideoProfile): { startFrame: number; durationInFrames: number } {
  const boundaryFrame = toFrames(boundary, profile);
  const halfFrames = transitionHalfFrames(spec.duration, profile);
  return { startFrame: boundaryFrame - halfFrames, durationInFrames: 2 * halfFrames };
}

function frameRangesIntersect(startFrame: number, durationInFrames: number, otherStartFrame: number, otherDurationInFrames: number): boolean {
  return startFrame < otherStartFrame + otherDurationInFrames && otherStartFrame < startFrame + durationInFrames;
}

function segmentClipHook(
  item: TimelineItem,
  context: SequenceContext
): Pick<import("./types.js").TimelineHook, "id" | "segmentId" | "text" | "source" | "said"> | undefined {
  if (item.kind !== "clip" || !item.segment) {
    return undefined;
  }

  const segment = segmentForClip(item, context);
  if (!segment?.hook) {
    return undefined;
  }

  return {
    id: segment.id,
    segmentId: segment.id,
    text: segment.text,
    source: item.element.range,
    said: true
  };
}

function appendTranscriptShorthand(
  sequenceId: string,
  transcriptItem: Extract<TimelineItem, { kind: "transcript" }>,
  transcript: TranscriptDefinition,
  context: SequenceContext
): void {
  const asset = assetForTranscriptShorthand(transcript.path, context);
  if (!asset) {
    appendSourcelessTranscriptSegments(sequenceId, transcriptItem, transcript, context);
    return;
  }

  for (const segment of transcript.segments) {
    // The uid its `<Clip segment>` line takes when the shorthand is spelled out, so an edit
    // aimed at this segment can find it.
    const clip: Extract<TimelineItem, { kind: "clip" }> = {
      kind: "clip",
      ref: asset.id,
      segment: segment.id,
      uid: segment.uid ?? defaultUid("ln", segment.id),
      element: transcriptItem.element
    };
    const op = storylineOperation(sequenceId, clip, context);
    if (!op) {
      continue;
    }

    commitStorylineOperation(op, context);

    const hook = segmentClipHook(clip, context);
    if (hook) {
      context.hooks.push({
        ...hook,
        sequenceId,
        range: { start: op.start, end: add(op.start, op.duration) }
      });
    }
  }
}

function assetForTranscriptShorthand(transcriptPath: string, context: SequenceContext): AssetDefinition | undefined {
  const matches = [...context.project.assets.values()].filter((asset) => asset.transcript === transcriptPath);
  return matches.length === 1 ? matches[0] : undefined;
}

function appendSourcelessTranscriptSegments(
  sequenceId: string,
  transcriptItem: Extract<TimelineItem, { kind: "transcript" }>,
  transcript: TranscriptDefinition,
  context: SequenceContext
): void {
  const matches = transcriptCaptionTrack(transcript, context.facts, context.transcriptCaptionTracks).matches;
  for (const segment of transcript.segments) {
    const match = matches.get(segment.id);
    if (!match) {
      continue;
    }

    const uid = segment.uid ?? defaultUid("ln", segment.id);
    const effects: Effect[] = [
      ...compileClasses("Segment", segment.className, transcriptItem.element.range).effects,
      ...(segment.edit !== undefined ? [{ kind: "edit" as const, prompt: segment.edit }] : [])
    ];
    const range = paddedRange(match.range, effects, undefined);
    const duration = durationOf(range);
    const sourceMap = transcriptItem.element.range;
    const captions = segmentCaptions(segment.captionText ?? segment.text, { ...match, range }, context.cursor, sourceMap);

    const op: PlanOperation = {
      id: transcriptLineOperationId(sequenceId, segment.id, context),
      uid,
      semanticId: segment.id,
      kind: "clip",
      sequenceId,
      track: "storyline",
      trackId: "storyline",
      lane: 0,
      start: context.cursor,
      duration,
      transcript: { path: transcript.path, segment: segment.id },
      text: segment.captionText ?? segment.text,
      captions,
      ...(segment.captions !== undefined ? { captionsOn: segment.captions } : {}),
      ...presentationFields({ ...segment, uid }),
      effects,
      origin: sourceOrigin("clip", transcriptItem.element, segment.id, uid),
      sourceMap
    };
    commitStorylineOperation(op, context);

    if (segment.hook) {
      context.hooks.push({
        id: segment.id,
        sequenceId,
        segmentId: segment.id,
        range: { start: op.start, end: add(op.start, op.duration) },
        text: segment.text,
        source: sourceMap,
        said: true
      });
    }
  }
}

function transcriptLineOperationId(sequenceId: string, segmentId: string, context: SequenceContext): string {
  const base = `${sequenceId}:${segmentId}`;
  return context.operations.some((operation) => operation.id === base) ? `${base}:${context.operations.length}` : base;
}

function multicamOperation(sequenceId: string, item: Extract<TimelineItem, { kind: "clip" }>, definition: MulticamDefinition, context: SequenceContext, id: string, start: Rational, track: "storyline" | "connected"): PlanOperation | undefined {
  const clock = projectMulticamClock(context.project, definition, context.facts);
  const picture = clock.angles.find((angle) => angle.id === (item.angle ?? definition.angles.find((angle) => mediaKind(context.project.assets.get(angle.ref)?.file ?? "") !== "audio")?.id));
  const pictureAsset = picture ? context.project.assets.get(picture.assetId) : undefined;
  if (!picture || !pictureAsset) return undefined;
  const audio = item.audio === false || item.audioAngle === "off" || (track === "connected" && item.audio !== true) ? undefined : clock.angles.find((angle) => angle.id === (item.audioAngle ?? clock.audioAngle));
  const audioAsset = audio ? context.project.assets.get(audio.assetId) : undefined;
  const range = item.range ? parseRange(item.range, context.profile) : undefined;
  if (!range) return undefined;
  const editTimeMap = constantTimeMap(range, remapRate(item) ?? rational(1));
  const duration = timeMapDuration(editTimeMap);
  const shifted = (offset: Rational) => composeTimeMaps(editTimeMap, constantTimeMap({ start: sub(rational(0), offset), end: sub(max(range.end, rational(1)), offset) }));
  const timeMap = shifted(picture.offset), pictureRange = timeMapBounds(timeMap);
  const linkId = item.uid ?? `multicam:${id}`;
  const extents = clock.angles.map((angle) => {
    const duration = context.facts.assets?.[angle.assetId]?.duration;
    return duration ? add(angle.offset, parseDuration(duration)) : undefined;
  });
  const logicalSourceDuration = extents.every((extent) => extent !== undefined) ? extents.reduce<Rational>((duration, extent) => extent ? max(duration, extent) : duration, rational(0)) : undefined;
  let transcript: TranscriptDefinition | undefined;
  let captions: Caption[] = [];
  const audioMap = audio ? shifted(audio.offset) : undefined;
  const audioRange = audioMap ? timeMapBounds(audioMap) : undefined;
  if (audioAsset && audioMap && audioRange) {
    transcript = assetTranscript(audioAsset, context);
    if (transcript) {
      const { range: _range, moment: _moment, segment: _segment, ...plain } = item;
      const recorded = captionsForClip({ ...plain, ref: audioAsset.id }, transcript, audioRange, rational(0), durationOf(audioRange), context, constantTimeMap(audioRange));
      captions = recorded.flatMap((word) => sourceOccurrences(audioMap, { start: add(audioRange.start, word.start), end: add(add(audioRange.start, word.start), word.duration) }).map((occurrence) => ({ ...word, start: add(start, occurrence.start), duration: sub(occurrence.end, occurrence.start) }))).sort((a, b) => cmp(a.start, b.start));
    }
  }
  const operation = {
    id, linkId, ...(item.id ? { semanticId: item.id } : {}),
    kind: "clip", sequenceId, track, trackId: item.trackId ?? (track === "storyline" ? "storyline" : "v2"), lane: 0,
    start, duration, timeMap, editTimeMap, ...(logicalSourceDuration ? { logicalSourceDuration } : {}),
    multicam: { id: definition.id, angle: picture.id, ...(audio ? { audioAngle: audio.id } : {}) },
    source: { assetId: pictureAsset.id, file: pictureAsset.file, range: pictureRange },
    media: { video: pictureRange },
    ...(transcript ? { transcript: { path: transcript.path }, captions, text: captions.map((word) => word.text).join(" "), ...(item.captions !== undefined ? { captionsOn: item.captions } : {}) } : {}),
    ...(item.block ? { block: item.block } : {}),
    ...presentationFields(item), effects: [], origin: sourceOrigin("clip", item.element, item.id ?? item.ref, item.uid), sourceMap: item.element.range
  } satisfies PlanOperation;
  if (audioAsset && audioMap) {
    linkSound(context, operation, item, audioAsset, { start, editTimeMap, timeMap: audioMap, ...(logicalSourceDuration ? { logicalSourceDuration } : {}) }, transcript ? { transcript: { path: transcript.path }, captions } : {});
  }
  return operation;
}

// The sound a clip's picture plays from another file (a multicam's audio angle, a synced clip's
// recording): an audio operation on the clip's edit clock, sharing the picture's `linkId`.
function linkSound(
  context: SequenceContext,
  picture: PlanOperation & { linkId: string },
  item: Presentable,
  asset: AssetDefinition,
  clock: Pick<PlanOperation, "clipSpan" | "logicalSourceDuration"> & { start: Rational; editTimeMap: TimeMap; timeMap: TimeMap },
  words: Pick<PlanOperation, "transcript" | "captions">
): void {
  const range = timeMapBounds(clock.timeMap);
  context.linkedAudio.push({
    id: `${picture.id}:sound`, uid: `${item.uid ?? picture.id}:sound`, linkId: picture.linkId,
    kind: "audio", sequenceId: picture.sequenceId, track: "connected", trackId: "audio", lane: 0,
    ...clock, duration: timeMapDuration(clock.editTimeMap),
    source: { assetId: asset.id, file: asset.file, range },
    media: { audio: range },
    mix: { role: "dialogue", volume: item.gain ?? 1, ...(item.routing?.bus ? { bus: item.routing.bus } : {}), ...(item.routing?.pan !== undefined ? { pan: item.routing.pan } : {}), ...(item.routing?.channels ? { channels: item.routing.channels } : {}), ...(item.routing?.mute !== undefined ? { mute: item.routing.mute } : {}) },
    ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
    ...(item.animations ? { animations: item.animations } : {}),
    ...words,
    effects: [], origin: picture.origin, sourceMap: picture.sourceMap
  });
}

// A synced clip stays on its camera's clock. While it is heard the camera gives only its picture,
// and its recording plays at camera time + offset over as much of the clip as the recording covers.
function playRecording(context: SequenceContext, operation: PlanOperation, item: Presentable, asset: AssetDefinition): PlanOperation {
  const sound = asset.sound;
  const recording = sound && context.project.assets.get(sound.ref);
  const camera = operation.media?.audio, picture = operation.media?.video;
  if (!sound || !recording || !camera || !picture) return operation;
  const linkId = `sound:${operation.id}`;
  const synced = { ...operation, linkId, sound: { assetId: recording.id, offset: sound.offset }, media: { video: picture } } satisfies PlanOperation;

  // The stretch of the camera's clock the recording was rolling for.
  const length = optionalAssetDuration(recording.id, context.facts);
  const rolling = { start: sub(rational(0), sound.offset), end: length ? sub(length, sound.offset) : camera.end };
  const heard = { start: max(camera.start, rolling.start), end: min(camera.end, rolling.end) };
  if (cmp(heard.start, camera.start) > 0 || cmp(heard.end, camera.end) < 0) {
    context.diagnostics.push(warning("VML_SOUND_RANGE", cmp(heard.end, heard.start) > 0
      ? `Clip "${asset.id}" runs past its recording "${recording.id}": it is silent where the recording was not rolling.`
      : `Clip "${asset.id}" plays entirely outside its recording "${recording.id}", so it is silent.`, operation.sourceMap));
  }
  if (cmp(heard.end, heard.start) <= 0) return synced;

  const rate = operation.effects.find((effect) => effect.kind === "speed")?.value ?? rational(1);
  const editTimeMap = constantTimeMap(heard, rate);
  const cameraDuration = optionalAssetDuration(asset.id, context.facts);
  /** Where a second of the camera falls on the clip's clock. */
  const onClip = (second: Rational) => mul(sub(second, picture.start), rational(rate.den, rate.num));
  linkSound(context, synced, item, recording, {
    // A J cut starts the sound before the picture; a recording that started late starts it after.
    start: add(operation.start, onClip(heard.start)),
    clipSpan: { start: operation.start, duration: operation.duration, audio: { start: onClip(camera.start), end: onClip(camera.end) } },
    editTimeMap,
    timeMap: composeTimeMaps(editTimeMap, constantTimeMap({ start: sound.offset, end: add(sound.offset, max(heard.end, rational(1))) })),
    ...(cameraDuration ? { logicalSourceDuration: cameraDuration } : {})
  }, {});
  return synced;
}

function storylineOperation(sequenceId: string, item: TimelineItem, context: SequenceContext): PlanOperation | undefined {
  if (item.kind === "clip") {
    const group = context.project.multicams.get(item.ref);
    if (group) return multicamOperation(sequenceId, item, group, context, `${sequenceId}:${context.operations.length}`, context.cursor, "storyline");
    const asset = context.project.assets.get(item.ref);
    if (!asset) {
      return undefined;
    }

    const segment = segmentForClip(item, context);
    const effects = clipEffects(item, segment);
    const sourceRange = clipRange(item, asset, context, effects, segment);
    const baseDuration = sourceRange ? durationOf(sourceRange) : assetDuration(item.ref, context.facts);
    const duration = applyRate(baseDuration, effects);
    const mediaRange = sourceRange ?? { start: rational(0), end: baseDuration };
    const transcript = assetTranscript(asset, context);
    const transcriptRange = sourceRange ?? mediaRange;
    // An uncut local take has words on the page before it has authored transcript source.
    const indexed = item.audio !== false ? context.indexedCaptions.get(asset.id) : undefined;
    const captions = transcript
      ? captionsForClip(item, transcript, transcriptRange, context.cursor, duration, context)
      : indexed ? playCaptions(item, recordedInRange(indexed, transcriptRange), transcriptRange, context.cursor, duration, context) : undefined;
    const uid = item.uid;
    const semanticId = item.id ?? segment?.id;
    const presentable = segment ? { ...segment, ...item, uid } : item;
    const captionsOn = item.captions ?? segment?.captions;
    return playRecording(context, {
      id: segment ? transcriptLineOperationId(sequenceId, item.id ?? segment.id, context) : `${sequenceId}:${context.operations.length}`,
      ...(semanticId !== undefined ? { semanticId } : {}),
      kind: "clip",
      sequenceId,
      track: "storyline",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "storyline" }),
      lane: 0,
      start: context.cursor,
      duration,
      source: sourceRange
        ? { assetId: asset.id, file: asset.file, range: sourceRange }
        : { assetId: asset.id, file: asset.file },
      ...(transcript || captions?.length
        ? {
            ...(transcript ? { transcript: { path: transcript.path, ...(item.segment !== undefined ? { segment: item.segment } : {}) } } : {}),
            text: (captions ?? []).map((caption) => caption.text).join(" "),
            captions: captions ?? [],
            ...(captionsOn !== undefined ? { captionsOn } : {})
          }
        : {}),
      ...(item.block !== undefined ? { block: item.block } : {}),
      media: item.audio === false || (!asset.sound && context.facts.assets?.[asset.id]?.hasAudio === false) ? { video: mediaRange } : mediaRegions(mediaRange, effects),
      ...presentationFields(presentable),
      effects,
      origin: sourceOrigin("clip", item.element, item.id ?? item.segment ?? item.ref, uid),
      sourceMap: item.element.range
    }, presentable, asset);
  }

  if (item.kind === "draft") {
    return {
      id: `${sequenceId}:${context.operations.length}`,
      kind: "draft",
      ...(item.uid ? { uid: item.uid } : {}),
      sequenceId,
      track: "storyline",
      trackId: "storyline",
      lane: 0,
      start: context.cursor,
      // What was written takes the time it takes to say; with no words, the time of what it shows.
      duration: item.duration
        ? parseDuration(item.duration, context.profile)
        : wordCount(item.text) > 0
          ? spokenDuration(item.text, context.facts)
          : ((item.block !== undefined ? context.hung.get(item.block) : undefined) ?? rational(0)),
      text: item.text,
      ...(item.block !== undefined ? { block: item.block } : {}),
      effects: [],
      origin: sourceOrigin("draft", item.element, item.block, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "gap") {
    return {
      id: `${sequenceId}:${context.operations.length}`,
      kind: "gap",
      ...(item.uid ? { uid: item.uid } : {}),
      sequenceId,
      track: "storyline",
      trackId: "storyline",
      lane: 0,
      start: context.cursor,
      duration: parseDuration(item.duration, context.profile),
      effects: [],
      origin: sourceOrigin("gap", item.element, undefined, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "title") {
    return {
      id: `${sequenceId}:${context.operations.length}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      kind: "title",
      sequenceId,
      track: "storyline",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "storyline" }),
      lane: 0,
      start: context.cursor,
      duration: item.duration ? parseDuration(item.duration, context.profile) : rational(3),
      text: item.text,
      ...presentationFields(item),
      effects: compileClasses("Title", item.className, item.element.range).effects,
      origin: sourceOrigin("title", item.element, item.id, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "text") {
    return {
      id: `${sequenceId}:${context.operations.length}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      kind: "text",
      sequenceId,
      track: "storyline",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "graphics" }),
      lane: 0,
      start: context.cursor,
      duration: item.duration ? parseDuration(item.duration, context.profile) : rational(3),
      text: item.text,
      ...presentationFields(item),
      effects: compileClasses("Title", item.className, item.element.range).effects,
      origin: sourceOrigin("text", item.element, item.id, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "image") {
    const asset = context.project.assets.get(item.ref);
    if (!asset) {
      return undefined;
    }
    const effects = compileClasses("Clip", item.className, item.element.range).effects;
    const sourceRange = item.range ? parseRange(item.range, context.profile) : undefined;
    const duration = item.duration ? parseDuration(item.duration, context.profile) : sourceRange ? durationOf(sourceRange) : rational(3);
    return {
      id: `${sequenceId}:${context.operations.length}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      kind: "image",
      sequenceId,
      track: "storyline",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "storyline" }),
      lane: 0,
      start: context.cursor,
      duration,
      source: sourceRange ? { assetId: asset.id, file: asset.file, range: sourceRange } : { assetId: asset.id, file: asset.file },
      media: { video: sourceRange ?? { start: rational(0), end: duration } },
      ...presentationFields(item),
      effects,
      origin: sourceOrigin("image", item.element, item.id ?? item.ref, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "shape") {
    return {
      id: `${sequenceId}:${context.operations.length}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      kind: "shape",
      sequenceId,
      track: "storyline",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "graphics" }),
      lane: 0,
      start: context.cursor,
      duration: item.duration ? parseDuration(item.duration, context.profile) : rational(3),
      shape: item.shape,
      ...presentationFields(item),
      effects: compileClasses("Title", item.className, item.element.range).effects,
      origin: sourceOrigin("shape", item.element, item.id, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "component") {
    return {
      id: `${sequenceId}:${context.operations.length}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      kind: "component",
      sequenceId,
      track: "storyline",
      ...(item.block !== undefined ? { block: item.block } : {}),
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "storyline" }),
      lane: 0,
      start: context.cursor,
      duration: item.duration ? parseDuration(item.duration, context.profile) : rational(3),
      component: componentOf(item, context),
      ...presentationFields(item),
      effects: [],
      origin: sourceOrigin("component", item.element, item.id ?? item.name, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "sequence") {
    const sequence = context.project.sequenceByPath.get(item.refPath);
    if (!sequence) {
      return undefined;
    }

    const child = context.compileSequence(sequence);
    requireSharedProfile(child, context, item.element.range);
    if (item.visualEffects?.length) requireFootageOnly(item.refName, child, context, item.element.range);
    const range = item.range ? parseRange(item.range, child.profile ?? context.profile) : { start: rational(0), end: child.duration };
    if (cmp(range.start, rational(0)) < 0 || cmp(range.end, child.duration) > 0) context.diagnostics.push(error("VML_SEQUENCE_RANGE", "Nested instance range must stay inside its child sequence.", item.element.range));
    const timeMap = constantTimeMap(range, item.speed ? parsePlaybackRate(item.speed) : rational(1));
    return {
      id: `${sequenceId}:${context.operations.length}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      kind: "sequence",
      sequenceId,
      track: "storyline",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "storyline" }),
      lane: 0,
      start: context.cursor,
      duration: timeMapDuration(timeMap),
      timeMap,
      refSequenceId: child.id,
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      ...presentationFields(item),
      effects: [],
      origin: sourceOrigin("sequence", item.element, item.refName, item.uid),
      sourceMap: item.element.range
    };
  }

  return undefined;
}

const DEFAULT_WORDS_PER_MINUTE = 140;
// Fewer recorded words than this say too little about how fast the creator speaks.
const MIN_WORDS_FOR_PACE = 50;
// A longer wait between two words is a pause between attempts, not part of the delivery.
const LONGEST_SPOKEN_STEP_SECONDS = 1.5;

// How long a draft will take to say: at the pace of the footage already recorded, or at
// an ordinary speaking pace while there is none.
function spokenDuration(text: string, facts: HostFacts): Rational {
  let words = 0;
  let seconds = 0;
  for (const transcript of Object.values(facts.transcripts ?? {})) {
    for (const [index, word] of transcript.words.entries()) {
      const next = transcript.words[index + 1];
      const step = toNumber(next ? sub(next.start, word.start) : sub(word.end, word.start));
      words += 1;
      seconds += Math.min(Math.max(step, 0), LONGEST_SPOKEN_STEP_SECONDS);
    }
  }
  const wordsPerSecond = words >= MIN_WORDS_FOR_PACE && seconds > 0 ? words / seconds : DEFAULT_WORDS_PER_MINUTE / 60;
  return secondsToRational(wordCount(text) / wordsPerSecond);
}

/**
 * Beats, connected items and anchored sound, each resolved once what it hangs on is: a beat can
 * follow a connected item, a connected item hang on a beat, in any order they are written. An item
 * with an id is an anchor once placed, and so are the moments of the footage it plays. Items keep
 * the order they are written in for their ids and their stacking.
 */
function resolveAnchored(sequence: SequenceDefinition, context: SequenceContext): { connected: PlanOperation[]; audio: PlanOperation[] } {
  // Each entry with the anchors it becomes once placed and the one it hangs on.
  type Pending = { names: string[]; need: string | undefined; element: VmlElement } & (
    | { kind: "beat"; beat: BeatDefinition }
    | { kind: "connected"; item: TimelineItem; index: number }
    | { kind: "audio"; track: AudioDefinition; index: number }
  );
  const anchors = placedAnchors(sequence, context.project);
  const pending: Pending[] = [
    ...sequence.beats.map((beat): Pending => ({ kind: "beat", beat, names: [beat.id], need: beat.after ?? beat.on, element: beat.element })),
    ...sequence.connected.map((item, index): Pending => ({ kind: "connected", item, index, names: anchors.get(item.element) ?? [], need: "on" in item ? item.on : undefined, element: item.element })),
    ...sequence.audio.map((track, index): Pending => ({ kind: "audio", track, index, names: anchors.get(track.element) ?? [], need: track.on, element: track.element }))
  ];
  const connected: Array<PlanOperation | undefined> = [];
  const audio: Array<PlanOperation | undefined> = [];
  const place = (entry: Pending): void => {
    if (entry.kind === "beat") {
      if (!appendBeatHook(sequence.id, entry.beat, context)) entry.names.forEach((name) => context.unplaced.add(name));
      return;
    }
    const op = entry.kind === "connected" ? connectedOperation(sequence.id, entry.item, context, entry.index) : audioOperation(sequence.id, entry.track, context, entry.index);
    if (entry.kind === "connected") connected[entry.index] = op;
    else audio[entry.index] = op;
    const id = entry.names[0];
    if (!op) entry.names.forEach((name) => context.unplaced.add(name));
    else if (id !== undefined) {
      const footage = entry.kind === "audio" ? entry.track.ref : entry.item.kind === "clip" ? entry.item.ref : undefined;
      const names = new Set(entry.names);
      context.hooks.push(...itemHooks({ id, text: footage ?? "", source: entry.element.range }, op, footage !== undefined ? footageMoments(footage, context) : [], sequence.id).filter((hook) => names.has(hook.id)));
    }
  };
  let left = pending;
  while (left.length > 0) {
    const waiting = new Set(left.flatMap((entry) => entry.names));
    const ready = new Set(left.filter((entry) => entry.need === undefined || !waiting.has(entry.need)));
    if (ready.size === 0) break;
    left.filter((entry) => ready.has(entry)).forEach(place);
    left = left.filter((entry) => !ready.has(entry));
  }
  for (const entry of left) {
    context.diagnostics.push(error("VML_ANCHOR_CYCLE", `"${entry.need ?? ""}" is not placed until this item is: they hang on each other.`, entry.element.range));
  }
  return { connected: connected.filter((op): op is PlanOperation => op !== undefined), audio: audio.filter((op): op is PlanOperation => op !== undefined) };
}

// A hook by its name. A name the sequence gives an anchor of its own is that anchor's, as it was
// before subcomps lent names. Two subcomps lending one name make it ambiguous: the placement's id
// names which one, as `id.name`. A known name (the check vouches for every name) that nothing here
// plays is hidden by a trim, unless what it names failed to place.
function findHook(context: SequenceContext, name: string, source: SourceRange): import("./types.js").TimelineHook | undefined {
  const named = context.hooks.filter((candidate) => candidate.id === name);
  const own = named.filter((candidate) => !context.lent.has(candidate));
  const matches = own.length > 0 ? own : named;
  if (matches.length > 1) {
    context.diagnostics.push(error("VML_AMBIGUOUS_HOOK", `"${name}" names more than one anchor here; name the subcomp's placement as "id.${name}".`, source));
    return undefined;
  }
  if (matches.length === 0 && !context.unplaced.has(name)) context.diagnostics.push(error("VML_ANCHOR_UNAVAILABLE", `"${name}" does not play here: a trim hides it, or it takes no time.`, source));
  return matches[0];
}

// Places a beat as a hook; false when it can't be, for a reason already reported.
function appendBeatHook(sequenceId: string, beat: BeatDefinition, context: SequenceContext): boolean {
  let range: TimeRange | undefined;
  if (beat.at !== undefined) {
    const at = parseDuration(beat.at);
    range = { start: at, end: at };
  } else if (beat.after !== undefined) {
    const reference = findHook(context, beat.after, beat.element.range);
    if (!reference) {
      return false;
    }
    range = { start: reference.range.end, end: reference.range.end };
  } else if (beat.on !== undefined) {
    const reference = findHook(context, beat.on, beat.element.range);
    if (!reference) {
      return false;
    }
    range = reference.range;
    // A phrase spoken during the hook: the beat spans the words that say it.
    if (beat.word !== undefined) {
      // The phrase starts during the hook and may run on past it.
      const said = saidWords({ operations: [...spokenIn(context), ...context.linkedAudio] }, context.project.assets, context.facts)
        .map((word) => word.caption)
        .filter((word) => cmp(word.start, reference.range.start) >= 0 && cmp(word.start, context.cursor) < 0);
      range = phraseSpan(said, reference.range.end, beat.word, beat.occurrence ?? 1);
      if (!range) {
        const heard = said.filter((word) => cmp(word.start, reference.range.end) < 0);
        const nearest = nearestSaid(heard, beat.word);
        const times = nearest === undefined ? "No words are known there."
          : findPhrase(heard, beat.word) ? `It is said there fewer than ${beat.occurrence} times.` : `The nearest said there is "${nearest}".`;
        context.diagnostics.push(error("VML_BEAT_WORD", `"${beat.word}" is not said during "${beat.on}". ${times}`, beat.element.range));
        return false;
      }
    }
  }

  if (range === undefined) {
    return false;
  }

  if (beat.offset !== undefined) {
    const offset = parseDuration(beat.offset);
    range = { start: add(range.start, offset), end: add(range.end, offset) };
  }

  context.hooks.push({
    id: beat.id,
    sequenceId,
    segmentId: beat.id,
    range,
    text: beat.word ?? "",
    source: beat.element.range,
    ...(beat.export ? { exported: true } : {})
  });
  return true;
}

// What the storyline says, with each subcomp on it telling its narrative in place.
function spokenIn(context: SequenceContext): PlanOperation[] {
  context.spoken ??= context.operations.flatMap((operation) =>
    operation.kind === "sequence" && operation.track === "storyline" && operation.enabled !== false && operation.refSequenceId !== undefined && operation.timeMap !== undefined
      ? context.told({ ...operation, refSequenceId: operation.refSequenceId, timeMap: operation.timeMap })
      : [operation]
  );
  return context.spoken;
}

// Overlays inherit the duration of the hook they hang on. An authored instant (a Beat)
// has a zero-width range, so fall back to the natural overlay default in that case.
// Time-remap is editorial intent (slow/fast/reverse). The author names the rate; the
// renderer time-stretches. Speed changes how long the source occupies the timeline:
// a 2s clip at half speed plays for 4s. Reverse changes direction, not duration.
function remapEffects(item: Extract<TimelineItem, { kind: "clip" }>): Effect[] {
  const effects: Effect[] = [];
  const rate = remapRate(item);
  if (rate && cmp(rate, rational(1)) !== 0) {
    effects.push({ kind: "speed", value: rate });
  }
  if (item.playback === "reverse") {
    effects.push({ kind: "reverse" });
  }
  return effects;
}

function remapRate(item: Extract<TimelineItem, { kind: "clip" }>): Rational | undefined {
  if (item.speed !== undefined) {
    return parsePlaybackRate(item.speed);
  }
  if (item.playback === "slow") {
    return rational(1, 2);
  }
  if (item.playback === "fast") {
    return rational(2);
  }
  return undefined;
}

function applyRate(duration: Rational, effects: Effect[]): Rational {
  const rate = effects.find((effect) => effect.kind === "speed")?.value;
  return rate ? mul(duration, rational(rate.den, rate.num)) : duration;
}

function overlayDuration(duration: string | undefined, hookRange: TimeRange): Rational {
  if (duration) {
    return parseDuration(duration);
  }
  const span = durationOf(hookRange);
  return cmp(span, rational(0)) > 0 ? span : rational(3);
}

function inheritsHookDuration(duration: string | undefined, hookRange: TimeRange): boolean {
  return duration === undefined && cmp(durationOf(hookRange), rational(0)) > 0;
}

// Audio is authored intent (a music bed, an sfx accent), not a j/l-cut byproduct. The
// author names a role; the compiler derives the mix from role/level + host policy. A bed
// with no `on` spans the sequence; an anchored track hangs off a hook like any overlay.
function audioOperation(sequenceId: string, track: AudioDefinition, context: SequenceContext, index: number): PlanOperation | undefined {
  const asset = context.project.assets.get(track.ref);
  if (!asset) {
    return undefined;
  }

  const sourceRange = track.range ? parseRange(track.range, context.profile) : undefined;

  let start = rational(0);
  let anchorId: string | undefined;
  let duration: Rational;
  if (track.on !== undefined) {
    const hook = findHook(context, track.on, track.element.range);
    if (!hook) {
      return undefined;
    }
    anchorId = anchorIdOf(hook, context, sequenceId);
    start = add(hook.range.start, track.offset ? parseDuration(track.offset, context.profile) : rational(0));
    duration = sourceRange ? durationOf(sourceRange) : assetDuration(track.ref, context.facts);
  } else {
    start = track.offset ? parseDuration(track.offset, context.profile) : rational(0);
    duration = sourceRange ? durationOf(sourceRange) : max(rational(0), sub(context.cursor, start));
  }

  const audioRange = sourceRange ?? { start: rational(0), end: duration };

  return {
    id: `${sequenceId}:audio:${index}`,
    ...(track.uid !== undefined ? { uid: track.uid } : {}),
    ...(track.id !== undefined ? { semanticId: track.id } : {}),
    ...(track.enabled !== undefined ? { enabled: track.enabled } : {}),
    kind: "audio",
    sequenceId,
    track: "connected",
    trackId: track.role === "music" ? "music" : "audio",
    lane: 0,
    ...(anchorId !== undefined && track.on !== undefined ? { anchorId, anchorHook: track.on } : {}),
    start,
    duration,
    source: sourceRange
      ? { assetId: asset.id, file: asset.file, range: sourceRange }
      : { assetId: asset.id, file: asset.file },
    media: { audio: audioRange },
    mix: audioMix(track, context.profile),
    effects: [],
    origin: sourceOrigin("audio", track.element, track.id ?? track.ref, track.uid),
    sourceMap: track.element.range
  };
}

function audioMix(track: AudioDefinition, profile: VideoProfile): AudioMix {
  return {
    role: track.role,
    volume: track.gain ?? (track.role === "sfx" ? SFX_VOLUME : MUSIC_VOLUME),
    ...(track.gain !== undefined ? { gain: track.gain } : {}),
    ...(track.routing?.bus ? { bus: track.routing.bus } : {}),
    ...(track.routing?.pan !== undefined ? { pan: track.routing.pan } : {}),
    ...(track.routing?.mute !== undefined ? { mute: track.routing.mute } : {}),
    ...(track.routing?.channels ? { channels: track.routing.channels } : {}),
    ...(track.animations ? { automation: track.animations } : {}),
    ...(track.autoLevel ? { autoLevel: track.autoLevel } : {}),
    ...(track.under !== undefined ? { duck: true, duckUnder: track.under } : {}),
    ...(track.fadeIn ? { fadeIn: parseDuration(track.fadeIn, profile) } : {}),
    ...(track.fadeOut ? { fadeOut: parseDuration(track.fadeOut, profile) } : {})
  };
}

// Default linear gains relative to the source file. Library SFX and music are mastered about
// as loud as dialogue, so an effect sits ~14 dB under speech and music ~20 dB under.
const SFX_VOLUME = 0.2;
const MUSIC_VOLUME = 0.1;

function connectedOperation(sequenceId: string, item: TimelineItem, context: SequenceContext, index: number): PlanOperation | undefined {
  if (item.kind === "adjustment" && !item.on) {
    return wholeSequenceAdjustment(sequenceId, item, context, index);
  }
  if (!("on" in item) || !item.on) {
    return undefined;
  }

  const hook = findHook(context, item.on, item.element.range);
  if (!hook) {
    return undefined;
  }

  const anchorId = anchorIdOf(hook, context, sequenceId);
  const start = add(hook.range.start, item.offset ? parseDuration(item.offset, context.profile) : rational(0));

  if (item.kind === "clip") {
    const group = context.project.multicams.get(item.ref);
    if (group) {
      const op = multicamOperation(sequenceId, item, group, context, `${sequenceId}:connected:${index}`, start, "connected");
      if (op) { op.anchorId = anchorId; op.anchorHook = hook.id; }
      return op;
    }
    const asset = context.project.assets.get(item.ref);
    if (!asset) {
      return undefined;
    }

    const segment = segmentForClip(item, context);
    const effects = clipEffects(item, segment);
    const sourceRange = clipRange(item, asset, context, effects, segment);
    const baseDuration = sourceRange ? durationOf(sourceRange) : durationOf(hook.range);
    const duration = applyRate(baseDuration, effects);
    const durationFromAnchor = sourceRange === undefined;
    const mediaRange = sourceRange ?? { start: rational(0), end: baseDuration };
    const transcript = assetTranscript(asset, context);
    const uid = item.uid;
    const semanticId = item.id ?? segment?.id;
    const presentable = segment ? { ...segment, ...item, uid } : item;
    return playRecording(context, {
      id: `${sequenceId}:connected:${index}`,
      ...(semanticId !== undefined ? { semanticId } : {}),
      kind: "clip",
      sequenceId,
      track: "connected",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "v2" }),
      lane: 0,
      anchorId,
      anchorHook: hook.id,
      ...(durationFromAnchor ? { durationFromAnchor: true } : {}),
      start,
      duration,
      source: sourceRange
        ? { assetId: asset.id, file: asset.file, range: sourceRange }
        : { assetId: asset.id, file: asset.file },
      ...(transcript
        ? {
            transcript: {
              path: transcript.path,
              ...(item.segment !== undefined ? { segment: item.segment } : {})
            }
          }
        : {}),
      // B-roll is silent by default: footage plays its own audio only when asked. A sound
      // file is its audio, so it plays unless turned off.
      media: (asset.sound || context.facts.assets?.[asset.id]?.hasAudio !== false) && (item.audio ?? mediaKind(asset.file) === "audio") ? mediaRegions(mediaRange, effects) : { video: mediaRange },
      ...presentationFields(presentable),
      effects,
      origin: sourceOrigin("clip", item.element, item.id ?? item.segment ?? item.ref, uid),
      sourceMap: item.element.range
    }, presentable, asset);
  }

  if (item.kind === "title") {
    const durationFromAnchor = inheritsHookDuration(item.duration, hook.range);
    return {
      id: `${sequenceId}:connected:${index}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      kind: "title",
      sequenceId,
      track: "connected",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "graphics" }),
      lane: 0,
      anchorId,
      anchorHook: hook.id,
      ...(durationFromAnchor ? { durationFromAnchor: true } : {}),
      start,
      duration: overlayDuration(item.duration, hook.range),
      text: item.text,
      ...presentationFields(item),
      effects: compileClasses("Title", item.className, item.element.range).effects,
      origin: sourceOrigin("title", item.element, item.id, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "text") {
    const durationFromAnchor = inheritsHookDuration(item.duration, hook.range);
    return {
      id: `${sequenceId}:connected:${index}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      kind: "text",
      sequenceId,
      track: "connected",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "graphics" }),
      lane: 0,
      anchorId,
      anchorHook: hook.id,
      ...(durationFromAnchor ? { durationFromAnchor: true } : {}),
      start,
      duration: overlayDuration(item.duration, hook.range),
      text: item.text,
      ...presentationFields(item),
      effects: compileClasses("Title", item.className, item.element.range).effects,
      origin: sourceOrigin("text", item.element, item.id, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "image") {
    const asset = context.project.assets.get(item.ref);
    if (!asset) {
      return undefined;
    }
    const effects = compileClasses("Clip", item.className, item.element.range).effects;
    const sourceRange = item.range ? parseRange(item.range, context.profile) : undefined;
    const baseDuration = sourceRange ? durationOf(sourceRange) : durationOf(hook.range);
    const duration = item.duration ? parseDuration(item.duration, context.profile) : baseDuration;
    const durationFromAnchor = item.duration === undefined && sourceRange === undefined;
    return {
      id: `${sequenceId}:connected:${index}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      kind: "image",
      sequenceId,
      track: "connected",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "v2" }),
      lane: 0,
      anchorId,
      anchorHook: hook.id,
      ...(durationFromAnchor ? { durationFromAnchor: true } : {}),
      start,
      duration,
      source: sourceRange ? { assetId: asset.id, file: asset.file, range: sourceRange } : { assetId: asset.id, file: asset.file },
      media: { video: sourceRange ?? { start: rational(0), end: baseDuration } },
      ...presentationFields(item),
      effects,
      origin: sourceOrigin("image", item.element, item.id ?? item.ref, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "adjustment") {
    const durationFromAnchor = inheritsHookDuration(item.duration, hook.range);
    return {
      id: `${sequenceId}:connected:${index}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      kind: "adjustment",
      sequenceId,
      track: "connected",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "v2" }),
      lane: 0,
      anchorId,
      anchorHook: hook.id,
      ...(durationFromAnchor ? { durationFromAnchor: true } : {}),
      start,
      duration: overlayDuration(item.duration, hook.range),
      ...presentationFields(item),
      effects: [],
      origin: sourceOrigin("adjustment", item.element, item.id, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "shape") {
    const durationFromAnchor = inheritsHookDuration(item.duration, hook.range);
    return {
      id: `${sequenceId}:connected:${index}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      kind: "shape",
      sequenceId,
      track: "connected",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "graphics" }),
      lane: 0,
      anchorId,
      anchorHook: hook.id,
      ...(durationFromAnchor ? { durationFromAnchor: true } : {}),
      start,
      duration: overlayDuration(item.duration, hook.range),
      shape: item.shape,
      ...presentationFields(item),
      effects: compileClasses("Title", item.className, item.element.range).effects,
      origin: sourceOrigin("shape", item.element, item.id, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "component") {
    const durationFromAnchor = inheritsHookDuration(item.duration, hook.range);
    return {
      id: `${sequenceId}:connected:${index}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      kind: "component",
      sequenceId,
      track: "connected",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "graphics" }),
      lane: 0,
      anchorId,
      anchorHook: hook.id,
      ...(durationFromAnchor ? { durationFromAnchor: true } : {}),
      start,
      duration: overlayDuration(item.duration, hook.range),
      component: componentOf(item, context),
      ...presentationFields(item),
      effects: [],
      origin: sourceOrigin("component", item.element, item.id ?? item.name, item.uid),
      sourceMap: item.element.range
    };
  }

  if (item.kind === "sequence") {
    const sequence = context.project.sequenceByPath.get(item.refPath);
    if (!sequence) {
      return undefined;
    }

    const child = context.compileSequence(sequence);
    requireSharedProfile(child, context, item.element.range);
    if (item.visualEffects?.length) requireFootageOnly(item.refName, child, context, item.element.range);
    const range = item.range ? parseRange(item.range, child.profile ?? context.profile) : { start: rational(0), end: child.duration };
    if (cmp(range.start, rational(0)) < 0 || cmp(range.end, child.duration) > 0) context.diagnostics.push(error("VML_SEQUENCE_RANGE", "Nested instance range must stay inside its child sequence.", item.element.range));
    const timeMap = constantTimeMap(range, item.speed ? parsePlaybackRate(item.speed) : rational(1));
    return {
      id: `${sequenceId}:connected:${index}`,
      ...(item.uid !== undefined ? { uid: item.uid } : {}),
      kind: "sequence",
      sequenceId,
      track: "connected",
      ...(item.trackId ? { trackId: item.trackId } : { trackId: "v2" }),
      lane: 0,
      anchorId,
      anchorHook: hook.id,
      start,
      duration: timeMapDuration(timeMap),
      timeMap,
      refSequenceId: child.id,
      ...(item.id !== undefined ? { semanticId: item.id } : {}),
      ...presentationFields(item),
      effects: [],
      origin: sourceOrigin("sequence", item.element, item.refName, item.uid),
      sourceMap: item.element.range
    };
  }

  return undefined;
}

// An adjustment with no `on` processes its sequence as a bed sounds over it: from its offset to
// the storyline's end, so it follows the cut as it grows or shrinks.
function wholeSequenceAdjustment(sequenceId: string, item: Extract<TimelineItem, { kind: "adjustment" }>, context: SequenceContext, index: number): PlanOperation {
  const start = item.offset ? parseDuration(item.offset, context.profile) : rational(0);
  return {
    id: `${sequenceId}:connected:${index}`,
    ...(item.uid !== undefined ? { uid: item.uid } : {}),
    ...(item.id !== undefined ? { semanticId: item.id } : {}),
    kind: "adjustment",
    sequenceId,
    track: "connected",
    ...(item.trackId ? { trackId: item.trackId } : { trackId: "v2" }),
    lane: 0,
    start,
    duration: item.duration ? parseDuration(item.duration, context.profile) : max(rational(0), sub(context.cursor, start)),
    ...presentationFields(item),
    effects: [],
    origin: sourceOrigin("adjustment", item.element, item.id, item.uid),
    sourceMap: item.element.range
  };
}

function assignConnectedLanes(ops: PlanOperation[], profile: VideoProfile): void {
  // Audio-only items pack on their own rows below the storyline. The sound a clip plays from another
  // file packs after the rest, so it never moves an authored track off its row.
  const visual = ops.filter((operation) => !isAudioOnlyConnected(operation));
  const audio = ops.filter(isAudioOnlyConnected);
  const packed = [
    ...packLanes(visual.map((operation) => laneSpan(operation, profile, connectedLayerPriority(operation)))),
    ...packLanes(audio.map((operation) => laneSpan(operation, profile, operation.linkId ? 2 : 1)))
  ];
  for (const { span, lane } of packed) span.operation.lane = lane;
}

function laneSpan(operation: PlanOperation, profile: VideoProfile, priority: number): LaneSpan & { operation: PlanOperation } {
  return {
    operation,
    id: operation.id,
    startFrame: toFrames(operation.start, profile),
    endFrame: toFrames(add(operation.start, operation.duration), profile),
    priority,
    ...(operation.stackOrder !== undefined ? { stackOrder: operation.stackOrder } : {})
  };
}

function sequenceTracks(authored: TrackDefinition[], operations: PlanOperation[]): TrackDefinition[] {
  const tracks = new Map<string, TrackDefinition>();
  for (const track of defaultTracks()) {
    tracks.set(track.id, track);
  }
  for (const track of authored) {
    tracks.set(track.id, track);
  }
  for (const operation of operations) {
    const id = operation.trackId ?? (operation.kind === "audio" ? "audio" : operation.track === "storyline" ? "storyline" : "v2");
    if (!tracks.has(id)) {
      tracks.set(id, {
        id,
        role: id === "audio" || id === "music" ? "audio" : id === "captions" ? "captions" : id === "graphics" ? "graphics" : id === "storyline" ? "storyline" : "video"
      });
    }
  }
  return [...tracks.values()];
}

function defaultTracks(): TrackDefinition[] {
  return [
    { id: "audio", role: "audio", name: "Audio" },
    { id: "music", role: "audio", name: "Music" },
    { id: "storyline", role: "storyline", name: "Storyline" },
    { id: "v2", role: "video", name: "Visuals" },
    { id: "graphics", role: "graphics", name: "Graphics" },
    { id: "captions", role: "captions", name: "Captions" }
  ];
}

function mediaRegions(range: TimeRange, effects: Effect[]): { video: TimeRange; audio: TimeRange } {
  const jcut = effects.find((effect) => effect.kind === "jcut")?.value ?? rational(0);
  const lcut = effects.find((effect) => effect.kind === "lcut")?.value ?? rational(0);

  return {
    video: range,
    audio: {
      start: max(rational(0), sub(range.start, jcut)),
      end: add(range.end, lcut)
    }
  };
}

function assetTranscript(asset: AssetDefinition, context: SequenceContext): TranscriptDefinition | undefined {
  return asset.transcript ? context.project.transcripts.get(asset.transcript) : undefined;
}

function segmentForClip(item: Extract<TimelineItem, { kind: "clip" }>, context: SequenceContext): SegmentDefinition | undefined {
  if (!item.segment) {
    return undefined;
  }

  const asset = context.project.assets.get(item.ref);
  const transcript = asset ? assetTranscript(asset, context) : undefined;
  return transcript?.segments.find((segment) => segment.id === item.segment);
}

function clipEffects(item: Extract<TimelineItem, { kind: "clip" }>, segment: SegmentDefinition | undefined): Effect[] {
  const className = segment ? [segment.className, item.className].filter(Boolean).join(" ") || undefined : item.className;
  const edit = item.edit ?? segment?.edit;
  return [
    ...compileClasses(segment ? "Segment" : "Clip", className, item.element.range).effects,
    ...(edit !== undefined ? [{ kind: "edit" as const, prompt: edit }] : []),
    ...remapEffects(item)
  ];
}

function clipRange(
  item: Extract<TimelineItem, { kind: "clip" }>,
  asset: AssetDefinition,
  context: SequenceContext,
  effects: Effect[],
  segment: SegmentDefinition | undefined
): TimeRange | undefined {
  if (item.range) {
    return paddedRange(parseRange(item.range, context.profile), effects, optionalAssetDuration(asset.id, context.facts));
  }

  if (segment) {
    const transcript = assetTranscript(asset, context);
    if (transcript) {
      const match = transcriptCaptionTrack(transcript, context.facts, context.transcriptCaptionTracks).matches.get(segment.id);
      if (match) {
        return paddedRange(refineCutRange(match, context.facts.assets?.[asset.id]?.silences), effects, optionalAssetDuration(asset.id, context.facts));
      }
    }
  }

  const momentRange = item.moment ? rangeForMoment(asset, item.moment) : undefined;
  return momentRange ? paddedRange(momentRange, effects, optionalAssetDuration(asset.id, context.facts)) : undefined;
}

function rangeForMoment(asset: AssetDefinition, momentId: string): TimeRange | undefined {
  const moment = asset.moments.find((candidate) => candidate.id === momentId);
  return moment?.range !== undefined ? parseRange(moment.range) : undefined;
}

function paddedRange(range: TimeRange, effects: Effect[], assetDurationLimit: Rational | undefined): TimeRange {
  const padding = effects.find((effect) => effect.kind === "padding")?.value;
  if (!padding) {
    return range;
  }

  return {
    start: max(rational(0), sub(range.start, padding)),
    end: assetDurationLimit ? min(assetDurationLimit, add(range.end, padding)) : add(range.end, padding)
  };
}

interface SegmentMatch {
  range: TimeRange;
  words: TranscriptWord[];
  /** End of the transcript word just before the match (cut-snap boundary). */
  prevWordEnd?: Rational;
  /** Start of the transcript word just after the match (cut-snap boundary). */
  nextWordStart?: Rational;
}

interface SourceCaption {
  text: string;
  sourceStart: Rational;
  duration: Rational;
  corrected?: true;
  /** Absent on a word no <Segment> lifts: it maps to whichever clip plays it. */
  sourceMap?: SourceRange;
}

interface TranscriptCaptionTrack {
  matches: Map<string, SegmentMatch>;
  /** The words lifted into segments, worded as each segment corrects them. */
  captions: SourceCaption[];
  /** Every recorded word by its midpoint, in order: a segment's captions where one lifts it, the word as recorded elsewhere. */
  recorded: Array<{ midpoint: Rational; caption: SourceCaption }>;
}

function transcriptCaptionTrack(transcript: TranscriptDefinition, facts: HostFacts, cache: Map<string, TranscriptCaptionTrack>): TranscriptCaptionTrack {
  const cached = cache.get(transcript.path);
  if (cached) {
    return cached;
  }

  assertTranscriptCoversFacts(transcript, facts);
  const matches = segmentMatches(transcript, facts);
  const captions = transcript.segments.flatMap((segment) => {
    const match = matches.get(segment.id);
    if (!match) {
      return [];
    }

    return segmentCaptions(segment.captionText ?? segment.text, match, match.range.start, segment.element.range).map((caption) => ({
      text: caption.text,
      sourceStart: caption.start,
      duration: caption.duration,
      sourceMap: caption.sourceMap,
      ...(caption.corrected ? { corrected: true as const } : {})
    }));
  });
  const lifted = new Set([...matches.values()].flatMap((match) => match.words));
  const recorded = recordedCaptions((transcriptFactsFor(transcript.path, facts)?.words ?? []).filter((word) => !lifted.has(word)), captions);
  const track = { matches, captions, recorded };
  cache.set(transcript.path, track);
  return track;
}

function recordedCaptions(words: TranscriptWord[], captions: SourceCaption[] = []): TranscriptCaptionTrack["recorded"] {
  return [
    ...captions,
    ...words
      .filter((word) => normalizeWord(word.text).length > 0)
      .map((word) => ({ text: word.text, sourceStart: word.start, duration: sub(word.end, word.start) }))
  ]
    .map((caption) => ({ midpoint: midpointOf(caption.sourceStart, caption.duration), caption }))
    // Words whose timings overlap can share a midpoint; the one that starts first was said first.
    .sort((left, right) => cmp(left.midpoint, right.midpoint) || cmp(left.caption.sourceStart, right.caption.sourceStart));
}

/**
 * Which recorded words a source range plays: the ones whose midpoint it holds, start
 * inclusive and end exclusive, so two ranges that meet never both claim a word.
 */
export function transcriptWordsInRange<Word extends Pick<TranscriptWord, "start" | "end">>(words: readonly Word[], range: TimeRange): Word[] {
  return words.filter((word) => holdsMidpoint(range, word.start, sub(word.end, word.start)));
}

/**
 * The words a segment of `document` shows, split about the `range` of the recording a clip of it plays: those the clip
 * leaves out before it, those it says and those it leaves out after it, in the order they were said. `wording` words the
 * segment so instead of as it is.
 */
export function segmentWordsAbout(document: TranscriptDocument, segmentId: string, range: TimeRange, facts: HostFacts, wording?: string): { before: string[]; within: string[]; after: string[] } {
  const transcript = parseTranscriptDocument(document, []);
  const segment = transcript.segments.find((candidate) => candidate.id === segmentId);
  const match = segmentMatches(transcript, facts).get(segmentId);
  const split: { before: string[]; within: string[]; after: string[] } = { before: [], within: [], after: [] };
  if (!segment || !match) return split;
  for (const caption of segmentCaptions(wording ?? segment.captionText ?? segment.text, match, match.range.start, segment.element.range)) {
    const midpoint = midpointOf(caption.start, caption.duration);
    const side = cmp(midpoint, range.start) < 0 ? split.before : cmp(midpoint, range.end) < 0 ? split.within : split.after;
    side.push(caption.text);
  }
  return split;
}

/** What a clip of `range` says without words of its own, in the order it was said: as `document` corrects it, or as it was recorded. */
export function rangeWords(document: TranscriptDocument, range: TimeRange, facts: HostFacts): string[] {
  return rangeCaptions(document, range, facts).map((caption) => caption.text);
}

/**
 * What a range clip reworded to `wording` while it played `played` says once it plays `kept`: its own words of the part
 * they share, none where they leave out all that was said there, and what a clip without words of its own says in any it
 * gains. Undefined where it says the same without them. Both ranges are on the clock of the recording `document` is of.
 */
export function rangeWording(document: TranscriptDocument, wording: string, played: TimeRange, kept: TimeRange, facts: HostFacts, sourceMap: SourceRange): string | undefined {
  const shared = { start: max(played.start, kept.start), end: min(played.end, kept.end) };
  const match = { range: played, words: transcriptWordsInRange(transcriptFactsFor(document.path, facts)?.words ?? [], played) };
  const plain = rangeCaptions(document, kept, facts);
  const words = [
    ...plain.filter((caption) => cmp(midpointOf(caption.sourceStart, caption.duration), played.start) < 0),
    ...segmentCaptions(wording, match, played.start, sourceMap).filter((caption) => holdsMidpoint(shared, caption.start, caption.duration)),
    ...plain.filter((caption) => cmp(midpointOf(caption.sourceStart, caption.duration), played.end) >= 0)
  ].map((word) => word.text).join(" ");
  return words === plain.map((caption) => caption.text).join(" ") ? undefined : words;
}

/**
 * What a range clip says once it is reworded to `wording`, each word where it is heard: what compiling it so gives. A
 * clip too long for that has the words between those that stay spread evenly over the time of what they correct.
 */
export function rewordedCaptions(document: Pick<TranscriptDocument, "path">, operation: PlanOperation, wording: string, facts: HostFacts): Caption[] {
  const range = operation.source?.range;
  const map = operationTimeMap(operation);
  const own = operation.captions ?? [];
  const written = displayWords(wording);
  if (!range || !map) return [];
  if (own.length * written.length <= MOST_COMPARED) {
    const match = { range, words: transcriptWordsInRange(transcriptFactsFor(document.path, facts)?.words ?? [], range) };
    return segmentCaptions(wording, match, range.start, operation.sourceMap)
      .flatMap((caption) =>
        sourceOccurrences(map, { start: caption.start, end: add(caption.start, caption.duration) }).map((played) => ({ ...caption, start: add(operation.start, played.start), duration: sub(played.end, played.start) }))
      )
      .sort((left, right) => cmp(left.start, right.start));
  }
  const heard = operation.effects.some((effect) => effect.kind === "reverse") ? [...written].reverse() : written;
  const most = Math.min(own.length, heard.length);
  let head = 0;
  let tail = 0;
  while (head < most && own[head]?.text === heard[head]?.text) head += 1;
  while (tail < most - head && own[own.length - 1 - tail]?.text === heard[heard.length - 1 - tail]?.text) tail += 1;
  const last = own[own.length - 1];
  const end = last ? add(last.start, last.duration) : operation.start;
  const start = own[head]?.start ?? end;
  const share = mul(sub(own[own.length - tail]?.start ?? end, start), rational(1, Math.max(1, heard.length - head - tail)));
  return [
    ...own.slice(0, head),
    ...heard.slice(head, heard.length - tail).map(({ text }, index) => ({ text, start: add(start, mul(share, rational(index))), duration: share, sourceMap: operation.sourceMap, corrected: true as const })),
    ...own.slice(own.length - tail)
  ];
}

function rangeCaptions(document: TranscriptDocument, range: TimeRange, facts: HostFacts): SourceCaption[] {
  return recordedInRange(transcriptCaptionTrack(parseTranscriptDocument(document, []), facts, new Map()).recorded, range);
}

function holdsMidpoint(range: TimeRange, start: Rational, duration: Rational): boolean {
  const midpoint = midpointOf(start, duration);
  return cmp(midpoint, range.start) >= 0 && cmp(midpoint, range.end) < 0;
}

function midpointOf(start: Rational, duration: Rational): Rational {
  return add(start, mul(duration, rational(1, 2)));
}

// The same rule over a whole take's words, which are kept in midpoint order: the words a
// range plays are one run of them, found without reading the rest of the take.
function recordedInRange(recorded: TranscriptCaptionTrack["recorded"], range: TimeRange): SourceCaption[] {
  let from = 0;
  let to = recorded.length;
  while (from < to) {
    const middle = (from + to) >>> 1;
    const entry = recorded[middle];
    if (entry && cmp(entry.midpoint, range.start) < 0) from = middle + 1;
    else to = middle;
  }
  const held: SourceCaption[] = [];
  for (let index = from; index < recorded.length; index += 1) {
    const entry = recorded[index];
    if (!entry || cmp(entry.midpoint, range.end) >= 0) break;
    held.push(entry.caption);
  }
  return held;
}

// A segment clip captions the words its transcript's segments lift. A range clip plays
// whatever was recorded inside its range, lifted or not, and `words=` on it rewords the
// lot, aligned to the recorded words like a segment's correction.
function captionsForClip(
  item: Extract<TimelineItem, { kind: "clip" }>,
  transcript: TranscriptDefinition,
  range: TimeRange,
  timelineStart: Rational,
  duration: Rational,
  context: SequenceContext,
  projection?: TimeMap
): Caption[] {
  const track = transcriptCaptionTrack(transcript, context.facts, context.transcriptCaptionTracks);
  const captions: SourceCaption[] =
    item.segment === undefined && item.captionText !== undefined
      ? segmentCaptions(
          item.captionText,
          { range, words: transcriptWordsInRange(transcriptFactsFor(transcript.path, context.facts)?.words ?? [], range) },
          range.start,
          item.element.range
        ).map((caption) => ({ text: caption.text, sourceStart: caption.start, duration: caption.duration, sourceMap: caption.sourceMap, ...(caption.corrected ? { corrected: true as const } : {}) }))
      : item.segment === undefined
        ? recordedInRange(track.recorded, range)
        : track.captions.filter((caption) => holdsMidpoint(range, caption.sourceStart, caption.duration));
  return playCaptions(item, captions, range, timelineStart, duration, context, projection);
}

function playCaptions(
  item: Extract<TimelineItem, { kind: "clip" }>,
  captions: SourceCaption[],
  range: TimeRange,
  timelineStart: Rational,
  duration: Rational,
  context: SequenceContext,
  projection?: TimeMap
): Caption[] {
  // The clip plays its range through its time map — over less time when sped up, more when
  // slowed, backwards in reverse — and its words with it. A word can also start before the
  // range or run past it; its caption shows only while the clip does.
  const span = durationOf(range);
  const rate = cmp(duration, rational(0)) > 0 ? mul(span, rational(duration.den, duration.num)) : rational(1);
  const reverse = clipEffects(item, segmentForClip(item, context)).some((effect) => effect.kind === "reverse");
  const map = projection ?? constantTimeMap(range, rate, reverse);
  return captions
    .flatMap((caption) =>
      sourceOccurrences(map, { start: caption.sourceStart, end: add(caption.sourceStart, caption.duration) }).map((played) => ({
        text: caption.text,
        start: add(timelineStart, played.start),
        duration: sub(played.end, played.start),
        sourceMap: caption.sourceMap ?? item.element.range,
        ...(caption.corrected ? { corrected: true as const } : {})
      }))
    )
    .sort((left, right) => cmp(left.start, right.start));
}

// Every word in the transcript, in order — context prose plus the words inside each
// <Segment>. Cutting moves <Segment> boundaries; it never removes words, so this stream
// must always equal the recording.
function transcriptWordStream(document: TranscriptDocument): string[] {
  const stream: string[] = [];
  for (const node of document.nodes) {
    if (node.kind === "text") {
      stream.push(...words(node.text));
    } else if (node.name === "Segment") {
      stream.push(...words(directTranscriptText(node.children)));
    }
  }
  return stream;
}

function directTranscriptText(nodes: VmlNode[]): string {
  return nodes.map((node) => (node.kind === "text" ? node.text : "")).join("");
}

// A transcript bound to a recorded asset is the complete take: it must contain every
// recorded word, in order. You cut by lifting ranges into/out of <Segment>s, never by
// deleting words — so a transcript that drops words is rejected here.
function assertTranscriptCoversFacts(transcript: TranscriptDefinition, facts: HostFacts): void {
  const transcriptFacts = transcriptFactsFor(transcript.path, facts);
  if (!transcriptFacts) {
    return; // segmentMatches raises VML_TRANSCRIPT_FACTS when there are segments to bind
  }
  const expected = transcriptFacts.words.map((word) => normalizeWord(word.text)).filter(Boolean);
  const actual = transcriptWordStream(transcript.document);
  const limit = Math.max(expected.length, actual.length);
  for (let index = 0; index < limit; index += 1) {
    if (actual[index] !== expected[index]) {
      const around = (list: string[]): string => list.slice(index, index + 5).join(" ") || "<end>";
      throw new VmlCompileError([
        {
          code: "VML_TRANSCRIPT_BINDING",
          message: `Transcript "${basename(transcript.path)}" must contain every recorded word in order — it diverges at word ${index + 1} (recording: "${around(expected)}", transcript: "${around(actual)}"). Cut by lifting ranges into <Segment>s, never by deleting words.`,
          severity: "error",
          ...(transcript.document.nodes[0]?.range ? { range: transcript.document.nodes[0].range } : {})
        }
      ]);
    }
  }
}

// The transcript holds every recorded word in order (assertTranscriptCoversFacts), so a segment
// plays the recorded words at its place in the transcript — not the first words after the last
// segment that read the same, which is what a retake left unkept before it would be.
function segmentMatches(transcript: TranscriptDefinition, facts: HostFacts): Map<string, SegmentMatch> {
  const transcriptFacts = transcriptFactsFor(transcript.path, facts);
  if (!transcriptFacts) {
    throw new VmlCompileError([
      {
        code: "VML_TRANSCRIPT_FACTS",
        message: `Missing transcript facts for "${transcript.path}".`,
        severity: "error"
      }
    ]);
  }

  // Recorded words by their place in the transcript's word stream, which skips words that are only punctuation.
  const spoken = transcriptFacts.words.flatMap((word, index) => (normalizeWord(word.text) ? [index] : []));
  const places = new Map<VmlElement, number>();
  let place = 0;
  for (const node of transcript.document.nodes) {
    if (node.kind === "text") {
      place += words(node.text).length;
    } else if (node.name === "Segment") {
      places.set(node, place);
      place += words(directTranscriptText(node.children)).length;
    }
  }

  const matches = new Map<string, SegmentMatch>();
  for (const segment of transcript.segments) {
    const count = words(segment.text).length;
    if (count === 0) {
      continue;
    }

    const at = places.get(segment.element);
    const index = at === undefined ? undefined : spoken[at];
    const lastIndex = at === undefined ? undefined : spoken[at + count - 1];
    const first = index === undefined ? undefined : transcriptFacts.words[index];
    const last = lastIndex === undefined ? undefined : transcriptFacts.words[lastIndex];
    if (index === undefined || lastIndex === undefined || !first || !last) {
      throw new VmlCompileError([
        {
          code: "VML_TRANSCRIPT_BINDING",
          message: `Could not bind segment "${segment.id}" to transcript words.`,
          severity: "error",
          range: segment.element.range
        }
      ]);
    }

    const prevWordEnd = transcriptFacts.words[index - 1]?.end;
    const nextWordStart = transcriptFacts.words[lastIndex + 1]?.start;
    matches.set(segment.id, {
      range: { start: first.start, end: last.end },
      words: transcriptFacts.words.slice(index, lastIndex + 1),
      ...(prevWordEnd ? { prevWordEnd } : {}),
      ...(nextWordStart ? { nextWordStart } : {})
    });
  }

  return matches;
}

// Host-provided word timings are close but not exact: a word's reported start can sit well
// after its true acoustic onset (clipping the first phoneme) or well inside the leading
// pause (keeping dead air), and its reported end likewise before its true offset or deep
// into the trailing pause. When the host provides detected silences, each cut boundary
// snaps to the SPEECH EDGE of the abutting silence — a cut's start to the END of the
// silence before its first word, its end to the START of the silence after its last word —
// widening or tightening as needed, exactly where an editor cuts by reading the waveform.
// A small roll keeps a hair of the surrounding silence so soft onsets/tails aren't shaved;
// capped at half the silence so adjacent cuts sharing one gap meet but never overlap.
const CUT_SNAP_ROLL = rational(50, 1000);

function refineCutRange(match: SegmentMatch, silences: TimeRange[] | undefined): TimeRange {
  if (!silences || silences.length === 0) {
    return match.range;
  }
  const startGap = {
    start: match.prevWordEnd ?? rational(0),
    end: match.range.start
  };
  const endGap = {
    start: match.range.end,
    end: match.nextWordStart ?? add(match.range.end, CUT_SNAP_ROLL)
  };
  return {
    // Source time can never go negative, whatever the host facts claim.
    start: max(rational(0), snapStart(startGap, match.range, silences) ?? match.range.start),
    end: snapEnd(endGap, match.range, silences) ?? match.range.end
  };
}

// Roll into the silence, capped at half its FULL width (so the two edges of one silence —
// a cut's end and the next cut's start — can meet but never cross).
function snapRoll(silence: TimeRange): Rational {
  return min(CUT_SNAP_ROLL, mul(durationOf(silence), rational(1, 2)));
}

// Cut START → the END of the silence abutting the word's onset (nearest the word =
// greatest end), pulled back by a small roll. The silence only has to reach into the gap:
// one that also covers the reported start tightens the cut instead of widening it. A
// silence running past the cut's own end swallows it and offers no onset, so it is ignored.
// Returns undefined when no silence reaches the gap.
function snapStart(gap: TimeRange, range: TimeRange, silences: TimeRange[]): Rational | undefined {
  let best: TimeRange | undefined;
  for (const silence of silences) {
    if (!rangesIntersect(gap, silence) || cmp(silence.end, range.end) >= 0) {
      continue;
    }
    if (!best || cmp(silence.end, best.end) > 0) {
      best = silence;
    }
  }
  return best ? sub(best.end, snapRoll(best)) : undefined;
}

// Cut END → the START of the silence abutting the word's offset (nearest the word =
// smallest start), pushed out by a small roll. A silence that also covers the reported end
// tightens the cut back to the true offset; one starting at or before the cut's own start
// swallows it and offers no offset, so it is ignored. Returns undefined when no silence
// reaches the gap.
function snapEnd(gap: TimeRange, range: TimeRange, silences: TimeRange[]): Rational | undefined {
  let best: TimeRange | undefined;
  for (const silence of silences) {
    if (!rangesIntersect(gap, silence) || cmp(silence.start, range.start) <= 0) {
      continue;
    }
    if (!best || cmp(silence.start, best.start) < 0) {
      best = silence;
    }
  }
  return best ? add(best.start, snapRoll(best)) : undefined;
}

/** Cut boundaries in seconds, for callers outside the rational compiler (web export, worker). */
export interface CutBoundaryInput {
  /** Cut start in source seconds (a transcript word's reported start). */
  start: number;
  /** Cut end in source seconds (a transcript word's reported end). */
  end: number;
  /** End of the previous transcript word, if any — bounds the start gap. */
  prevWordEnd?: number;
  /** Start of the next transcript word, if any — bounds the end gap. */
  nextWordStart?: number;
  /** Detected silence intervals for the asset, in source seconds. */
  silences: ReadonlyArray<{ start: number; end: number }>;
}

// Seconds quantized to a millisecond-precision Rational — the same representation the
// desktop editor uses when persisting silence facts ({num: round(s*1000), den: 1000}).
// Using this instead of fromDecimal keeps web/worker snapping bit-identical to desktop
// and avoids fromDecimal's scientific-notation edge (String(1e-7) has no ".").
export function secondsToRational(value: number): Rational {
  return rational(Math.round(value * 1000), 1000);
}

// Seconds-based wrapper over refineCutRange so the web export and the media worker
// share the exact same snap algorithm as the VML compiler (the compiler at :159 and this
// wrapper call the same refineCutRange, so web and desktop/CLI snap identically).
export function refineCutBoundaries(input: CutBoundaryInput): { start: number; end: number } {
  if (input.silences.length === 0) {
    return { start: input.start, end: input.end };
  }
  const match: SegmentMatch = {
    range: { start: secondsToRational(input.start), end: secondsToRational(input.end) },
    words: [],
    ...(input.prevWordEnd !== undefined ? { prevWordEnd: secondsToRational(input.prevWordEnd) } : {}),
    ...(input.nextWordStart !== undefined ? { nextWordStart: secondsToRational(input.nextWordStart) } : {})
  };
  const silences = input.silences.map((silence) => ({
    start: secondsToRational(silence.start),
    end: secondsToRational(silence.end)
  }));
  const refined = refineCutRange(match, silences);
  const start = toNumber(refined.start);
  const end = toNumber(refined.end);
  // Never emit an invalid range. Silences are disjoint, so a tightened end and a tightened
  // start can meet but never cross; this guards degenerate sub-millisecond inputs (both ends
  // quantize equal).
  if (end <= start) {
    return { start: input.start, end: input.end };
  }
  return { start, end };
}

interface CaptionToken {
  text: string;
  normalized: string;
}

interface CaptionAnchor {
  sourceIndex: number;
  targetIndex: number;
}

function segmentCaptions(text: string, match: SegmentMatch, timelineStart: Rational, sourceMap: SourceRange): Caption[] {
  const tokens = displayWords(text);
  const sourceTokens = match.words.map((word) => normalizeWord(word.text));
  const targetTokens = tokens.map((token) => token.normalized);
  const anchors = captionAnchors(sourceTokens, targetTokens);
  const captions: Caption[] = [];
  let sourceCursor = 0;
  let targetCursor = 0;

  for (const anchor of [...anchors, { sourceIndex: match.words.length, targetIndex: tokens.length }]) {
    const written = tokens.slice(targetCursor, anchor.targetIndex);
    const spoken = match.words.slice(sourceCursor, anchor.sourceIndex);
    const sourceWord = match.words[anchor.sourceIndex];
    const targetToken = tokens[anchor.targetIndex];
    const recorded = sourceWord && targetToken ? [captionForWord(targetToken.text, sourceWord, timelineStart, match.range.start, sourceMap)] : [];
    // Words written where none was said go with the recorded word before them, or the first with the one after.
    const before = written.length > 0 && spoken.length === 0 ? captions.pop() : undefined;
    if (before) {
      captions.push(...sharedCaptions([before], written, [], before), ...recorded);
    } else if (written.length > 0 && spoken.length === 0 && recorded[0]) {
      captions.push(...sharedCaptions([], written, recorded, recorded[0]));
    } else {
      captions.push(...distributedCaptions(written, spoken, match, timelineStart, sourceMap), ...recorded);
    }

    sourceCursor = anchor.sourceIndex + 1;
    targetCursor = anchor.targetIndex + 1;
  }

  return captions.some((caption) => caption.corrected) ? inWrittenOrder(captions) : captions;
}

// Words are said in the order of their middles (`recordedCaptions`) and play in the order they start. Recorded timings
// can overlap, so a word that would come before the one written ahead of it by either is moved after it. One in its place
// already keeps the time it was recorded at.
function inWrittenOrder(captions: Caption[]): Caption[] {
  const ordered: Caption[] = [];
  for (const caption of captions) {
    const previous = ordered.at(-1);
    if (!previous) {
      ordered.push(caption);
      continue;
    }
    const middle = midpointOf(previous.start, previous.duration);
    const end = add(caption.start, caption.duration);
    const start = max(caption.start, previous.start);
    if (cmp(midpointOf(start, sub(end, start)), middle) > 0) {
      ordered.push({ ...caption, start, duration: sub(end, start) });
    } else {
      ordered.push({ ...caption, start: middle, duration: sub(max(end, add(previous.start, previous.duration)), middle) });
    }
  }
  return ordered;
}

// A recorded word's time shared evenly with the words written beside it. The word stays the one recorded there.
function sharedCaptions(before: Caption[], written: CaptionToken[], after: Caption[], recorded: Caption): Caption[] {
  const added = written.map((token) => ({ text: token.text, sourceMap: recorded.sourceMap, corrected: true as const }));
  const words = [...before, ...added, ...after];
  const duration = mul(recorded.duration, rational(1, words.length));
  return words.map((word, index) => ({ ...word, start: add(recorded.start, mul(duration, rational(index))), duration }));
}

function distributedCaptions(tokens: CaptionToken[], sourceWords: TranscriptWord[], match: SegmentMatch, timelineStart: Rational, sourceMap: SourceRange): Caption[] {
  if (tokens.length === 0) {
    return [];
  }

  const range = rangeForWords(sourceWords) ?? match.range;
  const span = durationOf(range);

  return tokens.map((token, index) => {
    const start = add(range.start, mul(span, rational(index, tokens.length)));
    const end = add(range.start, mul(span, rational(index + 1, tokens.length)));
    return {
      text: token.text,
      start: add(timelineStart, sub(start, match.range.start)),
      duration: sub(end, start),
      sourceMap,
      // Spread evenly over recorded words, it is no one recorded word, unless it is one word over one.
      ...(tokens.length === 1 && sourceWords.length === 1 ? {} : { corrected: true as const })
    };
  });
}

function rangeForWords(words: TranscriptWord[]): TimeRange | undefined {
  const first = words[0];
  const last = words[words.length - 1];
  return first && last ? { start: first.start, end: last.end } : undefined;
}

function captionForWord(text: string, word: TranscriptWord, timelineStart: Rational, sourceStart: Rational, sourceMap: SourceRange): Caption {
  return {
    text,
    start: add(timelineStart, sub(word.start, sourceStart)),
    duration: sub(word.end, word.start),
    sourceMap
  };
}

function captionAnchors(source: string[], target: string[]): CaptionAnchor[] {
  const width = target.length + 1;
  const scores = Array.from({ length: (source.length + 1) * width }, () => 0);
  const at = (sourceIndex: number, targetIndex: number) => sourceIndex * width + targetIndex;

  for (let sourceIndex = source.length - 1; sourceIndex >= 0; sourceIndex -= 1) {
    for (let targetIndex = target.length - 1; targetIndex >= 0; targetIndex -= 1) {
      const sourceToken = source[sourceIndex];
      const targetToken = target[targetIndex];
      scores[at(sourceIndex, targetIndex)] =
        sourceToken && targetToken && sourceToken === targetToken
          ? (scores[at(sourceIndex + 1, targetIndex + 1)] ?? 0) + 1
          : Math.max(scores[at(sourceIndex + 1, targetIndex)] ?? 0, scores[at(sourceIndex, targetIndex + 1)] ?? 0);
    }
  }

  const anchors: CaptionAnchor[] = [];
  let sourceIndex = 0;
  let targetIndex = 0;
  while (sourceIndex < source.length && targetIndex < target.length) {
    const sourceToken = source[sourceIndex];
    const targetToken = target[targetIndex];
    if (sourceToken && targetToken && sourceToken === targetToken) {
      anchors.push({ sourceIndex, targetIndex });
      sourceIndex += 1;
      targetIndex += 1;
      continue;
    }

    if ((scores[at(sourceIndex + 1, targetIndex)] ?? 0) >= (scores[at(sourceIndex, targetIndex + 1)] ?? 0)) {
      sourceIndex += 1;
    } else {
      targetIndex += 1;
    }
  }

  return anchors;
}

function assetDuration(assetId: string, facts: HostFacts): Rational {
  const duration = facts.assets?.[assetId]?.duration;
  if (!duration) {
    throw new VmlCompileError([
      {
        code: "VML_ASSET_DURATION",
        message: `Missing duration facts for asset "${assetId}".`,
        severity: "error"
      }
    ]);
  }

  return parseDuration(duration);
}

function optionalAssetDuration(assetId: string, facts: HostFacts): Rational | undefined {
  const duration = facts.assets?.[assetId]?.duration;
  return duration ? parseDuration(duration) : undefined;
}

function words(value: string): string[] {
  return value.split(/\s+/).map(normalizeWord).filter(Boolean);
}

function displayWords(value: string): CaptionToken[] {
  return value
    .split(/\s+/)
    .map((text) => ({ text, normalized: normalizeWord(text) }))
    .filter((token) => token.normalized.length > 0);
}

function normalizeWord(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "").trim();
}

// The storyline clips with an id that say their segment under its name too, by their source range.
const aliasesBySequence = new WeakMap<SequenceDefinition, Set<SourceRange>>();
function segmentAliases(sequence: SequenceDefinition, project: SequenceContext["project"]): Set<SourceRange> {
  let aliases = aliasesBySequence.get(sequence);
  if (!aliases) {
    const ids = new Set(sequence.storyline.flatMap((item) => (item.kind === "clip" && item.id ? [item.element.range] : [])));
    aliases = new Set(exposedHooks(sequence, project).flatMap((hook) => (ids.has(hook.source) ? [hook.source] : [])));
    aliasesBySequence.set(sequence, aliases);
  }
  return aliases;
}

// What an item hung on a hook is anchored to: the subcomp placement that lends the hook, a
// paragraph's anchor, or the item that names it.
function anchorIdOf(hook: import("./types.js").TimelineHook, context: SequenceContext, sequenceId: string): string {
  // A placement is anchored to as every storyline item is: by its id where it has one.
  const placement = context.lentFrom.get(hook);
  if (placement) return placement.semanticId !== undefined ? `${sequenceId}:${placement.semanticId}` : placement.id;
  return context.blockAnchors.get(hook.id) ?? `${sequenceId}:${hook.segmentId}`;
}
