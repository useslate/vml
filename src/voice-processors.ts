import type { EqBand, VoiceProcessors } from "./types.js";

/** The Q a band takes when it names none: a bell an octave and a half wide, a shelf that never overshoots. */
export const EQ_DEFAULT_Q: Record<EqBand["kind"], number> = { bell: 1, lowShelf: Math.SQRT1_2, highShelf: Math.SQRT1_2 };
export const MAX_EQ_BANDS = 6;

/** What each number a recording's processors take may be. Times are seconds. */
export const VOICE_LIMITS = {
  eq: { lowCut: { min: 20, max: 400 }, frequency: { min: 20, max: 20000 }, gain: { min: -18, max: 18 }, q: { min: 0.3, max: 10 } },
  deEsser: { frequency: { min: 2000, max: 16000 }, max: { min: 0, max: 24 } },
  compressor: { threshold: { min: -60, max: 0 }, ratio: { min: 1, max: 20 }, attack: { min: 0.0001, max: 1 }, release: { min: 0.001, max: 5 }, makeup: { min: -24, max: 24 } }
} as const;

/** What the master's targets may be. */
export const LOUDNESS_LIMITS = {
  loudness: { min: -30, max: -8, unit: "LUFS" },
  ceiling: { min: -9, max: 0, unit: "dBTP" }
} as const;

function outside(name: string, value: number, range: { min: number; max: number }, unit: string): string | undefined {
  return value >= range.min && value <= range.max ? undefined : `${name} must be within ${range.min}..${range.max}${unit}, not ${value}.`;
}

export function eqProblem(eq: NonNullable<VoiceProcessors["eq"]>): string | undefined {
  const limits = VOICE_LIMITS.eq;
  if (eq.bands.length > MAX_EQ_BANDS) return `EQ takes at most ${MAX_EQ_BANDS} bands.`;
  return (eq.lowCut !== undefined ? outside("EQ lowCut", eq.lowCut, limits.lowCut, " Hz") : undefined)
    ?? eq.bands.map((band) => outside("An EQ band's frequency", band.frequency, limits.frequency, " Hz") ?? outside("An EQ band's gain", band.gain, limits.gain, " dB") ?? outside("An EQ band's Q", band.q, limits.q, "")).find((problem) => problem !== undefined);
}

export function deEsserProblem(deEsser: NonNullable<VoiceProcessors["deEsser"]>): string | undefined {
  return outside("DeEsser frequency", deEsser.frequency, VOICE_LIMITS.deEsser.frequency, " Hz") ?? outside("DeEsser max", deEsser.max, VOICE_LIMITS.deEsser.max, " dB");
}

export function compressorProblem(compressor: NonNullable<VoiceProcessors["compressor"]>): string | undefined {
  const limits = VOICE_LIMITS.compressor;
  return outside("Compressor threshold", compressor.threshold, limits.threshold, " dB")
    ?? outside("Compressor ratio", compressor.ratio, limits.ratio, "")
    ?? outside("Compressor attack", compressor.attack, limits.attack, " s")
    ?? outside("Compressor release", compressor.release, limits.release, " s")
    ?? outside("Compressor makeup", compressor.makeup, limits.makeup, " dB");
}
