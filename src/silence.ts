/**
 * Shared silence-detection contract for cut snapping.
 *
 * The compiler snaps cut boundaries into the pauses between words. For that to be
 * consistent across surfaces (desktop editor, web export, media worker), every
 * surface must detect silence with the SAME parameters and parse it the SAME way —
 * raw `silencedetect`, no adaptive threshold and no min-silence merging that would
 * swallow the short inter-word pauses snapping depends on.
 */

/** ffmpeg `-af` filter for cut-snap silence detection. Keep all surfaces on this exact value. */
export const SILENCE_DETECT_FILTER = "silencedetect=noise=-35dB:d=0.05";

/**
 * Parse ffmpeg silencedetect stderr into [start, end) intervals in seconds.
 * A trailing silence_start with no silence_end (audio ends in silence) closes at
 * the media duration when known, otherwise it is dropped.
 */
export function parseSilences(stderr: string, durationSeconds?: number): Array<{ start: number; end: number }> {
  const silences: Array<{ start: number; end: number }> = [];
  let open: number | null = null;
  for (const line of stderr.split("\n")) {
    const start = line.match(/silence_start:\s*(-?\d+(?:\.\d+)?)/);
    if (start) {
      // ffmpeg can date a silence the file opens with to before the file starts.
      open = Math.max(0, Number(start[1]));
      continue;
    }
    const end = line.match(/silence_end:\s*(-?\d+(?:\.\d+)?)/);
    if (end && open !== null) {
      silences.push({ start: open, end: Number(end[1]) });
      open = null;
    }
  }
  if (open !== null && durationSeconds !== undefined && durationSeconds > open) {
    silences.push({ start: open, end: durationSeconds });
  }
  return silences;
}
