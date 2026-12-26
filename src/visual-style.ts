import { evaluateAnimations } from "./animation.js";
import { motionPresetForEffect, type MotionPreset } from "./motion-presets.js";
import { add, cmp, frameTime, fromDecimal, mul, parseDuration, rational, sub, toFrames, toNumber } from "./rational.js";
import { constantTimeMap, localTimesAtSource, operationTimeMap, sourceAt } from "./time-map.js";
import type { AnimationContext, AnimationIntent, CropInsets, JsonValue, Keyframe, LayoutIntent, PlanOperation, Rational, RenderEffectNode, RenderLayer, RenderVisual, StyleIntent, TimeMap, TransformIntent, VideoProfile, VisualEffect } from "./types.js";

export type ResolvedVisualStyle = {
  transform?: string;
  transformOrigin?: string;
  clipPath?: string;
  opacity?: number;
  mixBlendMode?: string;
  borderRadius?: string;
  background?: string;
  border?: string;
  boxShadow?: string;
  filter?: string;
};

interface VisualStyleState {
  transform: TransformIntent;
  layout: LayoutIntent;
  style: StyleIntent;
  opacity?: number;
  mixBlendMode?: string;
}

/** What carries a resolvable visual style: a layer, or a group drawn as one picture. */
export type VisualStyleSubject = Pick<RenderLayer, "timeline" | "animationContext" | "profile"> & {
  visual?: Pick<RenderVisual, "opacity" | "blendMode" | "transform" | "layout" | "style" | "animations">;
  effects?: readonly RenderEffectNode[];
  visualEffects?: readonly VisualEffect[];
};

export function resolveVisualStyle(layer: VisualStyleSubject, frameInLayer: number, profile: VideoProfile): ResolvedVisualStyle {
  const state = staticState(layer);
  const rootLocal = frameTime(frameInLayer, profile);
  const timing = layerAnimationContext(layer, projectedLayerLocalTime(layer, rootLocal, profile), profile);
  applyAnimatedValues(state, evaluateAnimations(layer.visual?.animations, timing.frame, timing.durationFrames, timing.profile, timing.context));
  applyAnimatedValues(state, evaluateMotionEffects(layer.effects ?? [], timing.frame, timing.durationFrames, timing.profile, timing.duration));
  if (layer.visualEffects?.length) {
    delete state.style.filterBlur;
    delete state.style.filterBrightness;
    delete state.style.filterContrast;
  }
  return styleFromState(state, timing.profile);
}

/** Convert a frame-window offset to exact elapsed time since the authored layer start. */
export function projectedLayerLocalTime(layer: Pick<RenderLayer, "timeline">, frameLocal: Rational, profile: VideoProfile): Rational {
  if (!layer.timeline.startTime) return frameLocal;
  const gridStart = rational(layer.timeline.startFrame * profile.frameRate.den, profile.frameRate.num);
  return add(frameLocal, sub(gridStart, layer.timeline.startTime));
}

/** Resolve exact root-local seconds onto the authored local, sequence and source clocks. */
export function layerAnimationContext(layer: Pick<RenderLayer, "profile" | "animationContext" | "timeline">, rootLocal: Rational, profile: VideoProfile) {
  const owningProfile = layer.profile ?? profile;
  const secondsPerFrame = rational(profile.frameRate.den, profile.frameRate.num);
  const context = layer.animationContext;
  const local = context?.localTimeMap ? sourceAt(context.localTimeMap, rootLocal) : rootLocal;
  const duration = context?.localDuration ?? mul(rational(layer.timeline.durationInFrames), secondsPerFrame);
  const owningFrame = toNumber(local) * toNumber(owningProfile.frameRate);
  const owningDurationFrames = toNumber(duration) * toNumber(owningProfile.frameRate);
  const resolved: AnimationContext = {
    local,
    sequence: add(context?.sequenceStart ?? mul(rational(layer.timeline.startFrame), secondsPerFrame), local),
    ...(context?.sourceTimeMap ? { source: sourceAt(context.sourceTimeMap, rootLocal) } : {}),
    ...(context?.sequenceDuration ? { sequenceDuration: context.sequenceDuration } : {}),
    ...(context?.sourceDuration ? { sourceDuration: context.sourceDuration } : {})
  };
  return { context: resolved, profile: owningProfile, frame: owningFrame, duration, durationFrames: owningDurationFrames };
}

/** Inspect an authored operation using the same clocks consumed by its rendered layers. */
export function operationAnimationContext(operation: PlanOperation, local: Rational, profile: VideoProfile, sequenceDuration?: Rational) {
  const map = operation.editTimeMap ?? operationTimeMap(operation);
  const sourceDuration = operation.editTimeMap ? operation.logicalSourceDuration : operation.source?.duration;
  const clock = operation.clipSpan ?? operation;
  const lead = sub(operation.start, clock.start);
  return layerAnimationContext({
    profile,
    timeline: { startFrame: 0, durationInFrames: Math.max(1, Math.round(toNumber(operation.duration) * toNumber(profile.frameRate))), lane: operation.lane, trackId: operation.trackId ?? operation.track, zIndex: 0 },
    animationContext: { sequenceStart: clock.start, localDuration: clock.duration,
      ...(cmp(lead, rational(0)) !== 0 ? { localTimeMap: constantTimeMap({ start: lead, end: add(lead, operation.duration) }) } : {}),
      ...(sequenceDuration ? { sequenceDuration } : {}), ...(map ? { sourceTimeMap: map } : {}), ...(sourceDuration ? { sourceDuration } : {}) }
  }, local, profile);
}

function staticState(layer: VisualStyleSubject): VisualStyleState {
  const style = { ...(layer.visual?.style ?? {}) };
  const state: VisualStyleState = {
    transform: { ...(layer.visual?.transform ?? {}) },
    layout: { ...(layer.visual?.layout ?? {}) },
    style
  };

  if (layer.visual?.opacity !== undefined) {
    state.opacity = layer.visual.opacity;
  }
  if (layer.visual?.blendMode !== undefined) {
    state.mixBlendMode = layer.visual.blendMode;
  }
  if (style.opacity !== undefined) {
    state.opacity = style.opacity;
  }
  if (style.blendMode !== undefined) {
    state.mixBlendMode = style.blendMode;
  }

  return state;
}

function evaluateMotionEffects(
  effects: readonly RenderEffectNode[],
  frameInLayer: number,
  layerDurationFrames: number,
  profile: VideoProfile,
  layerDuration: Rational
): Record<string, JsonValue> {
  const values: Record<string, JsonValue> = {};
  for (const effect of effects) {
    const preset = motionPresetForEffect(effect);
    if (!preset) {
      continue;
    }
    const window = activeWindow(preset, frameInLayer, layerDurationFrames, profile);
    if (!window) {
      continue;
    }
    // Keep authored durations exact: repeating seconds cannot safely round-trip through a decimal.
    const duration = window.durationFrames === layerDurationFrames ? layerDuration : rational(window.durationFrames * profile.frameRate.den, profile.frameRate.num);
    Object.assign(values, evaluateAnimations(presetAnimations(preset, duration), window.frame, window.durationFrames, profile));
  }
  return values;
}

function activeWindow(
  preset: MotionPreset,
  frameInLayer: number,
  layerDurationFrames: number,
  profile: VideoProfile
): { frame: number; durationFrames: number } | undefined {
  const durationFrames =
    preset.window === "full" ? layerDurationFrames : Math.min(layerDurationFrames, Math.round((preset.durationSeconds ?? 0) * toNumber(profile.frameRate)));
  if (durationFrames <= 0) {
    return undefined;
  }

  if (preset.window === "full") {
    return { frame: clamp(frameInLayer, 0, durationFrames), durationFrames };
  }

  const startFrame = preset.window === "end" ? layerDurationFrames - durationFrames : 0;
  const endFrame = startFrame + durationFrames;
  if (frameInLayer < startFrame || frameInLayer > endFrame) {
    return undefined;
  }
  return { frame: frameInLayer - startFrame, durationFrames };
}

function presetAnimations(preset: MotionPreset, duration: Rational) {
  return preset.tracks.map((track) => ({
    property: track.property,
    domain: "local" as const,
    keys: track.keys.map((key) => presetKeyframe(key, duration))
  }));
}

function presetKeyframe(key: MotionPreset["tracks"][number]["keys"][number], duration: Rational): Keyframe {
  const at = mul(fromDecimal(key.at), duration);
  return key.easing === undefined ? { at, value: key.value } : { at, value: key.value, easing: key.easing };
}

function applyAnimatedValues(state: VisualStyleState, values: Record<string, JsonValue>): void {
  for (const [property, value] of Object.entries(values)) {
    applyAnimatedValue(state, property, value);
  }
}

function applyAnimatedValue(state: VisualStyleState, property: string, value: JsonValue): void {
  if (property.startsWith("transform.")) {
    applyTransformValue(state.transform, property.slice("transform.".length), value);
    return;
  }
  if (property === "layout.crop") {
    if (isCropInsets(value)) {
      state.layout.crop = value;
    }
    return;
  }
  if (property.startsWith("style.")) {
    applyStyleValue(state, property.slice("style.".length), value);
    return;
  }
  if (property === "opacity") {
    if (isFiniteNumber(value)) {
      state.opacity = value;
    }
    return;
  }
  if (property === "blendMode" || property === "mixBlendMode") {
    if (typeof value === "string") {
      state.mixBlendMode = value;
    }
    return;
  }
  applyStyleValue(state, property, value);
}

function applyTransformValue(transform: TransformIntent, property: string, value: JsonValue): void {
  switch (property) {
    case "x":
    case "y":
    case "z":
    case "rotationX":
    case "rotationY":
    case "rotationZ":
    case "perspective":
      if (isStringOrNumber(value)) {
        transform[property] = value;
      }
      return;
    case "scaleX":
    case "scaleY":
    case "scaleZ":
      if (isFiniteNumber(value)) {
        transform[property] = value;
      }
      return;
    case "position":
    case "scale":
    case "rotation":
    case "anchor":
      transform[property] = value;
      return;
  }
}

function applyStyleValue(state: VisualStyleState, property: string, value: JsonValue): void {
  switch (property) {
    case "opacity":
      if (isFiniteNumber(value)) {
        state.opacity = value;
        state.style.opacity = value;
      }
      return;
    case "blendMode":
      if (typeof value === "string") {
        state.mixBlendMode = value;
        state.style.blendMode = value;
      }
      return;
    case "background":
    case "backgroundColor":
    case "fill":
    case "borderStyle":
    case "borderColor":
    case "strokeColor":
    case "shadow":
      if (typeof value === "string") {
        state.style[property] = value;
      }
      return;
    case "borderWidth":
    case "borderRadius":
    case "radius":
    case "strokeWidth":
    case "filterBlur":
    case "filterBrightness":
    case "filterContrast":
      if (isStringOrNumber(value)) {
        state.style[property] = value;
      }
      return;
  }
}

function styleFromState(state: VisualStyleState, profile: VideoProfile): ResolvedVisualStyle {
  const output: ResolvedVisualStyle = {};
  const transform = transformString(state.transform, profile);
  const transformOrigin = transformOriginString(state.transform.anchor);
  const clipPath = state.layout.crop ? cropClipPath(state.layout.crop) : undefined;
  const borderRadius = cssLength(state.style.borderRadius ?? state.style.radius);
  const background = state.style.background ?? state.style.backgroundColor ?? state.style.fill;
  const border = borderString(state.style);
  const filter = filterString(state.style);

  if (transform) output.transform = transform;
  if (transformOrigin) output.transformOrigin = transformOrigin;
  if (clipPath) output.clipPath = clipPath;
  if (state.opacity !== undefined) output.opacity = state.opacity;
  if (state.mixBlendMode !== undefined) output.mixBlendMode = state.mixBlendMode;
  if (borderRadius) output.borderRadius = borderRadius;
  if (background) output.background = background;
  if (border) output.border = border;
  if (state.style.shadow) output.boxShadow = state.style.shadow;
  if (filter) output.filter = filter;

  return output;
}

function transformString(transform: TransformIntent, profile: VideoProfile): string | undefined {
  const parts: string[] = [];
  const position = positionVector(transform.position);
  const x = transform.x ?? position.x;
  const y = transform.y ?? position.y;
  const z = transform.z ?? position.z;

  if (x !== undefined || y !== undefined || z !== undefined) {
    const cssX = cssCanvasOffset(x ?? 0, "x", profile);
    const cssY = cssCanvasOffset(y ?? 0, "y", profile);
    if (z !== undefined) {
      parts.push(`translate3d(${cssX}, ${cssY}, ${cssLength(z) ?? "0px"})`);
    } else {
      parts.push(`translate(${cssX}, ${cssY})`);
    }
  }

  if (transform.perspective !== undefined) {
    parts.push(`perspective(${cssLength(transform.perspective) ?? "0px"})`);
  }
  if (transform.rotationX !== undefined) {
    parts.push(`rotateX(${cssAngle(transform.rotationX)})`);
  }
  if (transform.rotationY !== undefined) {
    parts.push(`rotateY(${cssAngle(transform.rotationY)})`);
  }

  const rotation = scalarRotation(transform.rotationZ ?? transform.rotation);
  if (rotation !== undefined) {
    parts.push(`rotate(${cssAngle(rotation)})`);
  }

  const scale = scaleString(transform);
  if (scale) {
    parts.push(scale);
  }

  return parts.length > 0 ? parts.join(" ") : undefined;
}

function positionVector(value: JsonValue | undefined): { x?: string | number; y?: string | number; z?: string | number } {
  if (Array.isArray(value)) {
    const x = stringOrNumberAt(value, 0);
    const y = stringOrNumberAt(value, 1);
    const z = stringOrNumberAt(value, 2);
    return {
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(z !== undefined ? { z } : {})
    };
  }
  if (isJsonRecord(value)) {
    return {
      ...(isStringOrNumber(value.x) ? { x: value.x } : {}),
      ...(isStringOrNumber(value.y) ? { y: value.y } : {}),
      ...(isStringOrNumber(value.z) ? { z: value.z } : {})
    };
  }
  return {};
}

function scaleString(transform: TransformIntent): string | undefined {
  const vector = scaleVector(transform.scale);
  const x = transform.scaleX ?? vector.x;
  const y = transform.scaleY ?? vector.y;
  const z = transform.scaleZ ?? vector.z;

  if (z !== undefined) {
    return `scale3d(${cssScale(x ?? 1)}, ${cssScale(y ?? x ?? 1)}, ${cssScale(z)})`;
  }
  if (x !== undefined && y !== undefined) {
    return `scale(${cssScale(x)}, ${cssScale(y)})`;
  }
  if (x !== undefined) {
    return `scale(${cssScale(x)})`;
  }
  return undefined;
}

function scaleVector(value: JsonValue | undefined): { x?: string | number; y?: string | number; z?: string | number } {
  if (isStringOrNumber(value)) {
    return { x: value };
  }
  if (Array.isArray(value)) {
    const x = stringOrNumberAt(value, 0);
    const y = stringOrNumberAt(value, 1);
    const z = stringOrNumberAt(value, 2);
    return {
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(z !== undefined ? { z } : {})
    };
  }
  if (isJsonRecord(value)) {
    return {
      ...(isStringOrNumber(value.x) ? { x: value.x } : {}),
      ...(isStringOrNumber(value.y) ? { y: value.y } : {}),
      ...(isStringOrNumber(value.z) ? { z: value.z } : {})
    };
  }
  return {};
}

function scalarRotation(value: JsonValue | undefined): string | number | undefined {
  return isStringOrNumber(value) ? value : undefined;
}

function transformOriginString(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    const component = cssOriginComponent(value);
    return `${component} ${component}`;
  }
  if (Array.isArray(value)) {
    const x = originValueAt(value, 0);
    const y = originValueAt(value, 1);
    return x && y ? `${x} ${y}` : undefined;
  }
  if (isJsonRecord(value)) {
    const x = originComponent(value.x);
    const y = originComponent(value.y);
    return x && y ? `${x} ${y}` : undefined;
  }
  return undefined;
}

function cropClipPath(crop: CropInsets): string {
  return `inset(${cssPercent(crop.top)} ${cssPercent(crop.right)} ${cssPercent(crop.bottom)} ${cssPercent(crop.left)})`;
}

function borderString(style: StyleIntent): string | undefined {
  const width = cssLength(style.borderWidth ?? style.strokeWidth);
  const color = style.borderColor ?? style.strokeColor;
  if (!width && !color) {
    return undefined;
  }
  return `${width ?? "1px"} ${style.borderStyle ?? "solid"} ${color ?? "currentColor"}`;
}

function filterString(style: StyleIntent): string | undefined {
  const filters: string[] = [];
  if (style.filterBlur !== undefined) {
    filters.push(`blur(${cssLength(style.filterBlur) ?? "0px"})`);
  }
  if (style.filterBrightness !== undefined) {
    filters.push(`brightness(${cssFilterValue(style.filterBrightness)})`);
  }
  if (style.filterContrast !== undefined) {
    filters.push(`contrast(${cssFilterValue(style.filterContrast)})`);
  }
  return filters.length > 0 ? filters.join(" ") : undefined;
}

function cssCanvasOffset(value: string | number, axis: "x" | "y", profile: VideoProfile): string {
  if (typeof value === "string") {
    return numericString(value) ? `${formatNumber(Number(value))}px` : value;
  }
  const pixels = value * (axis === "x" ? profile.width : profile.height);
  return `${formatNumber(pixels)}px`;
}

function cssLength(value: string | number | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    return numericString(value) ? `${formatNumber(Number(value))}px` : value;
  }
  return `${formatNumber(value)}px`;
}

function cssAngle(value: string | number): string {
  if (typeof value === "string") {
    return numericString(value) ? `${formatNumber(Number(value))}deg` : value;
  }
  return `${formatNumber(value)}deg`;
}

function cssScale(value: string | number): string {
  return typeof value === "number" ? formatNumber(value) : value;
}

function cssFilterValue(value: string | number): string {
  return typeof value === "number" ? formatNumber(value) : value;
}

function cssPercent(value: number): string {
  return `${formatNumber(value * 100)}%`;
}

function cssOriginComponent(value: string | number): string {
  return typeof value === "number" ? cssPercent(value) : value;
}

function originValueAt(values: readonly JsonValue[], index: number): string | undefined {
  return originComponent(values[index]);
}

function originComponent(value: JsonValue | undefined): string | undefined {
  return isStringOrNumber(value) ? cssOriginComponent(value) : undefined;
}

function stringOrNumberAt(values: readonly JsonValue[], index: number): string | number | undefined {
  const value = values[index];
  return isStringOrNumber(value) ? value : undefined;
}

function isCropInsets(value: unknown): value is CropInsets {
  if (!isJsonRecord(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 4 &&
    isUnitNumber(value.left) &&
    isUnitNumber(value.top) &&
    isUnitNumber(value.right) &&
    isUnitNumber(value.bottom)
  );
}

function isJsonRecord(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringOrNumber(value: JsonValue | undefined): value is string | number {
  return typeof value === "string" || isFiniteNumber(value);
}

function isFiniteNumber(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isUnitNumber(value: JsonValue | undefined): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function numericString(value: string): boolean {
  return /^-?\d+(?:\.\d+)?$/.test(value.trim());
}

function formatNumber(value: number): string {
  const normalized = Object.is(value, -0) ? 0 : Math.round(value * 1_000_000) / 1_000_000;
  return String(normalized);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Resolve symbolic keys on the same domain clock used by rendering. */
export function animationKeyTime(operation: PlanOperation, animation: Pick<AnimationIntent, 'domain'>, key: Keyframe, profile: VideoProfile, sequenceDuration?: Rational): Rational {
  if (key.at === 'start') return rational(0);
  if (key.at !== 'end') return typeof key.at === 'string' ? parseDuration(key.at, profile) : key.at;
  const { context } = operationAnimationContext(operation, rational(0), profile, sequenceDuration);
  const duration = animation.domain === 'local' ? (operation.clipSpan ?? operation).duration : animation.domain === 'sequence' ? context.sequenceDuration : context.sourceDuration;
  if (!duration) throw new Error('Keyframe end requires its animation domain duration.');
  return duration;
}

/**
 * Every place an item shows a key at, and the frame of the cut it belongs to: the one it is nearest,
 * the later of two. What reads a key's frame and what looks for the key at a frame both ask here. A
 * key just outside the footage an item plays is where it would be at the speed it plays there.
 */
export function keyframePlacements(operation: PlanOperation, animation: Pick<AnimationIntent, 'domain'>, key: Keyframe, profile: VideoProfile, sequenceDuration?: Rational): { frame: number; time: Rational }[] {
  const at = animationKeyTime(operation, animation, key, profile, sequenceDuration);
  const map = operation.editTimeMap ?? operationTimeMap(operation);
  const times = animation.domain === 'sequence' ? [at]
    : animation.domain === 'local' ? [add((operation.clipSpan ?? operation).start, at)]
    : (map ? sourceLocals(map, at, operation.duration, profile) : []).map((local) => add(operation.start, local));
  const { first, last } = itemFrames(operation, profile);
  return times.map((time) => ({ frame: toFrames(time, profile), time })).filter(({ frame }) => frame >= first && frame <= last);
}

/** The frames of the cut an item's keys can be in: from the one its start is nearest to the one its end is. */
export function itemFrames(operation: Pick<PlanOperation, 'start' | 'duration'>, profile: VideoProfile): { first: number; last: number } {
  return { first: toFrames(operation.start, profile), last: toFrames(add(operation.start, operation.duration), profile) };
}

function sourceLocals(map: TimeMap, source: Rational, duration: Rational, profile: VideoProfile): Rational[] {
  const shown = localTimesAtSource(map, source);
  if (shown.length > 0) return shown;
  const half = rational(profile.frameRate.den, profile.frameRate.num * 2);
  const past = (edge: Rational, inside: Rational) => {
    const here = sourceAt(map, edge), played = sub(sourceAt(map, inside), here);
    return played.num === 0 ? rational(0) : mul(mul(sub(source, here), sub(inside, edge)), rational(played.den, played.num));
  };
  const before = past(rational(0), half), after = past(duration, sub(duration, half));
  return [...(before.num < 0 ? [before] : []), ...(after.num > 0 ? [add(duration, after)] : [])];
}

/** The one frame of the cut an item shows a key in. */
export function keyframeFrame(...at: Parameters<typeof keyframePlacements>): number | undefined {
  const [placed, ...more] = keyframePlacements(...at);
  return more.length === 0 ? placed?.frame : undefined;
}

/** A point may occur more than once in a source map; ambiguous points are not editable. */
export function keyframeCompositionTime(operation: PlanOperation, animation: AnimationIntent, key: Keyframe, profile: VideoProfile, sequenceDuration?: Rational): Rational | undefined {
  const at = animationKeyTime(operation, animation, key, profile, sequenceDuration);
  const map = operation.editTimeMap ?? operationTimeMap(operation);
  const onTimeline = animation.domain === 'sequence' ? at : add((operation.clipSpan ?? operation).start, at);
  const locals = animation.domain === 'source' ? (map ? localTimesAtSource(map, at) : []) : [sub(onTimeline, operation.start)];
  const placements = locals.filter((local) => cmp(local, rational(0)) >= 0 && cmp(local, operation.duration) <= 0);
  return placements.length === 1 && placements[0] ? add(operation.start, placements[0]) : undefined;
}
