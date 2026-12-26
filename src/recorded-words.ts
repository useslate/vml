import { basename, extname } from "pathe";
import { add, cmp, mul, rational, sub, toNumber } from "./rational.js";
import { speechSourceOperation } from "./speech.js";
import { operationTimeMap, sourceAt } from "./time-map.js";
import type { AssetDefinition } from "./model.js";
import type { Caption, CompiledSequence, HostFacts, Rational, TranscriptFacts, TranscriptWord } from "./types.js";

const HALF = rational(1, 2);

export function transcriptFactsFor(transcriptPath: string, facts: HostFacts): TranscriptFacts | undefined {
  const transcripts = facts.transcripts;
  if (!transcripts) {
    return undefined;
  }

  return transcripts[transcriptPath] ?? transcripts[basename(transcriptPath)] ?? transcripts[basename(transcriptPath, extname(transcriptPath))];
}

/** A word as it plays, with the recording that says it, its place among that recording's words, and the seconds of the recording it takes. */
export interface SaidWord {
  caption: Caption;
  /** The item that plays it; the pieces of one play an edit cuts in two are played by two. */
  operation: string;
  recording: string;
  word?: number;
  /** The seconds of the recording it takes, where a recording plays it; else where it plays. */
  from: number;
  to: number;
}

/**
 * The words a storyline says, in the order they play, each known by the recording that says it
 * (the sound, not the picture) and its place among that recording's words. The pieces of one
 * play of a recorded word that an edit cuts in two (a split clip, a split placement) play as one
 * word; the same word played again is another.
 */
export function saidWords(sequence: Pick<CompiledSequence, "operations">, assets: ReadonlyMap<string, AssetDefinition>, facts: HostFacts): SaidWord[] {
  const lookups = new Map<string, (at: Rational) => number>();
  function lookupForRecording(recording: string) {
    const cached = lookups.get(recording);
    if (cached) return cached;
    const transcript = assets.get(recording)?.transcript;
    const recorded = transcript === undefined ? [] : transcriptFactsFor(transcript, facts)?.words ?? [];
    const lookup = createRecordedWordLookup(recorded);
    lookups.set(recording, lookup);
    return lookup;
  }

  const said: SaidWord[] = [];
  for (const operation of sequence.operations) {
    if (operation.track !== "storyline" || operation.enabled === false) continue;
    const captions = operation.captions;
    if (!captions?.length) continue;
    const speech = speechSourceOperation(sequence, operation);
    const map = operationTimeMap(speech);
    const recording = speech.source?.assetId ?? "";
    const inRecording = (at: Caption["start"]) => (map ? sourceAt(map, sub(at, speech.start)) : at);
    const lookup = lookupForRecording(recording);
    for (const caption of captions) {
      const word = caption.corrected ? -1 : lookup(inRecording(add(caption.start, mul(caption.duration, HALF))));
      const startEdge = toNumber(inRecording(caption.start));
      const endEdge = toNumber(inRecording(add(caption.start, caption.duration)));
      said.push({
        caption,
        operation: operation.id,
        recording,
        ...(word >= 0 ? { word } : {}),
        from: Math.min(startEdge, endEdge),
        to: Math.max(startEdge, endEdge)
      });
    }
  }
  said.sort((left, right) => cmp(left.caption.start, right.caption.start));

  // Pieces of one play: the same recorded word (facts tell which; without them nothing is joined,
  // since running on cannot tell two words from one cut in two), the same word as written, played
  // by two items back to back on the timeline, the recording running on from one into the next
  // (either way, for reversed footage). A word played again from its start is another play.
  const continues = (last: SaidWord, piece: SaidWord) =>
    last.word !== undefined &&
    last.word === piece.word &&
    last.recording === piece.recording &&
    last.caption.text === piece.caption.text &&
    last.operation !== piece.operation &&
    cmp(add(last.caption.start, last.caption.duration), piece.caption.start) === 0 &&
    (Math.abs(piece.from - last.to) < 1e-6 || Math.abs(piece.to - last.from) < 1e-6);

  const joined: SaidWord[] = [];
  for (const piece of said) {
    const last = joined[joined.length - 1];
    if (!last || !continues(last, piece)) {
      joined.push(piece);
      continue;
    }
    const end = add(piece.caption.start, piece.caption.duration);
    joined[joined.length - 1] = {
      ...last,
      caption: { ...last.caption, duration: sub(end, last.caption.start) },
      from: Math.min(last.from, piece.from),
      to: Math.max(last.to, piece.to)
    };
  }
  return joined;
}

// Word identity is the first covering interval in recording order, even when words overlap.
// For chronological starts, search the running maximum end: the first one past the
// midpoint is the first possible match. A non-chronological transcript needs source order.
function createRecordedWordLookup(words: readonly TranscriptWord[]): (at: Rational) => number {
  const ends: Rational[] = [];
  for (const [index, word] of words.entries()) {
    const previous = words[index - 1];
    if (previous && cmp(previous.start, word.start) > 0) {
      return (at) => words.findIndex(({ start, end }) => cmp(start, at) <= 0 && cmp(at, end) < 0);
    }
    const last = ends.at(-1);
    ends.push(last && cmp(last, word.end) > 0 ? last : word.end);
  }
  return (at) => {
    let low = 0, high = ends.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const end = ends[mid];
      if (end && cmp(end, at) <= 0) low = mid + 1;
      else high = mid;
    }
    const candidate = words[low];
    return candidate && cmp(candidate.start, at) <= 0 ? low : -1;
  };
}
