import { fromDecimal, rational } from "./rational.js";
import type { Rational } from "./types.js";
import type { VideoProfile } from "./types.js";

export const defaultProfile: VideoProfile = {
  frameRate: rational(30, 1),
  width: 1920,
  height: 1080
};

// Vertical 9:16 profile for short-form output (1080x1920), mirroring the webapp
// FCPXML export's `VERTICAL_SEQUENCE_FORMAT`.
export const verticalProfile: VideoProfile = {
  frameRate: rational(30, 1),
  width: 1080,
  height: 1920
};

export const squareProfile: VideoProfile = {
  frameRate: rational(30, 1),
  width: 1080,
  height: 1080
};

// Feed portrait 4:5 (1080x1350) and 3:4 (1080x1440) profiles for Instagram/LinkedIn feed videos and carousels.
export const portrait4x5Profile: VideoProfile = {
  frameRate: rational(30, 1),
  width: 1080,
  height: 1350
};

export const portrait3x4Profile: VideoProfile = {
  frameRate: rational(30, 1),
  width: 1080,
  height: 1440
};

// Named delivery targets an author can request via <Output profile="…" />. The name
// is intent ("a vertical short"); the concrete width/fps stay derived, never authored.
export const namedProfiles: Record<string, VideoProfile> = {
  "landscape-1080p30": defaultProfile,
  "vertical-1080p30": verticalProfile,
  "portrait-4x5-1080p30": portrait4x5Profile,
  "portrait-3x4-1080p30": portrait3x4Profile,
  "square-1080p30": squareProfile
};

export function parseFrameRate(value: string): Rational {
  const fraction = /^(\d+)\/(\d+)$/.exec(value);
  const rate = fraction ? rational(Number(fraction[1]), Number(fraction[2])) : /^\d+(?:\.\d+)?$/.test(value) ? fromDecimal(Number(value)) : undefined;
  if (!rate || rate.num <= 0 || rate.den <= 0) throw new Error(`Invalid frame rate "${value}".`);
  return rate;
}
