import { cmp, mul, rational, sub } from "./rational.js";
import type { Rational } from "./types.js";

export type MulticamClockInput = {
  id: string;
  sync: "manual" | "timecode";
  angles: { id: string; assetId: string; offset?: Rational; timecode?: string; timecodeFrameRate?: Rational }[];
  audioAngle?: string;
};
export type MulticamClock = {
  angles: { id: string; assetId: string; offset: Rational }[];
  audioAngle?: string;
};

/** Offsets locate each recording's start on the shared clock: source = group time - offset. */
export function resolveMulticamClock(input: MulticamClockInput): MulticamClock {
  if (input.angles.length === 0) throw new Error(`Multicam "${input.id}" requires at least one angle.`);
  const ids = new Set<string>();
  for (const angle of input.angles) {
    if (!angle.id || !angle.assetId || ids.has(angle.id)) throw new Error(`Multicam "${input.id}" requires distinct angle ids and nonempty source assets.`);
    ids.add(angle.id);
    if (angle.offset) validateRational(angle.offset);
  }
  if (input.audioAngle && input.audioAngle !== "off" && !ids.has(input.audioAngle)) throw new Error(`Multicam "${input.id}" refers to unknown audio angle "${input.audioAngle}".`);
  const clocks = input.sync === "timecode" ? input.angles.map((angle) => {
    if (angle.offset !== undefined) return undefined;
    if (!angle.timecode || !angle.timecodeFrameRate) throw new Error(`Multicam angle "${angle.id}" requires timecode and its frame rate, or an explicit offset.`);
    return parseRecordingTimecode(angle.timecode, angle.timecodeFrameRate);
  }) : input.angles.map(() => undefined);
  let earliest: Rational | undefined, latest: Rational | undefined;
  for (const clock of clocks) {
    if (!clock) continue;
    if (!earliest || cmp(clock, earliest) < 0) earliest = clock;
    if (!latest || cmp(clock, latest) > 0) latest = clock;
  }
  if (earliest && latest && cmp(sub(latest, earliest), rational(12 * 60 * 60)) >= 0) throw new Error(`Multicam "${input.id}" has ambiguous timecode across a 24-hour wrap; author explicit offsets.`);
  const angles = input.angles.map((angle, index) => {
    const clock = clocks[index];
    const offset = angle.offset ?? (clock && earliest ? sub(clock, earliest) : rational(0));
    return { id: angle.id, assetId: angle.assetId, offset };
  });
  return { angles, ...(input.audioAngle && input.audioAngle !== "off" ? { audioAngle: input.audioAngle } : {}) };
}

function parseRecordingTimecode(value: string, rate: Rational): Rational {
  validateRational(rate);
  if (rate.num <= 0) throw new Error("Timecode frame rate must be positive.");
  const match = /^(\d{2}):(\d{2}):(\d{2})([:;])(\d{2})$/.exec(value);
  if (!match) throw new Error(`Invalid recording timecode "${value}"; use HH:MM:SS:FF or HH:MM:SS;FF.`);
  const hours = Number(match[1]), minutes = Number(match[2]), seconds = Number(match[3]), frames = Number(match[5]);
  const nominal = Math.round(rate.num / rate.den);
  if (hours > 23 || minutes > 59 || seconds > 59 || nominal < 1 || frames >= nominal) throw new Error(`Recording timecode "${value}" is outside its clock range.`);
  let dropped = 0;
  if (match[4] === ";") {
    const ntsc30 = rate.num * 1001 === 30000 * rate.den || rate.num * 100 === 2997 * rate.den;
    const ntsc60 = rate.num * 1001 === 60000 * rate.den || rate.num * 100 === 5994 * rate.den;
    if (!ntsc30 && !ntsc60) throw new Error("Drop-frame timecode requires 29.97 or 59.94 fps.");
    const drop = ntsc60 ? 4 : 2;
    if (minutes % 10 !== 0 && seconds === 0 && frames < drop) throw new Error(`Recording timecode "${value}" names a dropped frame.`);
    const totalMinutes = hours * 60 + minutes;
    dropped = drop * (totalMinutes - Math.floor(totalMinutes / 10));
  }
  const count = ((hours * 60 + minutes) * 60 + seconds) * nominal + frames - dropped;
  return mul(rational(count), rational(rate.den, rate.num));
}
function validateRational(value: Rational) {
  if (!Number.isSafeInteger(value.num) || !Number.isSafeInteger(value.den) || value.den <= 0) throw new Error("Multicam clock values require a valid rational.");
}
