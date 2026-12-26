import { validateAnimationValues } from "./animation.js";
import { COLOR_PARAMETER_NAMES, colorEffect, correctionProblem, isWheelPush, visualEffectProblem, WHEEL_LIMIT, WHEEL_NAMES } from "./color-grade.js";
import { stableJson } from "./hash.js";
import type { AnimationIntent, GradeEffect, JsonValue, Keyframe, MaskIntent } from "./types.js";

const TAGS = { color: "Color", wheels: "Wheels", hueCurve: "HueCurve", lut: "Lut", blur: "Blur", sharpen: "Sharpen", levels: "Levels", curves: "Curves", correction: "Correction" } as const satisfies Record<GradeEffect["kind"], string>;
const KEYED: Readonly<Record<GradeEffect["kind"], readonly string[]>> = {
  color: COLOR_PARAMETER_NAMES, wheels: [...WHEEL_NAMES, "amount"], hueCurve: ["amount"], lut: ["intensity"], blur: ["radius"], sharpen: ["amount"],
  levels: ["blackPoint", "whitePoint", "gamma", "outputBlack", "outputWhite"], curves: ["amount"], correction: ["amount"]
};
const MASK_KEYED: readonly string[] = ["x", "y", "width", "height", "rotation", "feather", "invert", "points"];

type TrackCheck = (property: string, value: JsonValue) => string | undefined;
type Written = (property: string, key: Keyframe) => boolean;

/** Why `value` can't be a keyframe of an effect's `property`, or undefined when it can. */
export function effectKeyProblem(effect: GradeEffect, property: string, value: JsonValue): string | undefined {
  const tag = TAGS[effect.kind], keyed = KEYED[effect.kind];
  if (!keyed.includes(property)) return `${tag} keyframes ${keyed.join(", ")}, not ${property}.`;
  if (effect.kind === "wheels" && property !== "amount") return isWheelPush(value) ? undefined : `Wheels ${property} keyframes must hold [red, blue, brightness] in stops within -${WHEEL_LIMIT}..${WHEEL_LIMIT}.`;
  if (typeof value !== "number" || !Number.isFinite(value)) return `${tag} ${property} keyframes must hold a number.`;
  if (effect.kind === "correction") return correctionProblem({ amount: value });
  if (effect.kind === "color") return visualEffectProblem(colorEffect({ [property]: value }));
  // The points of Levels hold each other in order: a key alone is held to its own range.
  if (effect.kind === "levels") return visualEffectProblem({ ...effect, blackPoint: 0, whitePoint: 1, gamma: 1, outputBlack: 0, outputWhite: 1, [property]: value });
  return visualEffectProblem({ ...effect, [property]: value });
}

/** Why `value` can't be a keyframe of a mask's `property`, or undefined when it can. */
export function maskKeyProblem(mask: MaskIntent, property: string, value: JsonValue): string | undefined {
  if (!MASK_KEYED.includes(property)) return `Mask keyframes ${MASK_KEYED.join(", ")}, not ${property}.`;
  if (property === "invert") return typeof value === "boolean" ? undefined : "Mask invert keyframes must hold true or false.";
  if (property === "points") {
    const drawn = Array.isArray(value) && value.length >= 3 && value.every((point) => Array.isArray(point) && point.length === 2 && point.every((place) => typeof place === "number" && Number.isFinite(place)));
    return drawn ? undefined : "Mask points keyframes must hold at least three [x, y] pairs.";
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return `Mask ${property} keyframes must hold a number.`;
  if (property === "rotation" && mask.shape === "polygon") return "A polygon mask turns by its points; rotation is for rectangles and ellipses.";
  if ((property === "width" || property === "height") && value <= 0) return `Mask ${property} keyframes must be above 0.`;
  return property === "feather" && value < 0 ? "Mask feather keyframes must not be negative." : undefined;
}

/** What is wrong with keyframed tracks, each value held to `check`, or undefined when a renderer can run them. A key `written` before is let be. */
export function tracksProblem(animations: readonly AnimationIntent[] | undefined, check: TrackCheck, written: Written = () => false): string | undefined {
  for (const { property, keys } of animations ?? []) {
    const added = keys.filter((key) => !written(property, key));
    if (keys.length > 0 && added.length === 0) continue;
    for (const key of added) {
      const problem = check(property, key.value);
      if (problem) return problem;
    }
    try {
      validateAnimationValues({ keys });
    } catch {
      return `The ${property} keyframes must all hold values of the same shape.`;
    }
  }
  return undefined;
}

/**
 * What is wrong with the keyframes of a grade, inside its corrections and their masks too, or undefined
 * when a renderer can run them. Those `was`, the grade it replaces, already had are not the edit's: an
 * older edit may hold keys that newer ones may not, and what renders it lets them be.
 */
export function gradeKeysProblem(effects: readonly GradeEffect[], was: readonly GradeEffect[] = []): string | undefined {
  const before = new Set(gradeKeys(was));
  return effectsProblem(effects, (owner) => (property, key) => before.has(keyName(owner, property, key)));
}

const keyName = (owner: string, property: string, { at, value }: Keyframe) => stableJson([owner, property, at, value]);

function gradeKeys(effects: readonly GradeEffect[]): string[] {
  const names = (owner: string, animations: readonly AnimationIntent[] = []) => animations.flatMap(({ property, keys }) => keys.map((key) => keyName(owner, property, key)));
  return effects.flatMap((effect) => [
    ...names(effect.kind, effect.animations),
    ...(effect.kind === "correction" ? [...gradeKeys(effect.effects), ...(effect.masks ?? []).flatMap((mask) => names("mask", mask.animations))] : [])
  ]);
}

function effectsProblem(effects: readonly GradeEffect[], written: (owner: string) => Written): string | undefined {
  for (const effect of effects) {
    const inside = effect.kind === "correction"
      ? effectsProblem(effect.effects, written) ?? effect.masks?.map((mask) => tracksProblem(mask.animations, (property, value) => maskKeyProblem(mask, property, value), written("mask"))).find((problem) => problem !== undefined)
      : undefined;
    const problem = tracksProblem(effect.animations, (property, value) => effectKeyProblem(effect, property, value), written(effect.kind)) ?? inside;
    if (problem) return problem;
  }
  return undefined;
}
