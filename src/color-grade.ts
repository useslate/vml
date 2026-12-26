import type { AnimationIntent, ColorCorrection, ColorGrade, ColorKey, ColorParameter, GradeEffect, HueCurveChange, LogEncoding, ToneChannel, VisualEffect, WheelName, WheelPush } from "./types.js";

/**
 * Every `<Color>` attribute with its neutral value and the range it is valid in. Exposure is in
 * stops; contrast and saturation are multipliers; pivot is the linear-light level contrast bends
 * around (0.18 is mid-grey); the signed tone and white-balance controls run -1..1.
 */
export const COLOR_PARAMETERS = {
  exposure: { neutral: 0, min: -32, max: 32 },
  temperature: { neutral: 0, min: -1, max: 1 },
  tint: { neutral: 0, min: -1, max: 1 },
  shadows: { neutral: 0, min: -1, max: 1 },
  highlights: { neutral: 0, min: -1, max: 1 },
  whites: { neutral: 0, min: -1, max: 1 },
  blacks: { neutral: 0, min: -1, max: 1 },
  contrast: { neutral: 1, min: 0, max: Number.POSITIVE_INFINITY },
  pivot: { neutral: 0.18, min: 0.001, max: 1 },
  saturation: { neutral: 1, min: 0, max: Number.POSITIVE_INFINITY },
  vibrance: { neutral: 0, min: -1, max: 1 }
} as const satisfies Record<ColorParameter, { neutral: number; min: number; max: number }>;

export const COLOR_PARAMETER_NAMES: readonly ColorParameter[] = ["exposure", "temperature", "tint", "shadows", "highlights", "whites", "blacks", "contrast", "pivot", "saturation", "vibrance"];

export const TONE_CHANNELS: readonly ToneChannel[] = ["rgb", "red", "green", "blue"];
export const LEVELS_GAMMA = { min: 0.01, max: 10 } as const;
export const MAX_CURVE_POINTS = 32;

export const LOG_ENCODINGS = ["s-log3-cine", "s-log3"] as const satisfies readonly LogEncoding[];

export const WHEEL_NAMES: readonly WheelName[] = ["shadows", "midtones", "highlights", "overall"];
/** The furthest a wheel pushes red, blue or brightness either way, in stops. */
export const WHEEL_LIMIT = 2;

/** How far a hue curve may move each thing it changes, either way: turns, stops, display brightness. */
export const HUE_CURVE_LIMITS = { hue: 0.5, saturation: 4, brightness: 0.5 } as const satisfies Record<HueCurveChange, number>;
export const HUE_CURVE_CHANGES: readonly HueCurveChange[] = ["hue", "saturation", "brightness"];

/**
 * Rec.709 red's angle on the vectorscope, atan2(V, U) of (B'-Y')/1.8556 and (R'-Y')/1.5748. Keys
 * and hue curves are written with red at 0, as people know the colour wheel, so a pixel's hue is
 * its vectorscope angle less this.
 */
export const HUE_RED_DEGREES = Math.atan2((1 - 0.2126) / 1.5748, -0.2126 / 1.8556) * 180 / Math.PI;

/** The most a layer's grade may come to once its corrections and the scopes over it are laid out in stages. */
export const MAX_GRADE_STAGES = 16;
export const MAX_GRADE_EFFECTS = 32;

interface ValueRange { min: number; max: number }
const UNIT: ValueRange = { min: 0, max: 1 }, FROM_NONE: ValueRange = { min: 0, max: Number.POSITIVE_INFINITY };
/** What each keyframed number of an effect stays within. The numbers of a wheel's push stay within `WHEEL_LIMIT`. */
const EFFECT_RANGES: Readonly<Record<VisualEffect["kind"], Readonly<Record<string, ValueRange>>>> = {
  color: COLOR_PARAMETERS, lut: { intensity: UNIT }, blur: { radius: FROM_NONE }, sharpen: { amount: FROM_NONE },
  wheels: { amount: UNIT }, hueCurve: { amount: UNIT }, curves: { amount: UNIT },
  levels: { blackPoint: UNIT, whitePoint: UNIT, gamma: LEVELS_GAMMA, outputBlack: UNIT, outputWhite: UNIT }
};
/** The least a mask is across, in canvas pixels: none shows, and none is refused. */
const THINNEST_MASK: ValueRange = { min: 0.001, max: Number.POSITIVE_INFINITY };
const MASK_RANGES: Readonly<Record<string, ValueRange>> = { width: THINNEST_MASK, height: THINNEST_MASK, feather: FROM_NONE };
/** How far apart keyframed black and white points stay. */
const LEVELS_STEP = 1 / 1024;

const held = (value: number, { min, max }: ValueRange) => Math.max(min, Math.min(max, value));

/** A number between two keyframes of an effect, or of a mask, within what its property takes: an easing may carry it past keys that are. */
export function heldValue(owner: VisualEffect["kind"] | "mask", property: string, value: number): number {
  const range = (owner === "mask" ? MASK_RANGES : EFFECT_RANGES[owner])[property];
  return range ? held(value, range) : value;
}

/** Keyframed black and white points, each within its range, the white one above the black where they meet or cross. */
export function heldLevels(blackPoint: number, whitePoint: number): { blackPoint: number; whitePoint: number } {
  if (blackPoint < whitePoint) return { blackPoint, whitePoint };
  const black = Math.min(blackPoint, 1 - LEVELS_STEP);
  return { blackPoint: black, whitePoint: black + LEVELS_STEP };
}

/** The value a color effect takes for a parameter, its neutral value when left out. */
export function colorParameter(effect: ColorCorrection, name: ColorParameter): number {
  return effect[name] ?? COLOR_PARAMETERS[name].neutral;
}

/** A full color effect from an authored grade; what the grade leaves out is neutral. */
export function colorEffect(grade: ColorGrade = {}): ColorCorrection {
  const value = (name: ColorParameter) => grade[name] ?? COLOR_PARAMETERS[name].neutral;
  const effect: ColorCorrection = { kind: "color", exposure: value("exposure"), contrast: value("contrast"), saturation: value("saturation"), temperature: value("temperature"), tint: value("tint") };
  for (const name of ["pivot", "shadows", "highlights", "whites", "blacks", "vibrance"] as const) {
    const authored = grade[name];
    if (authored !== undefined) effect[name] = authored;
  }
  return effect;
}

/** The parameters of a color effect that differ from neutral. */
export function colorGradeOf(effect: ColorCorrection): ColorGrade {
  const grade: ColorGrade = {};
  for (const name of COLOR_PARAMETER_NAMES) {
    const value = colorParameter(effect, name);
    if (value !== COLOR_PARAMETERS[name].neutral) grade[name] = value;
  }
  return grade;
}

/**
 * The closest linear-light grade to the legacy display-space brightness and contrast filters, for
 * moving an item off them. Brightness scales display values, about 2.2 stops per doubling around
 * mid-grey; contrast keeps its slope at mid-grey and leaves black where it is.
 */
export function colorGradeFromLegacyFilters(filters: { brightness?: number; contrast?: number }): ColorGrade {
  const grade: ColorGrade = {};
  if (filters.brightness !== undefined && filters.brightness !== 1) {
    const stops = filters.brightness > 0 ? 2.2 * Math.log2(filters.brightness) : COLOR_PARAMETERS.exposure.min;
    grade.exposure = Math.max(COLOR_PARAMETERS.exposure.min, Math.min(COLOR_PARAMETERS.exposure.max, round(stops)));
  }
  if (filters.contrast !== undefined && filters.contrast !== 1) grade.contrast = round(Math.max(0, filters.contrast));
  return grade;
}

/** Why an effect's values cannot be rendered, or undefined when they can. */
export function visualEffectProblem(effect: VisualEffect): string | undefined {
  if (effect.kind === "color") {
    for (const name of COLOR_PARAMETER_NAMES) {
      const value = colorParameter(effect, name), range = COLOR_PARAMETERS[name];
      if (!Number.isFinite(value) || value < range.min || value > range.max) return `Color ${name} must be ${rangeText(range)}.`;
    }
    const brightness = effect.brightness ?? 1;
    if (!Number.isFinite(brightness) || brightness < 0) return "Color brightness must not be negative.";
    return undefined;
  }
  if (effect.kind === "lut") return Number.isFinite(effect.intensity) && effect.intensity >= 0 && effect.intensity <= 1 ? undefined : "LUT intensity must be within 0..1.";
  if (effect.kind === "blur") return Number.isFinite(effect.radius) && effect.radius >= 0 ? undefined : "Blur radius must not be negative.";
  if (effect.kind === "wheels") {
    for (const name of WHEEL_NAMES) if (!isWheelPush(effect[name])) return `Wheels ${name} must be [red, blue, brightness] in stops, each within -${WHEEL_LIMIT}..${WHEEL_LIMIT}.`;
    return amountProblem("Wheels", effect.amount);
  }
  if (effect.kind === "hueCurve") return hueCurveProblem(effect);
  if (effect.kind === "sharpen") return Number.isFinite(effect.amount) && effect.amount >= 0 ? undefined : "Sharpen amount must not be negative.";
  if (!TONE_CHANNELS.includes(effect.channel)) return `${effect.kind === "levels" ? "Levels" : "Curves"} channel must be rgb, red, green or blue.`;
  if (effect.kind === "levels") {
    const unit = [effect.blackPoint, effect.whitePoint, effect.outputBlack, effect.outputWhite];
    if (!unit.every((value) => Number.isFinite(value) && value >= 0 && value <= 1)) return "Levels black and white points must be within 0..1.";
    if (effect.blackPoint >= effect.whitePoint) return "Levels blackPoint must be below whitePoint.";
    if (!Number.isFinite(effect.gamma) || effect.gamma < LEVELS_GAMMA.min || effect.gamma > LEVELS_GAMMA.max) return `Levels gamma must be within ${LEVELS_GAMMA.min}..${LEVELS_GAMMA.max}.`;
    return undefined;
  }
  if (!Number.isFinite(effect.amount) || effect.amount < 0 || effect.amount > 1) return "Curves amount must be within 0..1.";
  if (effect.interpolation !== "smooth" && effect.interpolation !== "linear") return "Curves interpolation must be smooth or linear.";
  if (effect.points.length < 2 || effect.points.length > MAX_CURVE_POINTS) return `Curves need 2 to ${MAX_CURVE_POINTS} points.`;
  for (let index = 0; index < effect.points.length; index++) {
    const [input, output] = effect.points[index] ?? [Number.NaN, Number.NaN];
    if (![input, output].every((value) => Number.isFinite(value) && value >= 0 && value <= 1)) return "Curves points must be [input, output] pairs within 0..1.";
    if (index > 0 && input <= (effect.points[index - 1]?.[0] ?? -1)) return "Curves point inputs must increase.";
  }
  return undefined;
}

export function isWheelPush(value: unknown): value is WheelPush {
  return Array.isArray(value) && value.length === 3 && value.every((stops) => typeof stops === "number" && Math.abs(stops) <= WHEEL_LIMIT);
}

function amountProblem(tag: string, amount: number): string | undefined {
  return amount >= 0 && amount <= 1 ? undefined : `${tag} amount must be within 0..1.`;
}

function hueCurveProblem(effect: Extract<VisualEffect, { kind: "hueCurve" }>): string | undefined {
  if (!HUE_CURVE_CHANGES.includes(effect.changes)) return "HueCurve changes must be hue, saturation or brightness.";
  if (effect.points.length < 1 || effect.points.length > MAX_CURVE_POINTS) return `HueCurve needs 1 to ${MAX_CURVE_POINTS} points.`;
  const limit = HUE_CURVE_LIMITS[effect.changes];
  for (const [index, [hue, delta]] of effect.points.entries()) {
    if (!(hue >= 0 && hue <= 1) || !(Math.abs(delta) <= limit)) return `HueCurve ${effect.changes} points must be [hue, change] pairs, hue within 0..1 and change within -${limit}..${limit}.`;
    if (index > 0 && hue <= (effect.points[index - 1]?.[0] ?? -1)) return "HueCurve point hues must increase.";
  }
  const first = effect.points[0], last = effect.points.at(-1);
  if (first?.[0] === 0 && last?.[0] === 1 && first[1] !== last[1]) return "HueCurve hues 0 and 1 are the same red, so their points must agree.";
  return amountProblem("HueCurve", effect.amount);
}

/** Why a correction's own values cannot be rendered, or undefined when they can. Its masks and effects are checked as their own. */
export function correctionProblem(correction: { amount: number; key?: ColorKey }): string | undefined {
  return amountProblem("Correction", correction.amount) ?? (correction.key && colorKeyProblem(correction.key));
}

/**
 * The hues a key takes, as its first angle on the vectorscope and how far it runs from there, in
 * degrees. A range runs up from `from` to `to`, through red where `to` is the lower: `[0, 360]` is
 * every hue, and `[360, 0]`, red to red, is red alone like `[0, 0]`.
 */
export function keyHues([from, to]: NonNullable<ColorKey["hue"]>): { from: number; width: number } {
  return { from: (from + HUE_RED_DEGREES) % 360, width: to < from ? to - from + 360 : to - from };
}

export function colorKeyProblem(key: ColorKey): string | undefined {
  if (!key.hue && !key.saturation && !key.brightness) return "A Key needs a hue, saturation or brightness range.";
  if (key.hue && !key.hue.every((degrees) => degrees >= 0 && degrees <= 360)) return "Key hue must be [from, to] in degrees within 0..360.";
  for (const name of ["saturation", "brightness"] as const) {
    const range = key[name];
    if (range && !(range[0] >= 0 && range[1] <= 1 && range[0] <= range[1])) return `Key ${name} must be [from, to] within 0..1, from below to.`;
  }
  return key.softness >= 0 && key.softness <= 1 ? undefined : "Key softness must be within 0..1.";
}

/** An item's effects with each correction's own laid open, in written order. */
export function flatEffects(effects: readonly GradeEffect[] = []): VisualEffect[] {
  return effects.flatMap((effect) => (effect.kind === "correction" ? effect.effects : [effect]));
}

/** Every keyframed track inside an item's effects: their own, and those of its corrections and their masks. */
export function effectAnimations(effects: readonly GradeEffect[] = []): AnimationIntent[] {
  return effects.flatMap((effect) => [
    ...(effect.animations ?? []),
    ...(effect.kind === "correction" ? [...effectAnimations(effect.effects), ...(effect.masks ?? []).flatMap((mask) => mask.animations ?? [])] : [])
  ]);
}

function rangeText(range: { min: number; max: number }): string {
  return range.max === Number.POSITIVE_INFINITY ? `at least ${range.min}` : `within ${range.min}..${range.max}`;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
