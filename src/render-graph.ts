import { captionPaging, chunkCaptionGroups, showsCaptions } from "./captions.js";
import { flatEffects } from "./color-grade.js";
import { layGrade, plainChain, scopeSteps, type GradeStep } from "./grade-stages.js";
import { narrativeOf } from "./narrative.js";
import { stableHash } from "./hash.js";
import { mediaKind } from "./media-kind.js";
import { add, cmp, durationOf, frameTime, max, mul, rangesIntersect, rational, sub, toFrames, toNumber } from "./rational.js";
import { composeTimeMaps, constantTimeMap, localInSegment, moveSource, nestedOccurrences, operationTimeMap, sourceAt, sourceOccurrences, timeMapBounds, timeMapDuration, timeMapRate } from "./time-map.js";
import { spokenDuring, storylineWords } from "./speech.js";
import {
  isVoiceCleanupKind, materializationLookupKey, MATERIALIZED_EFFECT_KINDS, MATERIALIZED_EFFECT_POLICIES, renditionPromptHash, usedSourceRangeMs, VOICE_CLEANUP_KINDS,
  type MaterializedEffectKind
} from "./renditions.js";
import type {
  AudioMix,
  AudioMixBus,
  Caption,
  CaptionsDeclaration,
  CompiledPlan,
  CompiledSequence,
  FileStretch,
  PlanOperation,
  Rational,
  RenderAudioMix,
  RenderCaptionWord,
  RenderEffectStage,
  RenderGraph,
  RenderGroup,
  RenderLayer,
  RenderMaterialization,
  RenderMedia,
  RenderRect,
  RenderStageClock,
  RenderTimeline,
  RenderTransition,
  RenderTrack,
  RenderVisual,
  RenditionTier,
  TimeMap,
  TimeRange,
  GradeEffect,
  VisualIntent,
  VideoProfile
} from "./types.js";
import type { RenditionRange } from "./renditions.js";

export interface RenderGraphOptions {
  /** Keep only layers playing in these inclusive output frames, without moving the timeline clock. */
  frameRange?: [number, number];
  sequenceId?: string;
  /** Materialization state keyed by materializationLookupKey. */
  materializations?: Record<string, MaterializationState>;
  /** Assets played from files that hold stretches of their source (the `stretches` asset fact). */
  fileStretches?: Record<string, FileStretch[]>;
}

export { MATERIALIZED_EFFECT_KINDS } from "./renditions.js";

export type MaterializationStatus = "missing" | "processing" | "ready" | "failed";

export interface MaterializationState {
  status: MaterializationStatus;
  tier?: RenditionTier;
  /** Media-map key for the mask artifact when the rendition is ready. */
  assetId?: string;
  /** Project-relative mask artifact file when the rendition is ready. */
  file?: string;
  rangeMs?: RenditionRange;
  stale?: boolean;
  /** A cut-out or an edit of a reversed clip played backwards too: its own file, and the part of the source it holds. */
  reversed?: { assetId: string; file: string; rangeMs: RenditionRange };
}

/**
 * What a subcomp instance lends the layers inside it: where they sit and how they fit. Its
 * opacity, blend, transform and masks are not lent; they belong to its group.
 */
interface VisualScope {
  rect?: RenderRect;
  fit?: RenderVisual["objectFit"];
}

interface Expansion {
  layers: RenderLayer[];
  groups: RenderGroup[];
}

const FULL_RECT: RenderRect = { x: 0, y: 0, width: 1, height: 1 };
const ROOT_VISUAL_SCOPE: VisualScope = {};
export const STORYLINE_Z_INDEX = 10;
const PIP_MARGIN = 0.04;
const PIP_WIDTH = 0.34;
const PIP_HEIGHT = 0.3;

export function toRenderGraph(plan: CompiledPlan, options: RenderGraphOptions = {}): RenderGraph {
  const sequenceId = options.sequenceId ?? plan.root;
  const sequence = sequenceId ? plan.sequences.find((candidate) => candidate.id === sequenceId) : undefined;
  if (!sequence || !sequenceId) {
    throw new Error(`Unknown sequence "${sequenceId ?? ""}".`);
  }

  const tracks = new Map<string, RenderTrack>();
  const profile = sequence.profile ?? plan.profile;
  const materializations: RenderMaterialization[] = [];
  const audioBuses = [...(sequence.audioGraph?.buses ?? [])];
  // Captions are declared once on the rendered sequence; nested sequences follow it.
  const captions = sequence.captions;
  const expansion = expandSequence(
    plan,
    profile,
    sequenceId,
    rational(0),
    [],
    captions,
    tracks,
    ROOT_VISUAL_SCOPE,
    options.materializations ?? {},
    materializations,
    audioBuses
  );
  // A layer is dropped for playing no frame only on the output's clock: a subcomp played slower may stretch it onto some.
  const range = options.frameRange;
  const interval = range && { start: frameTime(range[0], profile), end: frameTime(range[1] + 1, profile) };
  const layers = expansion.layers.filter(({ kind, timeline }) => {
    if (kind === "audio") return !interval || rangesIntersect(timelineSpan(timeline, profile), interval);
    return timeline.durationInFrames > 0 && (!range ||
      (timeline.startFrame <= range[1] && timeline.startFrame + timeline.durationInFrames > range[0]));
  }).sort(compareRenderLayers);
  // A group whose every picture plays no frame is not drawn.
  const drawn = new Set(layers.flatMap((layer) => layer.groupPath ?? []));
  const groups = expansion.groups.filter((group) => drawn.has(group.id));
  const graphWithoutHash = {
    version: "vml/render-graph@3" as const,
    sourceHash: plan.sourceHash,
    mediaHash: plan.mediaHash,
    planHash: plan.planHash,
    graphHash: "",
    profile,
    ...(sequence.audioGraph ? { audioGraph: { ...sequence.audioGraph, buses: audioBuses } } : {}),
    fps: toNumber(profile.frameRate),
    width: profile.width,
    height: profile.height,
    ...(plan.background !== undefined ? { background: plan.background } : {}),
    sequenceId,
    durationInFrames: Math.max(1, sampleBoundary(sequence.duration, profile)),
    tracks: [...tracks.values()].sort((left, right) => left.zIndex - right.zIndex || left.id.localeCompare(right.id)),
    layers: (options.fileStretches ? readFileStretches(layers, options.fileStretches, profile) : layers).sort(compareRenderLayers),
    groups,
    materializations,
    diagnostics: []
  };

  return {
    ...graphWithoutHash,
    graphHash: stableHash({ ...graphWithoutHash, graphHash: undefined })
  };
}

function expandSequence(
  plan: CompiledPlan,
  outputProfile: VideoProfile,
  sequenceId: string,
  timelineOffset: Rational,
  path: string[],
  captions: CaptionsDeclaration | undefined,
  tracks: Map<string, RenderTrack>,
  visualScope: VisualScope,
  materializationStates: Record<string, MaterializationState>,
  materializations: RenderMaterialization[],
  audioBuses: AudioMixBus[],
  inheritedAudioRoute?: string,
  groupBounds?: { lower: number; upper: number }
): Expansion {
  const sequence = plan.sequences.find((candidate) => candidate.id === sequenceId);
  if (!sequence) return { layers: [], groups: [] };
  const heard = storylineWords(narrativeOf(plan, sequenceId));

  const layers: RenderLayer[] = [];
  const groups: RenderGroup[] = [];
  const audioPrefix = path.join("/");
  let audioRoute = inheritedAudioRoute;
  if (audioPrefix && sequence.audioGraph) {
    const graph = sequence.audioGraph;
    audioRoute = `${audioPrefix}/master`;
    const clock = { startTime: timelineOffset, timeMap: constantTimeMap({ start: rational(0), end: sequence.duration }), sampleRate: graph.sampleRate };
    // Only the sequence being delivered is brought to a loudness: a subcomp's targets are its own deliveries'.
    const { loudness: _loudness, ceiling: _ceiling, ...mixed } = graph.master;
    audioBuses.push({ id: audioRoute, ...(inheritedAudioRoute ? { route: inheritedAudioRoute } : {}), ...mixed, channels: graph.channels, clock });
    // A role sounds the same at any depth: a parent's duck under its dialogue hears the subcomp's.
    const parentPrefix = path.slice(0, -1).join("/");
    const namesake = (id: string) => (parentPrefix ? `${parentPrefix}/${id}` : id);
    const parentBusIds = new Set(audioBuses.map((bus) => bus.id));
    audioBuses.push(...graph.buses.map((bus) => ({
      ...bus,
      id: `${audioPrefix}/${bus.id}`,
      ...(parentBusIds.has(namesake(bus.id)) ? { sidechain: namesake(bus.id) } : {}),
      route: bus.route && bus.route !== "master" ? `${audioPrefix}/${bus.route}` : `${audioPrefix}/master`,
      channels: graph.channels,
      clock,
      ...(bus.duck ? { duck: { ...bus.duck, under: bus.duck.under === "master" ? `${audioPrefix}/master` : `${audioPrefix}/${bus.duck.under}` } } : {})
    })));
  }
  for (const track of sequence.tracks) {
    ensureTrack(tracks, { ...track, zIndex: zIndexForTrack(track.id) });
  }
  for (const operation of sequence.operations) {
    if (operation.enabled === false) {
      continue;
    }
    const operationStart = add(timelineOffset, operation.start);
    const layerPath = [...path, operation.id];
    const sourceOperationId = operationPath(path, operation.id);
    const ownerProfile = sequence.profile ?? plan.profile;
    const ownLayers = operationLayers(outputProfile, sequence, heard, operation, sourceOperationId, operationStart, timelineOffset, captions, tracks, visualScope, materializationStates, materializations);
    // The operation's local clock is its own span, or its clip's where it is a synced clip's recording.
    const local = operation.clipSpan ?? operation;
    const localStart = add(timelineOffset, local.start);
    const editTimeMap = editClock(operation, operationStart);
    const { own, stages } = layGrade(operation.visualEffects ?? []);
    const owned = ownLayers.map((layer) => ({
      ...layer,
      // The effects after a correction, and the correction itself, run as stages on the layer's own clock.
      ...(isFootage(layer) && stages.length > 0 ? { stages: stages.map((stage) => ({ owner: sourceOperationId, ...stage })) } : {}),
      profile: ownerProfile,
      ...(layer.kind === "audio" && audioRoute ? { mix: {
        ...(layer.mix ?? { role: "clip", volume: 1 }),
        bus: layer.mix?.bus && layer.mix.bus !== "master" ? `${audioPrefix}/${layer.mix.bus}` : audioRoute
      } } : {}),
      animationContext: {
        sequenceStart: local.start,
        sequenceDuration: sequence.duration,
        localDuration: local.duration,
        ...(layer.timeline.startTime && cmp(layer.timeline.startTime, localStart) !== 0 ? { localTimeMap: constantTimeMap({
          start: sub(layer.timeline.startTime, localStart),
          end: add(sub(layer.timeline.startTime, localStart), layer.timeline.duration ?? operation.duration)
        }) } : {}),
        ...(operation.editTimeMap
          ? operation.logicalSourceDuration ? { sourceDuration: operation.logicalSourceDuration } : {}
          : operation.source?.duration ? { sourceDuration: operation.source.duration } : {}),
        ...(editTimeMap ? { sourceTimeMap: editTimeMap } : layer.media?.timeMap ? { sourceTimeMap: layer.media.timeMap } : {}),
        ...layer.animationContext
      }
    }));
    layers.push(...owned);

    if (operation.kind === "sequence" && operation.refSequenceId) {
      const child = plan.sequences.find((candidate) => candidate.id === operation.refSequenceId);
      const busStart = audioBuses.length;
      const expanded = expandSequence(
          plan,
          outputProfile,
          operation.refSequenceId,
          operation.timeMap ? rational(0) : operationStart,
          layerPath,
          captions,
          tracks,
          scopeForSequence(visualScope, operation.visual),
          materializationStates,
          materializations,
          audioBuses,
          audioRoute,
          {
            lower: zIndexForTrack(operation.trackId ?? defaultTrackId(operation), operation),
            upper: nextGroupZIndex(sequence.operations, operation, groupBounds?.upper)
          }
        );
      if (operation.timeMap && child) {
        for (let index = busStart; index < audioBuses.length; index++) {
          const bus = audioBuses[index];
          if (!bus?.clock) continue;
          const offset = constantTimeMap({ start: sub(rational(0), bus.clock.startTime), end: sub(child.duration, bus.clock.startTime) });
          audioBuses[index] = { ...bus, clock: {
            ...bus.clock,
            startTime: operationStart,
            timeMap: composeTimeMaps(operation.timeMap, composeTimeMaps(offset, bus.clock.timeMap))
          } };
        }
      }
      // The instance is one group: every picture inside it, its own subcomps' groups included,
      // is drawn in its wrapper. Captions belong to the root and sound has no picture.
      const groupId = sourceOperationId;
      const childLayers = expanded.layers.map((layer) => (drawnInGroups(layer) ? { ...layer, groupPath: [groupId, ...(layer.groupPath ?? [])] } : layer));
      const childGroups = expanded.groups.map((group) => ({ ...group, groupPath: [groupId, ...group.groupPath] }));
      const reach = operation.timeMap ? placementReach(operation, operation.timeMap, operationStart, outputProfile) : undefined;
      const projected = operation.timeMap && child
        ? reach
          ? [
              ...projectNestedLayers(childLayers.filter((layer) => !drawnInGroups(layer)), operation.timeMap, operationStart, child.duration, outputProfile),
              ...withPlacementTransitions(projectNestedLayers(childLayers.filter(drawnInGroups), reach.timeMap, reach.start, child.duration, outputProfile), reach, outputProfile)
            ]
          : projectNestedLayers(childLayers, operation.timeMap, operationStart, child.duration, outputProfile)
        : childLayers;
      const steps = scopeSteps(operation.visualEffects);
      // D1: the subcomp's pixel effects run on each footage layer inside it, after the layer's own
      // chain and those of the subcomps inside this one, on the instance's clock.
      layers.push(...(steps.length > 0 ? projected.map((layer) => {
        const clock = ownerClock(timelineSpan(layer.timeline, outputProfile), operation, operationStart, sequence.duration);
        const window = reach ? { start: sub(reach.start, operationStart), end: sub(reach.end, operationStart) } : { start: rational(0), end: operation.duration };
        return steps.reduce((graded, { chain, ...step }) => withStage(graded, { owner: groupId, chain, clock, window, ...step }), layer);
      }) : projected));
      groups.push(
        subcompGroup(outputProfile, operation, operation.refSequenceId, groupId, ownerProfile, operationStart, sequence.duration),
        ...(operation.timeMap && child ? projectNestedGroups(childGroups, operation.timeMap, operationStart, child.duration, outputProfile) : childGroups)
      );
    }
  }

  // Adjustments run after every subcomp of this sequence has pushed its own stages: they enclose them.
  const adjusted = withAdjustments(layers, sequence, timelineOffset, path, outputProfile);
  return { layers: groupBounds ? rebaseLayers(adjusted, groupBounds.lower, groupBounds.upper) : adjusted, groups };
}

/**
 * A transition on a subcomp placement plays the subcomp's pictures on into its window, from the
 * subcomp's own frames just outside the placed range: the placement's transitions, and the stretch
 * its pictures play on the parent's clock. Its sound and captions keep the placed range.
 */
type PlacementReach = { transitionIn?: RenderTransition; transitionOut?: RenderTransition; start: Rational; end: Rational; timeMap: TimeMap };

function placementReach(operation: PlanOperation, timeMap: TimeMap, operationStart: Rational, profile: VideoProfile): PlacementReach | undefined {
  if (!operation.transitionIn && !operation.transitionOut) return undefined;
  const operationEnd = add(operationStart, operation.duration);
  const transitionIn = operation.transitionIn ? renderTransition(operation.transitionIn, operationStart, transitionWindow(operationStart, operation.transitionIn, profile), profile) : undefined;
  const transitionOut = operation.transitionOut ? renderTransition(operation.transitionOut, operationEnd, transitionWindow(operationEnd, operation.transitionOut, profile), profile) : undefined;
  const start = transitionIn?.windowStartTime ?? operationStart;
  const end = transitionOut?.windowEndTime ?? operationEnd;
  const rate = timeMapRate(timeMap);
  if (!rate) throw new Error(`Placement "${operation.id}" must play its subcomp at one speed.`);
  const placed = timeMapBounds(timeMap);
  return {
    ...(transitionIn ? { transitionIn } : {}),
    ...(transitionOut ? { transitionOut } : {}),
    start,
    end,
    timeMap: constantTimeMap({ start: sub(placed.start, mul(sub(operationStart, start), rate)), end: add(placed.end, mul(sub(end, operationEnd), rate)) }, rate)
  };
}

/** Each picture of the placement that plays in one of its transition windows takes that transition, its edge on the window's frame. */
function withPlacementTransitions(layers: RenderLayer[], reach: PlacementReach, profile: VideoProfile): RenderLayer[] {
  const { transitionIn, transitionOut } = reach;
  const plays = (span: TimeRange, transition: RenderTransition | undefined) => transition !== undefined && rangesIntersect(span, { start: transition.windowStartTime, end: transition.windowEndTime });
  return layers.map((layer) => {
    const span = timelineSpan(layer.timeline, profile);
    const entering = plays(span, transitionIn) ? transitionIn : undefined;
    const exiting = plays(span, transitionOut) ? transitionOut : undefined;
    if (!entering && !exiting) return layer;
    const endFrame = layer.timeline.startFrame + layer.timeline.durationInFrames;
    const startFrame = entering && cmp(span.start, entering.windowStartTime) === 0 ? entering.windowStartFrame : layer.timeline.startFrame;
    const lastFrame = exiting && cmp(span.end, exiting.windowEndTime) === 0 ? exiting.windowStartFrame + exiting.windowDurationInFrames : endFrame;
    return {
      ...layer,
      ...(entering ? { transitionIn: entering } : {}),
      ...(exiting ? { transitionOut: exiting } : {}),
      timeline: { ...layer.timeline, startFrame, durationInFrames: Math.max(0, lastFrame - startFrame) }
    };
  });
}

/** Layers a group's wrapper draws: pictures, not sound, and not captions, which stay above every group. */
function drawnInGroups(layer: RenderLayer): boolean {
  return layer.kind !== "audio" && layer.kind !== "caption";
}

function subcompGroup(profile: VideoProfile, operation: PlanOperation, refSequenceId: string, id: string, ownerProfile: VideoProfile, start: Rational, sequenceDuration: Rational): RenderGroup {
  return {
    id,
    sourceOperationId: operation.id,
    sequenceId: operation.sequenceId,
    refSequenceId,
    groupPath: [],
    profile: ownerProfile,
    timeline: baseLayer(profile, operation, id, "group", start, operation.duration, operation.trackId ?? defaultTrackId(operation), layerZIndex(operation)).timeline,
    animationContext: { sequenceStart: operation.start, sequenceDuration, localDuration: operation.duration },
    visual: {
      opacity: operation.visual?.opacity ?? 1,
      blendMode: operation.visual?.blendMode ?? "normal",
      ...(operation.transform ? { transform: operation.transform } : {}),
      ...(operation.animations?.length ? { animations: operation.animations } : {})
    },
    ...(operation.masks?.length ? { masks: operation.masks } : {}),
    origin: operation.origin,
    sourceMap: operation.sourceMap
  };
}

/** A layer's id path: the operation's own id under the placements it plays through. */
function operationPath(path: readonly string[], id: string): string {
  return [...path, id].join("/");
}

/** Appends a scope's stage to a footage layer; anything else takes no stage. */
function withStage(layer: RenderLayer, stage: RenderEffectStage): RenderLayer {
  return isFootage(layer) ? { ...layer, stages: [...(layer.stages ?? []), stage] } : layer;
}

/** Pixels an effect stage can process: decoded footage and stills, never graphics or captions. */
function isFootage(layer: RenderLayer): boolean {
  return layer.kind === "video" || layer.kind === "image";
}

/** The clock of an operation that owns a stage, from the time elapsed since a layer's start. */
function ownerClock(span: TimeRange, operation: PlanOperation, ownerStart: Rational, sequenceDuration: Rational): RenderStageClock {
  return {
    localTimeMap: constantTimeMap({ start: sub(span.start, ownerStart), end: sub(span.end, ownerStart) }),
    sequenceStart: operation.start,
    sequenceDuration,
    localDuration: operation.duration
  };
}

/**
 * D1 for adjustments: each adjustment of a sequence processes the footage beneath it in that
 * sequence (its own clips and the footage inside its subcomps), while it plays. Beneath means lower
 * in the sequence's stack: the storyline, connected rows below the adjustment's own, and the band of
 * a subcomp placed on one of them. Lower adjustments run first, so a higher one processes their result.
 */
function withAdjustments(layers: RenderLayer[], sequence: CompiledSequence, timelineOffset: Rational, path: string[], profile: VideoProfile): RenderLayer[] {
  const adjustments = sequence.operations
    .flatMap((operation) => operation.kind === "adjustment" && operation.enabled !== false && operation.visualEffects?.length ? [{ operation, steps: scopeSteps(operation.visualEffects) }] : [])
    .sort((left, right) => layerZIndex(left.operation) - layerZIndex(right.operation) || left.operation.lane - right.operation.lane || cmp(left.operation.start, right.operation.start))
    .map(({ operation, steps }) => {
      const start = add(timelineOffset, operation.start);
      const mixAnimations = operation.animations?.filter((animation) => animation.property === "opacity").map((animation) => ({ ...animation, property: "mix" }));
      return {
        operation,
        zIndex: layerZIndex(operation),
        range: { start, end: add(start, operation.duration) },
        // One with corrections takes no mask or opacity of its own (`VML_ADJUSTMENT_CORRECTION`): those are for its one stage.
        stages: steps.length > 1 || steps[0]?.entry !== undefined ? steps.map((step) => ({ owner: operationPath(path, operation.id), window: { start: rational(0), end: operation.duration }, ...step })) : steps.map(({ chain }) => ({
          owner: operationPath(path, operation.id),
          chain,
          window: { start: rational(0), end: operation.duration },
          ...(operation.masks?.length ? { effectMask: operation.masks } : {}),
          // Its opacity is how much of the processed picture replaces the unprocessed one.
          mix: operation.visual?.opacity ?? 1,
          ...(mixAnimations?.length ? { mixAnimations } : {})
        }))
      };
    });
  if (adjustments.length === 0) return layers;
  return layers.map((layer) => {
    if (!isFootage(layer)) return layer;
    const span = timelineSpan(layer.timeline, profile);
    // A cut-out of this sequence is footage: it stands in front of graphics, but is graded as the footage it was cut from.
    const cutOut = layer.sequenceId === sequence.id && layer.effects.some((effect) => effect.kind === "background-removal");
    return adjustments.reduce((current, adjustment) => ((cutOut || layer.timeline.zIndex < adjustment.zIndex) && rangesIntersect(span, adjustment.range)
      ? adjustment.stages.reduce((graded, stage) => withStage(graded, { ...stage, clock: ownerClock(span, adjustment.operation, adjustment.range.start, sequence.duration) }), current)
      : current), layer);
  });
}

/** Where a subcomp's own groups play through an instance of it: as its layers do. */
function projectNestedGroups(groups: RenderGroup[], instanceMap: NonNullable<PlanOperation["timeMap"]>, instanceStart: Rational, childDuration: Rational, profile: VideoProfile): RenderGroup[] {
  // A placement plays its subcomp forwards at one speed, so a stretch of it plays once or not at all.
  return groups.flatMap((group) => nestedPlacements(group.timeline, instanceMap, instanceStart, childDuration, profile).slice(0, 1).map((placement): RenderGroup => {
    const startFrame = sampleBoundary(placement.startTime, profile);
    const endFrame = sampleBoundary(add(placement.startTime, placement.duration), profile);
    const context = group.animationContext;
    return {
      ...group,
      timeline: { ...group.timeline, startTime: placement.startTime, duration: placement.duration, startFrame, durationInFrames: Math.max(0, endFrame - startFrame) },
      animationContext: { ...context, localTimeMap: context.localTimeMap ? composeTimeMaps(placement.clock, context.localTimeMap) : placement.clock }
    };
  }));
}

/** A timeline's exact span, from its frames where it keeps no exact times. */
function timelineSpan(timeline: RenderTimeline, profile: VideoProfile): TimeRange {
  const start = timeline.startTime ?? rational(timeline.startFrame * profile.frameRate.den, profile.frameRate.num);
  return { start, end: add(start, timeline.duration ?? rational(timeline.durationInFrames * profile.frameRate.den, profile.frameRate.num)) };
}

/**
 * Where a stretch of a subcomp plays through an instance of it: each occurrence's exact span on the
 * parent's clock, and the clock from it to the stretch's own local time.
 */
function nestedPlacements(timeline: RenderTimeline, instanceMap: NonNullable<PlanOperation["timeMap"]>, instanceStart: Rational, childDuration: Rational, profile: VideoProfile): Array<{ startTime: Rational; duration: Rational; clock: TimeMap }> {
  return nestedOccurrences(instanceMap, childDuration, timelineSpan(timeline, profile)).map((occurrence) => ({
    startTime: add(instanceStart, occurrence.start),
    duration: sub(occurrence.end, occurrence.start),
    clock: occurrence.clock
  }));
}

function projectNestedLayers(layers: RenderLayer[], instanceMap: NonNullable<PlanOperation["timeMap"]>, instanceStart: Rational, childDuration: Rational, profile: VideoProfile): RenderLayer[] {
  // A placement plays its subcomp at one constant speed: one segment.
  const [segment] = instanceMap.segments;
  return layers.flatMap((layer) => {
    const occurrences = nestedPlacements(layer.timeline, instanceMap, instanceStart, childDuration, profile);
    return occurrences.map(({ startTime, duration, clock: childClock }, index) => {
      const context = layer.animationContext;
      const media = layer.media;
      const mediaMap = media?.timeMap ? composeTimeMaps(childClock, media.timeMap) : undefined;
      const sourceStartTime = mediaMap ? sourceAt(mediaMap, rational(0)) : undefined;
      const bounds = mediaMap ? timeMapBounds(mediaMap) : undefined;
      const rate = mediaMap ? timeMapRate(mediaMap) : undefined;
      const words = layer.words?.flatMap((word) => {
        const wordStart = word.startTime ?? rational(word.startFrame * profile.frameRate.den, profile.frameRate.num);
        const wordDuration = word.duration ?? rational(word.durationInFrames * profile.frameRate.den, profile.frameRate.num);
        return sourceOccurrences(childClock, { start: wordStart, end: add(wordStart, wordDuration) }).map((range) => ({
          ...word,
          startTime: range.start,
          duration: sub(range.end, range.start),
          startFrame: sampleBoundary(range.start, profile),
          durationInFrames: Math.max(1, sampleBoundary(range.end, profile) - sampleBoundary(range.start, profile))
        }));
      });
      const mappedMedia = media && mediaMap && sourceStartTime && bounds ? {
        ...media,
        timeMap: mediaMap,
        sourceStartTime,
        sourceStartFrame: toFrames(sourceStartTime, profile),
        trimBefore: toFrames(bounds.start, profile), trimAfter: toFrames(bounds.end, profile)
      } : undefined;
      if (mappedMedia) {
        if (rate) mappedMedia.playbackRate = Math.abs(toNumber(rate));
        else delete mappedMedia.playbackRate;
      }
      // A transition inside the subcomp plays where the instance plays the subcomp's time, whatever
      // part of its layer the instance clips: its window's exact edges go through the instance's
      // one constant speed, and its frames are rounded from them once, on the parent's clock.
      const parentTime = (time: Rational) => (segment ? add(instanceStart, localInSegment(segment, time)) : time);
      const shifted = (transition: RenderTransition | undefined) => {
        if (!transition) return undefined;
        const from = parentTime(transition.windowStartTime);
        const to = parentTime(transition.windowEndTime);
        const [windowStartTime, windowEndTime] = cmp(from, to) <= 0 ? [from, to] : [to, from];
        const windowStartFrame = toFrames(windowStartTime, profile);
        return { ...transition, windowStartTime, windowEndTime, windowStartFrame, windowDurationInFrames: toFrames(windowEndTime, profile) - windowStartFrame };
      };
      const transitionIn = shifted(layer.transitionIn);
      const transitionOut = shifted(layer.transitionOut);
      // An edge that is still a transition window's edge (no instance clipped it) rounds to the
      // window's frame; any other takes the first frame at or after it.
      const endTime = add(startTime, duration);
      const startFrame = transitionIn && cmp(startTime, transitionIn.windowStartTime) === 0 ? transitionIn.windowStartFrame : sampleBoundary(startTime, profile);
      const endFrame = transitionOut && cmp(endTime, transitionOut.windowEndTime) === 0 ? transitionOut.windowStartFrame + transitionOut.windowDurationInFrames : sampleBoundary(endTime, profile);
      return {
        ...layer,
        id: occurrences.length > 1 ? `${layer.id}:occurrence:${index}` : layer.id,
        ...(transitionIn ? { transitionIn } : {}),
        ...(transitionOut ? { transitionOut } : {}),
        timeline: { ...layer.timeline, startTime, duration, startFrame, durationInFrames: Math.max(0, endFrame - startFrame) },
        ...(mappedMedia ? { media: mappedMedia } : {}),
        ...(layer.mix ? { mix: {
          ...layer.mix,
          ...(layer.mix.fadeInTime ? { fadeInFrames: toFrames(layer.mix.fadeInTime, profile) } : {}),
          ...(layer.mix.fadeOutTime ? { fadeOutFrames: toFrames(layer.mix.fadeOutTime, profile) } : {})
        } } : {}),
        ...(words ? { words, ...(layer.kind === "caption" ? { text: words.map((word) => word.text).join(" ") } : {}) } : {}),
        ...(context ? { animationContext: {
          ...context,
          localTimeMap: context.localTimeMap ? composeTimeMaps(childClock, context.localTimeMap) : childClock,
          ...(context.sourceTimeMap ? { sourceTimeMap: composeTimeMaps(childClock, context.sourceTimeMap) } : {})
        } } : {}),
        // A stage's owner keeps its own clock: the instance only changes which part of it plays.
        ...(layer.stages ? { stages: layer.stages.map((stage) => (stage.clock ? { ...stage, clock: { ...stage.clock, localTimeMap: composeTimeMaps(childClock, stage.clock.localTimeMap) } } : stage)) } : {})
      };
    });
  });
}

function operationLayers(
  profile: VideoProfile,
  sequence: CompiledSequence,
  // What the sequence says, subcomps included, in the order said: the words a scene hears.
  heard: Caption[],
  operation: PlanOperation,
  sourceOperationId: string,
  start: Rational,
  timelineOffset: Rational,
  captions: CaptionsDeclaration | undefined,
  tracks: Map<string, RenderTrack>,
  visualScope: VisualScope,
  materializationStates: Record<string, MaterializationState>,
  materializations: RenderMaterialization[]
): RenderLayer[] {
  const layers: RenderLayer[] = [];
  const materializationOf = (assetId: string, kind: MaterializedEffectKind, promptHash?: string): MaterializationState | undefined => {
    const state = materializationStates[materializationLookupKey(assetId, kind, usedSourceRangeMs(operation, kind), promptHash)];
    if (!materializations.some((candidate) => candidate.sourceOperationId === sourceOperationId && candidate.kind === kind)) {
      materializations.push({
        kind,
        status: state?.status ?? "missing",
        ...(state?.assetId !== undefined ? { assetId: state.assetId } : {}),
        ...(state?.tier !== undefined ? { tier: state.tier } : {}),
        sourceOperationId
      });
    }
    return state;
  };
  // A cleaned recording runs on its recording's clock and stands in for it once it is here.
  const playCleaned = (layer: RenderLayer & { media: RenderMedia }): RenderLayer & { media: RenderMedia } => {
    const cleanup = operation.mix?.cleanup;
    const kind = VOICE_CLEANUP_KINDS.find((candidate) => operation.effects.some((effect) => effect.kind === candidate));
    const state = kind && operation.source ? materializationOf(operation.source.assetId, kind) : undefined;
    if (!cleanup || state?.status !== "ready" || state.assetId === undefined || state.file === undefined) return layer;
    return { ...layer, media: { ...layer.media, assetId: state.assetId, file: state.file, cleanup } };
  };
  const baseTrackId = operation.trackId ?? defaultTrackId(operation);
  ensureTrack(tracks, trackFor(baseTrackId, operation));

  if (operation.kind === "gap") {
    layers.push(baseLayer(profile, operation, sourceOperationId, "gap", start, operation.duration, baseTrackId, zIndexForTrack(baseTrackId, operation)));
    return layers;
  }

  if (operation.kind === "audio" && operation.source) {
    const audioRange = operation.media?.audio ?? operation.source.range ?? { start: rational(0), end: operation.duration };
    ensureTrack(tracks, trackFor("audio", operation));
    const layer = playCleaned(mediaLayer(profile, operation, sourceOperationId, "audio", "audio", start, audioRange, operation.duration, "audio", visualScope));
    layers.push(operation.mix ? { ...layer, mix: renderMix(operation.mix, profile, operation.clipSpan?.audio) } : layer);
    return layers;
  }

  if ((operation.kind === "clip" || operation.kind === "image") && operation.source) {
    let matte: RenderLayer["matte"];
    let editSubstitution: { assetId: string; file: string; rangeMs?: RenditionRange } | undefined;
    // What a cut-out or an edit is, played backwards: `reversed` stands in for `matte` or `editSubstitution`.
    let reversedMatte: MaterializationState["reversed"];
    let reversedEdit: MaterializationState["reversed"];
    let reversal: { assetId: string; file: string; end: Rational } | undefined;
    for (const kind of MATERIALIZED_EFFECT_KINDS) {
      const effect = operation.effects.find((candidate) => candidate.kind === kind);
      // A cleaned recording stands in for the sound alone (`playCleaned`).
      if (!effect || isVoiceCleanupKind(kind)) {
        continue;
      }
      const policy = MATERIALIZED_EFFECT_POLICIES[kind];
      const prompt = effect.prompt ?? "";
      if (policy.prompt && prompt.trim() === "") {
        continue;
      }
      const promptHash = policy.prompt ? renditionPromptHash(prompt) : undefined;
      const state = materializationOf(operation.source.assetId, kind, promptHash);
      if (state?.status === "ready" && state.assetId !== undefined && state.file !== undefined) {
        if (kind === "edit") {
          reversedEdit = state.reversed;
          editSubstitution = {
            assetId: state.assetId,
            file: state.file,
            ...(state.rangeMs !== undefined ? { rangeMs: state.rangeMs } : {})
          };
        } else if (kind === "reverse") {
          // A rendition that only overlaps the range would put the clip on the wrong frames,
          // and a matte or an edit is timed against the source, so it takes a reversal of its own.
          const timed = operation.effects.some((candidate) => candidate.kind === "background-removal" || (candidate.kind === "edit" && candidate.prompt?.trim()));
          if (state.rangeMs && !state.stale && (!timed || reversedMatte || reversedEdit)) {
            reversal = { assetId: state.assetId, file: state.file, end: rational(state.rangeMs.endMs, 1000) };
          }
        } else {
          reversedMatte = state.reversed;
          matte = {
            assetId: state.assetId,
            file: state.file,
            mode: "luminance",
            tier: state.tier ?? "final",
            startInSourceFrames: Math.round(((state.rangeMs?.startMs ?? 0) / 1000) * toNumber(profile.frameRate)),
            startInSourceTime: rational(state.rangeMs?.startMs ?? 0, 1000),
            ...(state.stale ? { stale: true } : {})
          };
        }
      }
    }

    // A reverse rendition holds its source range backwards, so source time `s` sits at
    // `end - s` in it and the layer plays the rendition forwards. Animation on the source
    // clock keeps reading the authored map.
    const playReverseRendition = (layer: RenderLayer & { media: RenderMedia }, played: typeof reversal, matteLead = rational(0)): RenderLayer & { media: RenderMedia } => {
      const authored = layer.media.timeMap;
      if (!played || !authored) return layer;
      const { end: madeTo, ...file } = played;
      // It can end a frame short of the clip (`renditionCovers`), and its matte before it: both then start with the
      // first frame the two have, so they stay on one clock.
      const end = max(madeTo, add(sourceAt(authored, rational(0)), max(rational(0), matteLead)));
      const timeMap = moveSource(authored, (source) => sub(end, source));
      const first = sourceAt(timeMap, rational(0));
      const firstFrame = toFrames(first, profile);
      return {
        ...layer,
        animationContext: { sequenceStart: operation.start, ...layer.animationContext, sourceTimeMap: authored },
        media: { ...layer.media, ...file, timeMap, sourceStartTime: first, sourceStartFrame: firstFrame, trimBefore: firstFrame, trimAfter: toFrames(sourceAt(timeMap, timeMapDuration(timeMap)), profile) }
      };
    };

    const editTimeMap = editClock(operation, start);
    const visualRange = operation.media?.video ?? operation.source.range ?? { start: rational(0), end: operation.duration };
    const sourceKind = operation.kind === "image" ? "image" : mediaKind(operation.source.file);
    if (sourceKind !== "audio") {
      const editReversal = reversal && reversedEdit ? { assetId: reversedEdit.assetId, file: reversedEdit.file, end: rational(reversedEdit.rangeMs.endMs, 1000) } : undefined;
      // Both hold the source backwards, each from where it ends.
      const matteLead = matte && reversal && reversedMatte ? sub(reversal.end, rational(reversedMatte.rangeMs.endMs, 1000)) : undefined;
      const layer = playReverseRendition(mediaLayer(profile, operation, sourceOperationId, sourceKind, "visual", start, visualRange, operation.duration, baseTrackId, visualScope), editReversal ?? reversal, editReversal ? undefined : matteLead);
      const visualLayer = applyTransitionExtension(layer, operation, start, profile);
      if (editSubstitution && !editReversal) {
        const media = visualLayer.media ?? layer.media;
        // Edit substitutions are artifact-local, so the original-source matte would double-shift.
        layers.push({
          ...visualLayer,
          animationContext: { sequenceStart: operation.start, ...(editTimeMap ? { sourceTimeMap: editTimeMap } : media.timeMap ? { sourceTimeMap: media.timeMap } : {}) },
          media: {
            ...shiftMediaSource(media, rational(editSubstitution.rangeMs?.startMs ?? 0, 1000), profile),
            assetId: editSubstitution.assetId,
            file: editSubstitution.file
          }
        });
      } else {
        if (matte && reversedMatte && matteLead) {
          matte = { ...matte, assetId: reversedMatte.assetId, file: reversedMatte.file, startInSourceTime: matteLead, startInSourceFrames: Math.round(toNumber(matteLead) * toNumber(profile.frameRate)) };
        }
        layers.push(matte && !editReversal ? { ...visualLayer, matte } : visualLayer);
      }
    }

    const audioRange = operation.media?.audio;
    if (audioRange && sourceKind !== "image") {
      const videoRange = operation.media?.video ?? visualRange;
      const timeMap = operationTimeMap(operation);
      const signedRate = timeMap ? timeMapRate(timeMap) : rational(1);
      const rate = signedRate && signedRate.num !== 0 ? rational(Math.abs(signedRate.num), signedRate.den) : undefined;
      if (!rate && (cmp(audioRange.start, videoRange.start) !== 0 || cmp(audioRange.end, videoRange.end) !== 0)) {
        throw new Error(`J/L audio extensions for "${operation.id}" require a constant time map.`);
      }
      const inverseRate = rate ? rational(rate.den, rate.num) : undefined;
      const sourceLead = signedRate && signedRate.num < 0 ? sub(audioRange.end, videoRange.end) : sub(videoRange.start, audioRange.start);
      const timelineLead = inverseRate ? mul(sourceLead, inverseRate) : rational(0);
      const audioStart = sub(start, timelineLead);
      ensureTrack(tracks, trackFor("audio", operation));
      const audioDuration = inverseRate ? mul(durationOf(audioRange), inverseRate) : operation.duration;
      const layer = playCleaned(playReverseRendition(mediaLayer(profile, operation, `${sourceOperationId}:audio`, "audio", "audio", audioStart, audioRange, audioDuration, "audio", visualScope), reversal));
      // A J cut brings the sound in before the picture and an L cut holds it after.
      const extended = cmp(timelineLead, rational(0)) !== 0 || cmp(audioDuration, operation.duration) !== 0;
      const cut = extended ? { start: sub(rational(0), timelineLead), end: sub(audioDuration, timelineLead) } : undefined;
      layers.push(operation.mix ? { ...layer, mix: renderMix(operation.mix, profile, cut) } : layer);
    }
  }

  if ((operation.kind === "title" || operation.kind === "text") && operation.text) {
    layers.push(applyTransitionExtension({
      ...baseLayer(profile, operation, sourceOperationId, operation.kind, start, operation.duration, baseTrackId, zIndexForTrack(baseTrackId, operation)),
      text: operation.text,
      visual: visualFor(operation, visualScope)
    }, operation, start, profile));
  }

  // A draft plays as its words on black: the place its paragraph takes until it is recorded.
  if (operation.kind === "draft" && operation.text) {
    layers.push({
      ...baseLayer(profile, operation, sourceOperationId, "text", start, operation.duration, baseTrackId, zIndexForTrack(baseTrackId, operation)),
      text: operation.text,
      visual: {
        ...visualFor(operation, visualScope),
        typography: { fontSize: Math.round(Math.min(profile.width, profile.height) * 0.05), fontWeight: 400, lineHeight: 1.4, color: "#a3a3a3", textShadow: "none" }
      }
    });
  }

  if (operation.kind === "shape" && operation.shape) {
    layers.push(applyTransitionExtension({
      ...baseLayer(profile, operation, sourceOperationId, "shape", start, operation.duration, baseTrackId, zIndexForTrack(baseTrackId, operation)),
      shape: operation.shape,
      visual: visualFor(operation, visualScope)
    }, operation, start, profile));
  }

  if (operation.kind === "group") {
    layers.push({
      ...baseLayer(profile, operation, sourceOperationId, "group", start, operation.duration, baseTrackId, zIndexForTrack(baseTrackId, operation)),
      visual: visualFor(operation, visualScope)
    });
  }

  if (operation.kind === "component" && operation.component) {
    const layer = baseLayer(profile, operation, sourceOperationId, "component", start, operation.duration, baseTrackId, zIndexForTrack(baseTrackId, operation));
    layers.push(applyTransitionExtension({
      ...layer,
      component: operation.component,
      words: layerWords(spokenDuring(heard, operation), timelineOffset, layer.timeline.startFrame, profile, layer.timeline.startTime),
      visual: visualFor(operation, visualScope)
    }, operation, start, profile));
  }

  if (captions && showsCaptions(operation, captions)) {
    for (const [index, group] of chunkCaptionGroups(operation.captions ?? [], captionPaging(captions)).entries()) {
      const [first, ...rest] = group;
      const last = rest.at(-1) ?? first;
      const captionStart = add(timelineOffset, first.start);
      const chunkDuration = sub(add(last.start, last.duration), first.start);
      ensureTrack(tracks, trackFor("captions", operation));
      const layer = baseLayer(profile, operation, `${sourceOperationId}:caption:${index}`, "caption", captionStart, chunkDuration, "captions", zIndexForTrack("captions"));
      layers.push({
        ...layer,
        text: group.map((word) => word.text).join(" "),
        words: layerWords(group, timelineOffset, layer.timeline.startFrame, profile, layer.timeline.startTime),
        component: { name: captions.component, props: captions.props },
        effects: [],
        visual: { objectFit: "cover", opacity: 1, blendMode: "normal", ...(captions.offsetY !== undefined ? { transform: { y: captions.offsetY } } : {}) },
        sourceMap: first.sourceMap,
        animationContext: { sequenceStart: first.start, sequenceDuration: sequence.duration }
      });
    }
  }

  return layers.filter((layer) => operation.duration.num === 0 || layer.timeline.duration === undefined || layer.timeline.duration.num > 0);
}

// Quantize absolute word edges, then rebase onto the layer: a caption chunk's first word
// starts at 0 and its last abuts the layer end, so rounding never drifts inside the chunk.
function layerWords(words: Caption[], timelineOffset: Rational, layerStartFrame: number, profile: VideoProfile, layerStartTime?: Rational): RenderCaptionWord[] {
  return words.map((word) => {
    const wordStartFrame = sampleBoundary(add(timelineOffset, word.start), profile);
    const wordEndFrame = sampleBoundary(add(timelineOffset, add(word.start, word.duration)), profile);
    return {
      text: word.text,
      startTime: sub(add(timelineOffset, word.start), layerStartTime ?? rational(layerStartFrame * profile.frameRate.den, profile.frameRate.num)),
      duration: word.duration,
      startFrame: wordStartFrame - layerStartFrame,
      durationInFrames: Math.max(1, wordEndFrame - wordStartFrame)
    };
  });
}

function mediaLayer(
  profile: VideoProfile,
  operation: PlanOperation,
  id: string,
  kind: "video" | "image" | "audio",
  stream: RenderMedia["stream"],
  start: Rational,
  sourceRange: TimeRange,
  duration: Rational,
  trackId: string,
  visualScope: VisualScope
): RenderLayer & { media: RenderMedia } {
  const operationMap = operationTimeMap(operation);
  const signedRate = operationMap ? timeMapRate(operationMap) : rational(1);
  const rate = signedRate && signedRate.num !== 0 ? rational(Math.abs(signedRate.num), signedRate.den) : undefined;
  const clippedLead = leadBeforeSequence(start);
  // Backwards, what is cut off first is the end of the source.
  const backwards = signedRate !== undefined && signedRate.num < 0;
  const clippedSource = rate ? mul(clippedLead, rate) : rational(0);
  const sourceStart = backwards ? sourceRange.start : add(sourceRange.start, clippedSource);
  const sourceEnd = backwards ? sub(sourceRange.end, clippedSource) : sourceRange.end;
  const trimBefore = toFrames(sourceStart, profile);
  const base = baseLayer(profile, operation, id, kind, start, duration, trackId, zIndexForTrack(trackId, operation));
  // The timeline quantizes its own end, so a source window as long as the layer must span the
  // same frame count — rounded separately it can end a frame early and the last frame is blank.
  const trimAfter = rate && cmp(rate, rational(1)) === 0 && cmp(durationOf(sourceRange), duration) === 0 ? trimBefore + base.timeline.durationInFrames : toFrames(sourceEnd, profile);
  const timeMap = rate
    ? constantTimeMap({ start: sourceStart, end: sourceEnd }, rate, backwards)
    : operationMap;
  const layer: RenderLayer & { media: RenderMedia } = {
    ...base,
    ...(operation.source ? { source: operation.source } : {}),
    media: {
      assetId: operation.source?.assetId ?? "",
      file: operation.source?.file ?? "",
      stream,
      sourceStartFrame: trimBefore,
      sourceStartTime: sourceStart,
      ...(operation.source?.frameRate ? { sourceFrameRate: operation.source.frameRate } : {}),
      trimBefore,
      trimAfter,
      audio: stream === "audio",
      ...(timeMap ? { timeMap } : {}),
      ...(rate ? { playbackRate: toNumber(rate) } : {}),
      ...(stream === "visual" && operation.source?.log ? { log: operation.source.log } : {})
    }
  };
  return kind === "audio"
    ? layer
    : {
        ...layer,
        visual: visualFor(operation, visualScope)
      };
}

/** How much of a span starting at `start` falls before the sequence does, and is cut off its layer. */
function leadBeforeSequence(start: Rational): Rational {
  return cmp(start, rational(0)) < 0 ? sub(rational(0), start) : rational(0);
}

/** A clip's edit clock as its layers join it: one cut off at the sequence's start joins as far in as its media does. */
function editClock(operation: PlanOperation, start: Rational): TimeMap | undefined {
  const lead = leadBeforeSequence(start);
  if (!operation.editTimeMap || lead.num === 0) return operation.editTimeMap;
  return composeTimeMaps(constantTimeMap({ start: lead, end: add(lead, operation.duration) }), operation.editTimeMap);
}

/** The same media read from a file whose first frame is `shift` into the source. */
function shiftMediaSource(media: RenderMedia, shift: Rational, profile: VideoProfile): RenderMedia {
  const frames = toFrames(shift, profile);
  return {
    ...media,
    sourceStartFrame: Math.max(0, media.sourceStartFrame - frames),
    ...(media.sourceStartTime ? { sourceStartTime: sub(media.sourceStartTime, shift) } : {}),
    ...(media.timeMap ? { timeMap: moveSource(media.timeMap, (source) => sub(source, shift)) } : {}),
    trimBefore: Math.max(0, media.trimBefore - frames),
    ...(media.trimAfter !== undefined ? { trimAfter: Math.max(0, media.trimAfter - frames) } : {})
  };
}

/**
 * Layers of an asset played from stretches read the stretch that holds the whole span of source
 * they play, from that file's time 0 at the stretch's start. Animation keeps the source clock. A
 * matte is timed against the whole file, so a stretch cannot carry one.
 */
function readFileStretches(layers: RenderLayer[], fileStretches: Record<string, FileStretch[]>, profile: VideoProfile): RenderLayer[] {
  return layers.map((layer) => {
    if (layer.kind === "image") return layer;
    const stretches = layer.media ? fileStretches[layer.media.assetId] : undefined;
    if (!layer.media || !stretches) return layer;
    if (layer.matte) throw new Error(`Asset "${layer.media.assetId}" is played from stretches of its source and cannot carry a matte.`);
    if (!layer.media.timeMap) throw new Error(`Asset "${layer.media.assetId}" is played from stretches, but layer "${layer.id}" plays no span of its source.`);
    const span = sourceSpan(layer.media.timeMap);
    const stretch = stretches.find((candidate) => cmp(candidate.start, span.start) <= 0 && cmp(candidate.end, span.end) >= 0);
    if (!stretch) {
      throw new Error(`Layer "${layer.id}" plays ${toNumber(span.start)}s–${toNumber(span.end)}s of asset "${layer.media.assetId}", which none of its stretches holds.`);
    }
    const context = layer.animationContext;
    const sourceTimeMap = context?.sourceTimeMap ?? layer.media.timeMap;
    return {
      ...layer,
      ...(context ? { animationContext: { ...context, ...(sourceTimeMap ? { sourceTimeMap } : {}) } } : {}),
      media: { ...shiftMediaSource(layer.media, stretch.start, profile), file: stretch.file, stretch: stretch.file }
    };
  });
}

/** The span of source a time map plays, earliest first whichever way it plays. */
function sourceSpan(map: TimeMap): TimeRange {
  const bounds = timeMapBounds(map);
  return cmp(bounds.start, bounds.end) <= 0 ? bounds : { start: bounds.end, end: bounds.start };
}

/**
 * The stretches of each asset's source a graph plays, in seconds: every media layer's source span,
 * picture and sound, widened by `handle` on both sides and kept inside the source, with spans
 * closer than `join` merged into one. A host that plays stretches instead of whole sources (a
 * render cutting them out, a player fetching excerpts) reads these. `lead` says how much of its
 * source a layer's sound is heard for before it comes in: the mixer's `sourceLead`, or none where
 * nothing is heard. `longest` is the longest stretch the host can bring, in whole seconds from the
 * one it starts in to the one it ends in: lead and handles then take only what a layer's own span
 * leaves of it, and spans that would be longer together stay apart.
 */
export function playedStretches(graph: RenderGraph, options: { handle: number; join: number; lead: (layer: RenderLayer) => number; longest?: number }): Record<string, Array<{ start: number; end: number }>> {
  const { longest = Infinity } = options;
  const spans = new Map<string, Array<{ start: number; end: number }>>();
  for (const layer of graph.layers) {
    if (layer.kind === "image" || !layer.media?.timeMap) continue;
    const span = sourceSpan(layer.media.timeMap);
    const list = spans.get(layer.media.assetId) ?? [];
    const [from, to] = [toNumber(span.start), toNumber(span.end)];
    const end = Math.max(to, Math.min(to + options.handle, Math.floor(from) + longest));
    const start = Math.min(from, Math.max(0, from - options.lead(layer) - options.handle, Math.ceil(end) - longest));
    list.push({ start, end });
    spans.set(layer.media.assetId, list);
  }
  return Object.fromEntries([...spans].map(([assetId, list]) => {
    const merged: Array<{ start: number; end: number }> = [];
    for (const span of [...list].sort((left, right) => left.start - right.start)) {
      const last = merged[merged.length - 1];
      if (last && span.start - last.end < options.join && Math.ceil(Math.max(last.end, span.end)) - Math.floor(last.start) <= longest) last.end = Math.max(last.end, span.end);
      else merged.push({ ...span });
    }
    return [assetId, merged];
  }));
}

function applyTransitionExtension(layer: RenderLayer, operation: PlanOperation, operationStart: Rational, profile: VideoProfile): RenderLayer {
  // A layer a transition extends reaches its window's edge: in whole frames, and exactly in time.
  const frameTime = (frame: number) => rational(frame * profile.frameRate.den, profile.frameRate.num);
  let next = layer;
  if (operation.transitionOut) {
    const boundary = add(operationStart, operation.duration);
    const window = transitionWindow(boundary, operation.transitionOut, profile);
    const transitionOut = renderTransition(operation.transitionOut, boundary, window, profile);
    const layerEndFrame = next.timeline.startFrame + next.timeline.durationInFrames;
    const deltaAfter = window.startFrame + window.durationInFrames - layerEndFrame;
    const layerEnd = add(next.timeline.startTime ?? frameTime(next.timeline.startFrame), next.timeline.duration ?? frameTime(next.timeline.durationInFrames));
    const after = sub(transitionOut.windowEndTime, layerEnd);
    next = {
      ...next,
      timeline: {
        ...next.timeline,
        ...(next.timeline.duration ? { duration: add(next.timeline.duration, after) } : {}),
        durationInFrames: next.timeline.durationInFrames + deltaAfter
      },
      ...(next.media && next.kind !== "image"
        ? {
            media: {
              ...next.media,
              trimAfter: (next.media.trimAfter ?? 0) + deltaAfter,
              ...(next.media.timeMap ? { timeMap: extendTimeMap(next.media.timeMap, rational(0), after) } : {})
            }
          }
        : {}),
      transitionOut
    };
  }

  if (operation.transitionIn) {
    const window = transitionWindow(operationStart, operation.transitionIn, profile);
    const transitionIn = renderTransition(operation.transitionIn, operationStart, window, profile);
    const deltaBefore = next.timeline.startFrame - window.startFrame;
    const before = sub(next.timeline.startTime ?? frameTime(next.timeline.startFrame), transitionIn.windowStartTime);
    next = {
      ...next,
      timeline: {
        ...next.timeline,
        startTime: transitionIn.windowStartTime,
        ...(next.timeline.duration ? { duration: add(next.timeline.duration, before) } : {}),
        startFrame: window.startFrame,
        durationInFrames: next.timeline.durationInFrames + deltaBefore
      },
      ...(next.media && next.kind !== "image"
        ? {
            media: {
              ...next.media,
              trimBefore: next.media.trimBefore - deltaBefore,
              sourceStartFrame: next.media.sourceStartFrame - deltaBefore,
              ...(next.media.sourceStartTime ? { sourceStartTime: sub(next.media.sourceStartTime, before) } : {}),
              ...(next.media.timeMap ? { timeMap: extendTimeMap(next.media.timeMap, before, rational(0)) } : {})
            }
          }
        : {}),
      transitionIn
    };
  }

  return next;
}

function extendTimeMap(map: NonNullable<RenderMedia["timeMap"]>, before: Rational, after: Rational) {
  return composeTimeMaps(constantTimeMap({ start: sub(rational(0), before), end: add(timeMapDuration(map), after) }), map);
}

function renderTransition(
  spec: NonNullable<PlanOperation["transitionIn"]>,
  boundary: Rational,
  window: { startFrame: number; durationInFrames: number; halfFrames: number },
  profile: VideoProfile
): RenderTransition {
  const half = rational(window.halfFrames * profile.frameRate.den, profile.frameRate.num);
  return {
    id: spec.id,
    kind: spec.kind,
    ...(spec.easing !== undefined ? { easing: spec.easing } : {}),
    ...(spec.params !== undefined ? { params: spec.params } : {}),
    windowStartTime: sub(boundary, half),
    windowEndTime: add(boundary, half),
    windowStartFrame: window.startFrame,
    windowDurationInFrames: window.durationInFrames
  };
}

function transitionWindow(boundary: Rational, spec: NonNullable<PlanOperation["transitionIn"]>, profile: VideoProfile): { startFrame: number; durationInFrames: number; halfFrames: number } {
  const frame = boundaryFrame(boundary, profile);
  const halfFrames = Math.round(toFrames(spec.duration, profile) / 2);
  // The window is forced to an even frame count so both sides agree exactly.
  return { startFrame: frame - halfFrames, durationInFrames: 2 * halfFrames, halfFrames };
}

function boundaryFrame(boundary: Rational, profile: VideoProfile): number {
  return toFrames(boundary, profile);
}

function visualFor(operation: PlanOperation, scope: VisualScope): RenderVisual {
  const fit = operation.visual?.fit ?? scope.fit ?? "cover";
  const opacity = operation.visual?.opacity ?? 1;
  const blendMode = operation.visual?.blendMode ?? "normal";
  const rect = placementRect(scope, operation.visual);
  return {
    objectFit: fit,
    opacity,
    blendMode,
    ...(operation.visual?.lut !== undefined ? { lut: operation.visual.lut } : {}),
    ...(operation.transform ? { transform: operation.transform } : {}),
    ...(operation.layout ? { layout: operation.layout } : {}),
    ...(operation.style ? { style: operation.style } : {}),
    ...(operation.typography ? { typography: operation.typography } : {}),
    ...(operation.backdrop ? { backdrop: operation.backdrop } : {}),
    ...(operation.animations ? { animations: operation.animations } : {}),
    ...(rect ? { placement: { rect } } : {})
  };
}

function placementRect(scope: VisualScope, visual: VisualIntent | undefined): RenderRect | undefined {
  const local = visual?.region === undefined ? undefined : rectForRegion(visual.region);
  if (scope.rect && local) {
    return composeRect(scope.rect, local);
  }
  if (scope.rect) {
    return scope.rect;
  }
  return local;
}

function scopeForSequence(parent: VisualScope, visual: VisualIntent | undefined): VisualScope {
  const rect = placementRect(parent, visual);
  const fit = visual?.fit ?? parent.fit;
  return {
    ...(rect ? { rect } : {}),
    ...(fit ? { fit } : {})
  };
}

function rectForRegion(region: VisualIntent["region"]): RenderRect {
  if (!region) {
    return FULL_RECT;
  }
  if (typeof region !== "string") {
    return region;
  }
  switch (region) {
    case "left":
      return { x: 0, y: 0, width: 0.5, height: 1 };
    case "right":
      return { x: 0.5, y: 0, width: 0.5, height: 1 };
    case "top":
      return { x: 0, y: 0, width: 1, height: 0.5 };
    case "bottom":
      return { x: 0, y: 0.5, width: 1, height: 0.5 };
    case "pip-top-left":
      return { x: PIP_MARGIN, y: PIP_MARGIN, width: PIP_WIDTH, height: PIP_HEIGHT };
    case "pip-top-right":
      return { x: 1 - PIP_MARGIN - PIP_WIDTH, y: PIP_MARGIN, width: PIP_WIDTH, height: PIP_HEIGHT };
    case "pip-bottom-left":
      return { x: PIP_MARGIN, y: 1 - PIP_MARGIN - PIP_HEIGHT, width: PIP_WIDTH, height: PIP_HEIGHT };
    case "pip-bottom-right":
      return { x: 1 - PIP_MARGIN - PIP_WIDTH, y: 1 - PIP_MARGIN - PIP_HEIGHT, width: PIP_WIDTH, height: PIP_HEIGHT };
    case "full":
      return FULL_RECT;
  }
}

function composeRect(outer: RenderRect, inner: RenderRect): RenderRect {
  return {
    x: outer.x + inner.x * outer.width,
    y: outer.y + inner.y * outer.height,
    width: outer.width * inner.width,
    height: outer.height * inner.height
  };
}

function sampleBoundary(time: Rational, profile: VideoProfile): number {
  const frames = mul(time, profile.frameRate);
  return Math.ceil(frames.num / frames.den);
}

function baseLayer(
  profile: VideoProfile,
  operation: PlanOperation,
  id: string,
  kind: RenderLayer["kind"],
  start: Rational,
  duration: Rational,
  trackId: string,
  zIndex: number
): RenderLayer {
  // A frame samples its exact timestamp; half-open authored spans begin/end at the first grid sample at or after each boundary.
  const startFrame = Math.max(0, sampleBoundary(start, profile));
  const endFrame = sampleBoundary(add(start, duration), profile);
  const ownChain = operation.visualEffects && (plainChain(operation.visualEffects) ?? layGrade(operation.visualEffects).own);
  return {
    id,
    sourceOperationId: operation.id,
    kind,
    sequenceId: operation.sequenceId,
    timeline: {
      startTime: cmp(start, rational(0)) < 0 ? rational(0) : start,
      duration: sub(add(start, duration), cmp(start, rational(0)) < 0 ? rational(0) : start),
      startFrame,
      durationInFrames: Math.max(0, endFrame - startFrame),
      trackId,
      lane: operation.lane,
      zIndex
    },
    effects: operation.effects,
    ...(ownChain ? { visualEffects: ownChain } : {}),
    ...(operation.masks ? { masks: operation.masks } : {}),
    origin: operation.origin,
    sourceMap: operation.sourceMap
  };
}

function ensureTrack(tracks: Map<string, RenderTrack>, track: RenderTrack): void {
  if (!tracks.has(track.id)) tracks.set(track.id, track);
}

function trackFor(id: string, operation: PlanOperation): RenderTrack {
  const role = roleForTrack(id, operation);
  return { id, role, zIndex: zIndexForTrack(id) };
}

function roleForTrack(id: string, operation: PlanOperation): RenderTrack["role"] {
  if (id === "storyline") return "storyline";
  if (id === "audio" || id === "music") return "audio";
  if (id === "captions") return "captions";
  if (id === "graphics" || operation.kind === "component" || operation.kind === "title" || operation.kind === "text" || operation.kind === "shape") return "graphics";
  return "video";
}

function defaultTrackId(operation: PlanOperation): string {
  if (operation.kind === "audio") return "audio";
  if (operation.track === "storyline") return "storyline";
  if (operation.kind === "component" || operation.kind === "title" || operation.kind === "text" || operation.kind === "shape") return "graphics";
  return "v2";
}

function nextGroupZIndex(operations: PlanOperation[], parent: PlanOperation, inheritedUpper: number | undefined): number {
  const lower = zIndexForTrack(parent.trackId ?? defaultTrackId(parent), parent);
  const next = operations
    .filter((operation) => operation !== parent)
    .map((operation) => zIndexForTrack(operation.trackId ?? defaultTrackId(operation), operation))
    .filter((zIndex) => zIndex > lower)
    .sort((left, right) => left - right)[0];
  const bound = inheritedUpper !== undefined && inheritedUpper > lower ? inheritedUpper : undefined;
  if (next !== undefined) return bound === undefined ? next : Math.min(next, bound);
  return bound ?? lower + 1;
}

function rebaseLayers(layers: RenderLayer[], lower: number, upper: number): RenderLayer[] {
  // Captions keep the root's caption band: they draw above everything, whichever subcomp says them.
  const stacked = layers.filter((layer) => layer.kind !== "caption");
  if (stacked.length === 0) return layers;
  const sorted = [...stacked].sort(compareRenderLayers);
  const bound = upper > lower ? upper : lower + 1;
  const step = (bound - lower) / (sorted.length + 1);
  return [
    ...sorted.map((layer, index) => ({
      ...layer,
      timeline: { ...layer.timeline, zIndex: lower + step * (index + 1) }
    })),
    ...layers.filter((layer) => layer.kind === "caption")
  ];
}

/** Where an operation's layers stack among the others of its sequence. */
export function layerZIndex(operation: PlanOperation): number {
  return zIndexForTrack(operation.trackId ?? defaultTrackId(operation), operation);
}

function zIndexForTrack(trackId: string, operation?: PlanOperation): number {
  if (operation?.track === "connected" && operation.kind !== "audio" && trackId !== "audio" && trackId !== "music" && operation.lane > 0) {
    // Connected rows are the canonical visual stack: the compiler derives each row from
    // overlap and role, so the row a clip sits on is also its compositing order.
    return STORYLINE_Z_INDEX + operation.lane;
  }
  if (trackId === "storyline") return STORYLINE_Z_INDEX;
  if (trackId === "v2") return 20;
  if (trackId === "graphics") return 30;
  if (trackId === "captions") return Number.MAX_SAFE_INTEGER;
  if (trackId === "audio") return 0;
  if (trackId === "music") return 1;
  return 20 + stableTrackOffset(trackId);
}

function stableTrackOffset(trackId: string): number {
  let value = 0;
  for (const char of trackId) value += char.charCodeAt(0);
  return value % 10;
}

/**
 * Every LUT file some effect chains sample, once each. A `lut=` grade arrives as its item's
 * chain's first lut effect, so the chains are all there is to read.
 */
export function effectLutFiles(effects: Iterable<GradeEffect>): string[] {
  return [...new Set(flatEffects([...effects]).flatMap((effect) => (effect.kind === "lut" ? [effect.file] : [])))];
}

/** The operations of the plan the graph plays: what a sequence nothing places holds, or is switched off, is in none of its layers. */
export function playedOperations(plan: Pick<CompiledPlan, "sequences">, graph: Pick<RenderGraph, "layers">): PlanOperation[] {
  const played = new Set(graph.layers.map((layer) => JSON.stringify([layer.sequenceId, layer.sourceOperationId])));
  return plan.sequences.flatMap((sequence) => sequence.operations.filter((operation) => played.has(JSON.stringify([operation.sequenceId, operation.id]))));
}

/** The assets whose cleaned voice (`<Asset cleanup>`) the graph plays: a render of it needs those, and no others. */
export function cleanedAssets(graph: Pick<RenderGraph, "layers">): Set<string> {
  return new Set(graph.layers.flatMap((layer) =>
    layer.kind === "audio" && layer.source && layer.effects.some((effect) => isVoiceCleanupKind(effect.kind)) ? [layer.source.assetId] : []));
}

/** The order layers stack in, bottom first: z, then row, then start, then id. */
export function compareRenderLayers(left: RenderLayer, right: RenderLayer): number {
  return (
    left.timeline.zIndex - right.timeline.zIndex ||
    left.timeline.lane - right.timeline.lane ||
    left.timeline.startFrame - right.timeline.startFrame ||
    left.id.localeCompare(right.id)
  );
}

function renderMix(mix: AudioMix, profile: VideoProfile, fadeSpan?: TimeRange): RenderAudioMix {
  return {
    role: mix.role,
    volume: mix.volume,
    ...(mix.bus ? { bus: mix.bus } : {}),
    ...(mix.channels ? { channels: mix.channels } : {}),
    ...(mix.automation ? { automation: mix.automation } : {}),
    ...(mix.gain !== undefined ? { gain: mix.gain } : {}),
    ...(mix.pan !== undefined ? { pan: mix.pan } : {}),
    ...(mix.pitch !== undefined ? { pitch: mix.pitch } : {}),
    ...(mix.mute !== undefined ? { mute: mix.mute } : {}),
    ...(mix.duck !== undefined ? { duck: mix.duck } : {}),
    ...(mix.autoLevel ? { autoLevel: mix.autoLevel } : {}),
    ...(mix.processors ? { processors: mix.processors } : {}),
    ...(mix.fadeIn ? { fadeInFrames: toFrames(mix.fadeIn, profile), fadeInTime: mix.fadeIn } : {}),
    ...(mix.fadeOut ? { fadeOutFrames: toFrames(mix.fadeOut, profile), fadeOutTime: mix.fadeOut } : {}),
    ...(fadeSpan && (mix.fadeIn || mix.fadeOut) ? { fadeSpan } : {})
  };
}
