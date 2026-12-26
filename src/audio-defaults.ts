export const AUDIO_DUCK_GAIN = 0.35;
/** dBTP a master with a loudness holds its peaks at when it names no ceiling. */
export const DEFAULT_TRUE_PEAK_CEILING = -1;

/** The buses every sequence has without declaring them. */
export const BUILT_IN_BUSES: ReadonlySet<string> = new Set(["master", "dialogue", "music", "sfx", "ambience"]);
export const AUDIO_DUCK_RAMP_FRAMES = 8;

/** The compiler's implicit routing; native exports need not warn about a plain role bus. */
export function defaultAudioBus(track: "storyline" | "connected", role: string): string {
  return track === "storyline" || role === "voiceover" || role === "dialogue" ? "dialogue"
    : role === "sfx" ? "sfx" : role === "ambience" ? "ambience" : "music";
}
