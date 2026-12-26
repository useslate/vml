import { refineCutBoundaries } from "./compiler.js";

/** A span of source time, in seconds. */
export interface KeptRange {
  start: number;
  end: number;
}

const NEIGHBOR_WORD_TOLERANCE = 0.001;

// A silence this long INSIDE a kept range is dead air (a mid-take pause the speaker took),
// not rhythm — the range is split there and the pause dropped, the jump-cut a human makes.
const MIN_INTERNAL_SILENCE_SECONDS = 0.7;

// A hair of silence kept on each side of every cut so soft onsets/tails aren't shaved.
const CUT_ROLL_SECONDS = 0.05;

// A short range whose source carries no transcribed speech is a leftover fragment (an
// interval that lands in a silence, or a sliver a snap or split left behind), not a cut.
// Longer ranges are kept in case a silent hold was intentional.
const WORDLESS_FRAGMENT_MAX_SECONDS = 1.0;

/**
 * Turns one kept range, as picked on transcript word times, into the ranges that play.
 *
 * Its outer boundaries snap to the neighboring speech edges (`refineCutBoundaries`), it is
 * split at every long internal silence so mid-take pauses are dropped, and a short piece
 * that holds no transcribed word is discarded. Audio facts drive the split, not word times
 * (which run long across pauses), so it survives mistimed words. Without silence facts the
 * range is returned as it came.
 *
 * `words` are the source's transcript words sorted by start. A writer calls this once and
 * stores the result; the stored ranges are then played as written.
 */
export function finalizeKeptRanges(
  range: KeptRange,
  words: ReadonlyArray<KeptRange>,
  silences: ReadonlyArray<KeptRange>
): KeptRange[] {
  const pieces = silences.length === 0 ? [{ start: range.start, end: range.end }] : split(snapToSpeech(range, words, silences), silences);
  return pieces.filter((piece) => !isWordlessFragment(piece, words));
}

/**
 * The ranges narrated footage plays: what the picture shows goes on while nobody speaks, so the
 * kept ranges are joined across their pauses (`bridgePauses`) and each is snapped to the speech
 * at its edges, never split inside. Without silence facts the joined ranges are returned as they are.
 */
export function finalizeNarratedRanges(
  ranges: ReadonlyArray<KeptRange>,
  words: ReadonlyArray<KeptRange>,
  silences: ReadonlyArray<KeptRange>
): KeptRange[] {
  const bridged = bridgePauses(ranges, words);
  return silences.length === 0 ? bridged : bridged.map((range) => snapToSpeech(range, words, silences));
}

/**
 * Consecutive kept ranges joined across any gap that holds no words, so only a retake left out
 * of the cut still splits them.
 */
export function bridgePauses(ranges: ReadonlyArray<KeptRange>, words: ReadonlyArray<KeptRange>): KeptRange[] {
  const bridged: KeptRange[] = [];
  for (const range of [...ranges].sort((left, right) => left.start - right.start)) {
    const previous = bridged.at(-1);
    const spokenBetween = previous !== undefined && words.some((word) => {
      const midpoint = (word.start + word.end) / 2;
      return midpoint > previous.end && midpoint < range.start;
    });
    if (previous && !spokenBetween) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      bridged.push({ start: range.start, end: range.end });
    }
  }
  return bridged;
}

// The range's outer boundaries snapped to the speech edges of the silences around it.
function snapToSpeech(range: KeptRange, words: ReadonlyArray<KeptRange>, silences: ReadonlyArray<KeptRange>): KeptRange {
  // Scan until the first word past the range end.
  let prevWordEnd: number | undefined;
  let nextWordStart: number | undefined;
  for (const word of words) {
    if (word.end <= range.start + NEIGHBOR_WORD_TOLERANCE) {
      prevWordEnd = prevWordEnd === undefined ? word.end : Math.max(prevWordEnd, word.end);
    }
    if (word.start >= range.end - NEIGHBOR_WORD_TOLERANCE) {
      nextWordStart = word.start;
      break;
    }
  }

  return refineCutBoundaries({
    start: range.start,
    end: range.end,
    ...(prevWordEnd !== undefined ? { prevWordEnd } : {}),
    ...(nextWordStart !== undefined ? { nextWordStart } : {}),
    silences
  });
}

function split(refined: KeptRange, silences: ReadonlyArray<KeptRange>): KeptRange[] {
  // Long silences strictly inside the refined range become jump-cut points. Each kept run
  // keeps a roll of silence after its last word and before its next word; the dead air
  // between is dropped.
  const pieces: KeptRange[] = [];
  let cursor = refined.start;
  for (const silence of silences) {
    const start = Math.max(silence.start, refined.start);
    const end = Math.min(silence.end, refined.end);
    if (end - start < MIN_INTERNAL_SILENCE_SECONDS) continue;
    if (start <= refined.start || end >= refined.end) continue; // boundary pauses already handled
    const roll = Math.min(CUT_ROLL_SECONDS, (end - start) / 2);
    const runEnd = start + roll;
    if (runEnd > cursor) pieces.push({ start: cursor, end: runEnd });
    cursor = end - roll;
  }
  if (refined.end > cursor) pieces.push({ start: cursor, end: refined.end });
  return pieces;
}

// Only judged when the source has a transcript at all.
function isWordlessFragment(range: KeptRange, words: ReadonlyArray<KeptRange>): boolean {
  if (words.length === 0) return false;
  if (range.end - range.start >= WORDLESS_FRAGMENT_MAX_SECONDS) return false;
  return !words.some(
    (word) => Math.min(range.end, word.end) - Math.max(range.start, word.start) > NEIGHBOR_WORD_TOLERANCE
  );
}
