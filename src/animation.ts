import { frameTime, parseDuration, toNumber } from "./rational.js";
import type { AnimationContext, AnimationIntent, JsonValue, Keyframe, Rational, VideoProfile } from "./types.js";

export const SUPPORTED_ANIMATION_EASINGS = ["step", "hold", "linear", "easeIn", "easeOut", "easeInOut"] as const;

type AnimationEasing = string;

interface ResolvedKeyframe {
  frame: number;
  value: JsonValue;
  easing?: string;
  easingRange?: [number, number];
  controls?: Keyframe["controls"];
}

export function isSupportedAnimationEasing(value: string): boolean {
  return SUPPORTED_ANIMATION_EASINGS.some((candidate) => candidate === value) || bezierControls(value) !== undefined;
}

export function validateAnimationValues(animation: Pick<AnimationIntent, "keys">): void {
  const first = animation.keys[0]?.value;
  if (first === undefined) return;
  const validate = (value: JsonValue) => {
    const numericFirst = isNumericValue(first), numericValue = isNumericValue(value);
    if (!numericFirst && !numericValue) return;
    if (!numericFirst || !numericValue) throw new Error("Animated numeric values require matching shapes.");
    interpolateNumeric(first, value, 0);
  };
  for (const key of animation.keys) {
    validate(key.value);
    if (key.controls) key.controls.values.forEach(validate);
  }
}

export function evaluateAnimations(
  animations: readonly AnimationIntent[] | undefined,
  frame: number,
  layerDurationFrames: number,
  profile: VideoProfile,
  context?: AnimationContext
): Record<string, JsonValue> {
  const values: Record<string, JsonValue> = {};
  if (!animations) {
    return values;
  }

  for (const animation of animations) {
    const keys = animation.keys
      .map((key, index) => ({
        ...resolveKeyframe(key, animationDurationFrames(animation, layerDurationFrames, profile, context), profile, animation.domain === "local"),
        index
      }))
      .sort((left, right) => left.frame - right.frame || left.index - right.index);
    if (keys.length === 0) {
      continue;
    }

    const at = animationFrame(animation.domain, frame, profile, context);
    values[animation.property] = evaluateTrack(keys, at, easingForInterpolation(animation.interpolation));
  }

  return values;
}

function animationFrame(domain: AnimationIntent["domain"], frame: number, profile: VideoProfile, context: AnimationContext | undefined): number {
  if (domain === "local") return context ? toNumber(context.local) * toNumber(profile.frameRate) : frame;
  if (domain === "sequence") {
    if (!context) throw new Error("Sequence-domain animation requires owning sequence timing.");
    return toNumber(context.sequence) * toNumber(profile.frameRate);
  }
  if (!context?.source) throw new Error("Source-domain animation requires source media timing.");
  return toNumber(context.source) * toNumber(profile.frameRate);
}

function animationDurationFrames(animation: AnimationIntent, layerDurationFrames: number, profile: VideoProfile, context: AnimationContext | undefined): number {
  if (animation.domain === "local") return layerDurationFrames;
  const duration = animation.domain === "sequence" ? context?.sequenceDuration : context?.sourceDuration;
  if (!duration && animation.keys.some((key) => key.at === "end")) {
    throw new Error(`${animation.domain === "source" ? "Source" : "Sequence"}-domain end keyframe requires its clock duration.`);
  }
  return duration ? toNumber(duration) * toNumber(profile.frameRate) : 0;
}

function resolveKeyframe(key: Keyframe, layerDurationFrames: number, profile: VideoProfile, local = true): ResolvedKeyframe {
  const resolved = resolveKeyframeAt(key.at, layerDurationFrames, profile);
  const frame = local ? clamp(resolved, 0, Math.max(0, layerDurationFrames)) : resolved;
  return { frame, value: key.value, ...(key.easing !== undefined ? { easing: key.easing } : {}), ...(key.easingRange ? { easingRange: key.easingRange } : {}), ...(key.controls ? { controls: key.controls } : {}) };
}

function resolveKeyframeAt(at: Keyframe["at"], layerDurationFrames: number, profile: VideoProfile): number {
  if (at === "start") {
    return 0;
  }
  if (at === "end") {
    return layerDurationFrames;
  }
  if (typeof at === "string") {
    return toNumber(parseDuration(at, profile)) * toNumber(profile.frameRate);
  }
  return toNumber(at) * toNumber(profile.frameRate);
}

function evaluateTrack(keys: readonly ResolvedKeyframe[], frame: number, defaultEasing: AnimationEasing): JsonValue {
  const first = keys[0];
  if (!first) {
    return null;
  }
  if (frame <= first.frame) {
    return first.value;
  }

  for (let index = 1; index < keys.length; index += 1) {
    const right = keys[index];
    const left = keys[index - 1];
    if (!right || !left) {
      continue;
    }
    if (frame === right.frame) {
      return right.value;
    }
    if (frame < right.frame) {
      const span = right.frame - left.frame;
      const progress = span <= 0 ? 1 : clamp((frame - left.frame) / span, 0, 1);
      if (right.controls) {
        const parameter = curveParameter(progress, [0, right.controls.time[0], right.controls.time[1], 1]);
        return curveValue([left.value, right.controls.values[0], right.controls.values[1], right.value], parameter);
      }
      const easing = normalizeEasing(right.easing, defaultEasing);
      const [from, to] = right.easingRange ?? [0, 1];
      const low = ease(from, easing);
      const high = ease(to, easing);
      const eased = high === low ? 0 : (ease(from + (to - from) * progress, easing) - low) / (high - low);
      return interpolateValue(left.value, right.value, eased, easing);
    }
  }

  return keys[keys.length - 1]?.value ?? first.value;
}

function normalizeEasing(value: string | undefined, fallback: AnimationEasing): AnimationEasing {
  if (value === undefined) {
    return fallback;
  }
  if (!isSupportedAnimationEasing(value)) throw new Error(`Unsupported animation easing "${value}".`);
  return value;
}

function easingForInterpolation(value: AnimationIntent["interpolation"]): AnimationEasing {
  return value === "hold" || value === "step" ? "step" : "linear";
}

/** Apply a supported easing name to a 0..1 progress; the render side shares keyframe easing semantics through this. */
export function easeProgress(progress: number, easing: string | undefined): number {
  return ease(progress, normalizeEasing(easing, "linear"));
}

function ease(progress: number, easing: AnimationEasing): number {
  switch (easing) {
    case "step":
    case "hold":
      return 0;
    case "easeIn":
      return progress ** 3;
    case "easeOut":
      return 1 - (1 - progress) ** 3;
    case "easeInOut":
      return progress < 0.5 ? 4 * progress ** 3 : 1 - ((-2 * progress + 2) ** 3) / 2;
    case "linear":
      return progress;
  }
  const controls = bezierControls(easing);
  if (!controls) throw new Error(`Unsupported animation easing "${easing}".`);
  const [x1, y1, x2, y2] = controls;
  return curveCoordinate([0, y1, y2, 1], curveParameter(progress, [0, x1, x2, 1]));
}

function bezierControls(value: string): [number, number, number, number] | undefined {
  const match = /^cubic-bezier\(\s*([-+\d.e]+)\s*,\s*([-+\d.e]+)\s*,\s*([-+\d.e]+)\s*,\s*([-+\d.e]+)\s*\)$/i.exec(value);
  if (!match) return undefined;
  const x1 = Number(match[1]), y1 = Number(match[2]), x2 = Number(match[3]), y2 = Number(match[4]);
  if (![x1, y1, x2, y2].every(Number.isFinite) || x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) return undefined;
  return [x1, y1, x2, y2];
}

type Curve = { time: [number, number, number, number]; values: [JsonValue, JsonValue, JsonValue, JsonValue] };

function curveParameter(progress: number, time: Curve["time"]): number {
  let lower = 0, upper = 1;
  for (let index = 0; index < 48; index++) {
    const middle = (lower + upper) / 2;
    if (curveCoordinate(time, middle) < progress) lower = middle;
    else upper = middle;
  }
  return (lower + upper) / 2;
}

function curveCoordinate(values: [number, number, number, number], t: number): number {
  const [a, b, c, d] = values;
  return (1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * b + 3 * (1 - t) * t ** 2 * c + t ** 3 * d;
}

function blend(left: JsonValue, right: JsonValue, amount: number): JsonValue {
  return interpolateValue(left, right, amount, "linear");
}

function curveValue(values: Curve["values"], t: number): JsonValue {
  const a = blend(values[0], values[1], t), b = blend(values[1], values[2], t), c = blend(values[2], values[3], t);
  return blend(blend(a, b, t), blend(b, c, t), t);
}

function splitCurve(curve: Curve, parameter: number): [Curve, Curve] {
  const interpolate = (a: number, b: number) => a + (b - a) * parameter;
  const [x0, x1, x2, x3] = curve.time;
  const a = interpolate(x0, x1), b = interpolate(x1, x2), c = interpolate(x2, x3);
  const d = interpolate(a, b), e = interpolate(b, c), f = interpolate(d, e);
  const [v0, v1, v2, v3] = curve.values;
  const va = blend(v0, v1, parameter), vb = blend(v1, v2, parameter), vc = blend(v2, v3, parameter);
  const vd = blend(va, vb, parameter), ve = blend(vb, vc, parameter), vf = blend(vd, ve, parameter);
  return [{ time: [x0, a, d, f], values: [v0, va, vd, vf] }, { time: [f, e, c, x3], values: [vf, ve, vc, v3] }];
}

function restrictCurve(curve: Curve, from: number, to: number): Curve {
  const [left] = to === curve.time[3] ? [curve] : splitCurve(curve, curveParameter(to, curve.time));
  return from === left.time[0] ? left : splitCurve(left, curveParameter(from, left.time))[1];
}

function segmentCurve(left: ResolvedKeyframe, right: ResolvedKeyframe, defaultEasing: string): Curve {
  if (right.controls) return { time: [0, ...right.controls.time, 1], values: [left.value, ...right.controls.values, right.value] };
  const easing = normalizeEasing(right.easing, defaultEasing);
  const [from, to] = right.easingRange ?? [0, 1];
  const low = ease(from, easing), high = ease(to, easing);
  const originalLeft = high === low ? left.value : blend(left.value, right.value, -low / (high - low));
  const originalRight = high === low ? right.value : blend(left.value, right.value, (1 - low) / (high - low));
  let time: Curve["time"] = [0, 1 / 3, 2 / 3, 1];
  let values: Curve["values"];
  if (easing === "easeIn") values = [originalLeft, originalLeft, originalLeft, originalRight];
  else if (easing === "easeOut") values = [originalLeft, originalRight, originalRight, originalRight];
  else if (easing === "easeInOut") {
    const middle = blend(originalLeft, originalRight, 0.5);
    if (to <= 0.5) {
      time = [0, 1 / 6, 1 / 3, 0.5];
      values = [originalLeft, originalLeft, originalLeft, middle];
    } else {
      time = [0.5, 2 / 3, 5 / 6, 1];
      values = [middle, originalRight, originalRight, originalRight];
    }
  } else {
    const controls = bezierControls(easing) ?? [1 / 3, 1 / 3, 2 / 3, 2 / 3];
    time = [0, controls[0], controls[2], 1];
    values = [originalLeft, blend(originalLeft, originalRight, controls[1]), blend(originalLeft, originalRight, controls[3]), originalRight];
  }
  const retained = restrictCurve({ time, values }, from, to);
  const span = to - from;
  return { time: [(retained.time[0] - from) / span, (retained.time[1] - from) / span, (retained.time[2] - from) / span, (retained.time[3] - from) / span], values: retained.values };
}

function controlsForSlice(left: ResolvedKeyframe, right: ResolvedKeyframe, from: number, to: number, defaultEasing: string): Keyframe["controls"] {
  const curve = segmentCurve(left, right, defaultEasing);
  const sliced = restrictCurve(curve, from, to);
  const span = to - from;
  return { time: [(sliced.time[1] - from) / span, (sliced.time[2] - from) / span], values: [sliced.values[1], sliced.values[2]] };
}

export function sliceAnimations(animations: readonly AnimationIntent[], start: Rational, end: Rational, originalDuration: Rational, profile: VideoProfile): AnimationIntent[] {
  const rate = toNumber(profile.frameRate);
  const fromFrame = toNumber(start) * rate, toFrame = toNumber(end) * rate, duration = toNumber(originalDuration) * rate;
  if (toFrame <= fromFrame) throw new Error("Animation slice must have positive duration.");
  return animations.map((animation) => {
    if (animation.domain !== "local") return animation;
    const defaultEasing = easingForInterpolation(animation.interpolation);
    const original = animation.keys.map((key) => resolveKeyframe(key, duration, profile)).sort((a, b) => a.frame - b.frame);
    const expanded: ResolvedKeyframe[] = [];
    for (const key of original) {
      const left = expanded.at(-1);
      const [from, to] = key.easingRange ?? [0, 1];
      if (left && !key.controls && normalizeEasing(key.easing, defaultEasing) === "easeInOut" && from < 0.5 && to > 0.5) {
        const frame = left.frame + (key.frame - left.frame) * (0.5 - from) / (to - from);
        expanded.push({ frame, value: evaluateTrack(original, frame, defaultEasing), easing: "easeInOut", easingRange: [from, 0.5] });
        expanded.push({ ...key, easingRange: [0.5, to] });
      } else expanded.push(key);
    }
    const frames = [fromFrame, ...expanded.map((key) => key.frame).filter((frame) => frame > fromFrame && frame < toFrame), toFrame];
    const keys: Keyframe[] = frames.map((frame, index) => {
      const right = expanded.find((key) => key.frame >= frame);
      const left = right ? expanded[expanded.indexOf(right) - 1] : undefined;
      const easing = normalizeEasing(right?.easing, defaultEasing);
      const previous = frames[index - 1];
      const controls = previous !== undefined && left && right && right.frame > left.frame && (right.controls || (easing !== "step" && easing !== "hold"))
        ? controlsForSlice(left, right, Math.max(0, (previous - left.frame) / (right.frame - left.frame)), Math.min(1, (frame - left.frame) / (right.frame - left.frame)), defaultEasing)
        : undefined;
      return {
        at: frameTime(frame - fromFrame, profile),
        value: evaluateTrack(original, frame, defaultEasing),
        ...(index > 0 && !controls ? { easing } : {}),
        ...(controls ? { controls } : {})
      };
    });
    return { ...animation, keys };
  });
}

function interpolateValue(left: JsonValue, right: JsonValue, progress: number, easing: AnimationEasing): JsonValue {
  if (easing === "step" || easing === "hold") {
    return left;
  }

  const numericLeft = isNumericValue(left), numericRight = isNumericValue(right);
  if (numericLeft || numericRight) {
    if (!numericLeft || !numericRight) throw new Error("Animated numeric values require matching shapes.");
    return interpolateNumeric(left, right, progress);
  }
  return left;
}

function isNumericValue(value: JsonValue): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isNumericValue);
  if (typeof value === "object" && value !== null) return Object.values(value).every(isNumericValue);
  return false;
}

function interpolateNumeric(left: JsonValue, right: JsonValue, progress: number): JsonValue {
  if (typeof left === "number" && typeof right === "number") return left + (right - left) * progress;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) throw new Error("Animated numeric arrays require matching shapes.");
    return left.map((value, index) => {
      const other = right[index];
      if (other === undefined) throw new Error("Animated numeric arrays require matching shapes.");
      return interpolateNumeric(value, other, progress);
    });
  }
  if (typeof left === "object" && left !== null && !Array.isArray(left) && typeof right === "object" && right !== null && !Array.isArray(right)) {
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length || !keys.every((key) => Object.hasOwn(right, key))) throw new Error("Animated numeric objects require matching shapes.");
    const result: Record<string, JsonValue> = {};
    for (const key of keys) {
      const a = left[key], b = right[key];
      if (a === undefined || b === undefined) throw new Error("Animated numeric objects require matching shapes.");
      result[key] = interpolateNumeric(a, b, progress);
    }
    return result;
  }
  throw new Error("Animated numeric values require matching shapes.");
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
