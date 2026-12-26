import type { Rational, TimeRange, VideoProfile } from "./types.js";

const TIME_RE = /^(-?\d+(?:\.\d+)?)(?:\/(\d+))?(ms|s|m|f)?$/;

export function rational(num: number, den = 1): Rational {
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) {
    throw new Error(`Invalid rational ${num}/${den}`);
  }

  return small(Math.trunc(num), Math.trunc(den)) ?? normalized(BigInt(Math.trunc(num)), BigInt(Math.trunc(den)));
}

export function fromDecimal(value: number): Rational {
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid decimal ${value}`);
  }

  const [coefficient = "0", exponent = "0"] = String(value).split("e");
  const places = coefficient.split(".")[1]?.length ?? 0;
  const scale = places - Number(exponent);
  const num = BigInt(coefficient.replace(".", ""));
  return scale >= 0 ? normalized(num, 10n ** BigInt(scale)) : normalized(num * 10n ** BigInt(-scale), 1n);
}

// Time is exact: every operation below is integer arithmetic on numerators and denominators. Doubles
// hold every integer under 2^53 exactly, and JavaScriptCore in an app (no JIT) runs BigInt many
// times slower than doubles, so each operation works in doubles while every product it forms is a
// safe integer and in BigInt beyond. Both give the same result.

export function add(a: Rational, b: Rational): Rational {
  const left = a.num * b.den, right = b.num * a.den, den = a.den * b.den;
  return (Number.isSafeInteger(left) && Number.isSafeInteger(right) ? small(left + right, den) : undefined)
    ?? normalized(BigInt(a.num) * BigInt(b.den) + BigInt(b.num) * BigInt(a.den), BigInt(a.den) * BigInt(b.den));
}

export function sub(a: Rational, b: Rational): Rational {
  const left = a.num * b.den, right = b.num * a.den, den = a.den * b.den;
  return (Number.isSafeInteger(left) && Number.isSafeInteger(right) ? small(left - right, den) : undefined)
    ?? normalized(BigInt(a.num) * BigInt(b.den) - BigInt(b.num) * BigInt(a.den), BigInt(a.den) * BigInt(b.den));
}

export function mul(a: Rational, b: Rational): Rational {
  return small(a.num * b.num, a.den * b.den) ?? normalized(BigInt(a.num) * BigInt(b.num), BigInt(a.den) * BigInt(b.den));
}

export function cmp(a: Rational, b: Rational): number {
  const left = a.num * b.den, right = b.num * a.den;
  if (Number.isSafeInteger(left) && Number.isSafeInteger(right)) return left - right;
  return Number(BigInt(a.num) * BigInt(b.den) - BigInt(b.num) * BigInt(a.den));
}

export function max(a: Rational, b: Rational): Rational {
  return cmp(a, b) >= 0 ? a : b;
}

export function min(a: Rational, b: Rational): Rational {
  return cmp(a, b) <= 0 ? a : b;
}

export function toNumber(value: Rational): number {
  return value.num / value.den;
}

export function parseDuration(value: string, profile?: VideoProfile): Rational {
  const match = TIME_RE.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid duration "${value}"`);
  }

  const amount = match[2] ? mul(fromDecimal(Number(match[1])), rational(1, Number(match[2]))) : fromDecimal(Number(match[1]));
  const unit = match[3] ?? "s";

  if (unit === "ms") {
    return mul(amount, rational(1, 1000));
  }

  if (unit === "m") {
    return mul(amount, rational(60));
  }

  if (unit === "f") {
    if (!profile) {
      throw new Error(`Frame duration "${value}" requires a video profile`);
    }

    return mul(amount, rational(profile.frameRate.den, profile.frameRate.num));
  }

  return amount;
}

const RATE_RE = /^(\d+(?:\.\d+)?)(%|x)?$/;

/** Parses a numeric playback rate: "50%" -> 1/2, "200%" -> 2, "2x" -> 2, "0.5" -> 1/2. */
export function parsePlaybackRate(value: string): Rational {
  const match = RATE_RE.exec(value.trim());
  if (!match || Number(match[1]) <= 0) {
    throw new Error(`Invalid speed "${value}"`);
  }

  const base = fromDecimal(Number(match[1]));
  return match[2] === "%" ? mul(base, rational(1, 100)) : base;
}

export function parseRange(value: string, profile?: VideoProfile): TimeRange {
  const [rawStart, rawEnd, extra] = value.split("..");
  if (rawStart === undefined || rawEnd === undefined || extra !== undefined || !TIME_RE.test(rawStart.trim()) || !TIME_RE.test(rawEnd.trim())) {
    throw new Error(`Invalid range "${value}": write start..end with units, like 76s..78s`);
  }

  const start = parseDuration(rawStart, profile);
  const end = parseDuration(rawEnd, profile);
  if (cmp(end, start) <= 0) {
    throw new Error(`Range must end after it starts: "${value}"`);
  }

  return { start, end };
}

export function durationOf(range: TimeRange): Rational {
  return sub(range.end, range.start);
}

export function rangesIntersect(a: TimeRange, b: TimeRange): boolean {
  return cmp(a.start, b.end) < 0 && cmp(b.start, a.end) < 0;
}

export function seconds(value: Rational): string {
  const canonical = rational(value.num, value.den);
  let factor = BigInt(canonical.den);
  for (const prime of [2n, 5n]) while (factor % prime === 0n) factor /= prime;
  if (factor !== 1n) return `${canonical.num}/${canonical.den}s`;
  const denominator = BigInt(canonical.den), sign = canonical.num < 0 ? "-" : "";
  const numerator = BigInt(Math.abs(canonical.num));
  let text = `${sign}${numerator / denominator}`, remainder = numerator % denominator;
  if (remainder) text += ".";
  while (remainder) {
    remainder *= 10n;
    text += String(remainder / denominator);
    remainder %= denominator;
  }
  return `${text}s`;
}

export function toFrames(value: Rational, profile: VideoProfile): number {
  return Math.round(toNumber(mul(value, profile.frameRate)));
}

/** NTSC clocks run at n·1000/1001; no supported rate has a larger denominator. */
const FRAME_RATE_DENOMINATOR_LIMIT = 1001;
/** A fractional frame position lands on a 1/1000-frame grid when it becomes time. */
const SUBFRAME_STEPS = 1000;

/**
 * The exact clock a numeric frame rate stands for. A number such as `24000 / 1001` prints as
 * 23.976023976023978; read through its decimal digits it becomes a fraction over 10^15 that
 * overflows on the next multiplication. Every supported rate is n or n·1000/1001, so the clock
 * is the nearest fraction whose denominator is at most 1001.
 */
export function frameRateOf(fps: number): Rational {
  if (!Number.isFinite(fps) || fps <= 0) throw new Error(`Invalid frame rate ${fps}`);
  return nearestFraction(fps, FRAME_RATE_DENOMINATOR_LIMIT);
}

/** The time at a frame position on a profile's clock; a fractional position snaps to a 1/1000-frame grid. */
export function frameTime(frame: number, profile: VideoProfile): Rational {
  if (!Number.isFinite(frame)) throw new Error(`Invalid frame position ${frame}`);
  return rational(Math.round(frame * SUBFRAME_STEPS) * profile.frameRate.den, SUBFRAME_STEPS * profile.frameRate.num);
}

/** The closest fraction to `value` whose denominator is at most `limit` (continued-fraction convergents). */
function nearestFraction(value: number, limit: number): Rational {
  let [p0, q0, p1, q1] = [0, 1, 1, 0];
  let remainder = value;
  for (;;) {
    const term = Math.floor(remainder);
    const q2 = q0 + term * q1;
    if (q2 > limit) break;
    [p0, q0, p1, q1] = [p1, q1, p0 + term * p1, q2];
    const fraction = remainder - term;
    if (fraction < 1e-12) break;
    remainder = 1 / fraction;
  }
  const steps = Math.floor((limit - q0) / q1);
  const bound = { num: p0 + steps * p1, den: q0 + steps * q1 };
  const best = Math.abs(bound.num / bound.den - value) < Math.abs(p1 / q1 - value) ? bound : { num: p1, den: q1 };
  return rational(best.num, best.den);
}

/** `num/den` in lowest terms when both are safe integers; `normalized` takes every other case. */
function small(num: number, den: number): Rational | undefined {
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || den === 0) return undefined;
  if (num === 0) return { num: 0, den: 1 };
  const numerator = den < 0 ? -num : num, denominator = den < 0 ? -den : den;
  let left = numerator < 0 ? -numerator : numerator, right = denominator;
  while (right !== 0) {
    const next = left % right;
    left = right;
    right = next;
  }
  return { num: numerator / left, den: denominator / left };
}

function normalized(num: bigint, den: bigint): Rational {
  if (den === 0n) throw new Error("A rational denominator must not be zero.");
  const sign = den < 0n ? -1n : 1n;
  const numerator = num * sign, denominator = den * sign;
  const divisor = gcd(numerator < 0n ? -numerator : numerator, denominator);
  const n = numerator / divisor, d = denominator / divisor;
  const result = { num: Number(n), den: Number(d) };
  if (!Number.isFinite(result.num) || !Number.isFinite(result.den) || BigInt(result.num) !== n || BigInt(result.den) !== d) throw new Error("Rational timing exceeds the representable integer range.");
  return result;
}

function gcd(a: bigint, b: bigint): bigint {
  let left = a;
  let right = b;

  while (right !== 0n) {
    const next = left % right;
    left = right;
    right = next;
  }

  return left || 1n;
}
