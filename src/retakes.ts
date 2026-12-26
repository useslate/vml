import { tokens } from "./speech.js";

// Retakes: a creator who stumbles says the line again, so a line said again later is one they
// redid, and its last take is the one they meant. `vml check` warns on a clip that plays an
// earlier take (VML_RETAKE), and decides what a retake is here.

/** A sentence this many words long, said again later in the take, is a retake rather than a phrase that recurs. */
export const RETAKE_WORDS = 4;

/**
 * How much of a line a later sentence must share, word for word and in order, to be the line said
 * again in other words: twice the shared words over both sentences' words.
 */
const RETAKE_LIKENESS = 0.8;

/** A word that ends a sentence, or breaks one off ("skill--") for the speaker to start it again. */
export function endsSentence(text: string): boolean {
  return /([.!?]["”’)]*|--|—)$/.test(text);
}

/** A sentence long enough that saying it again redoes it. */
export function isRetakeLine(sentence: string): boolean {
  return tokens(sentence).length >= RETAKE_WORDS;
}

/**
 * Whether `later` says `line` again in other words: not word for word, but sharing most of its
 * words in the same order ("a very demanding job" said again as "a somewhat demanding job").
 */
export function redoesInOtherWords(later: string, line: string): boolean {
  const redone = tokens(line);
  const said = tokens(later);
  if (redone.length < RETAKE_WORDS || said.length < RETAKE_WORDS) return false;
  if (redone.length === said.length && redone.every((token, index) => token === said[index])) return false;
  const words = redone.length + said.length;
  // Two sentences of very different lengths cannot share enough to be alike.
  if ((2 * Math.min(redone.length, said.length)) / words < RETAKE_LIKENESS) return false;
  return (2 * sharedInOrder(redone, said)) / words >= RETAKE_LIKENESS;
}

/** How many words two runs share in the same order, not necessarily side by side. */
function sharedInOrder(left: string[], right: string[]): number {
  let previous = new Array<number>(right.length + 1).fill(0);
  for (const token of left) {
    const current = [0];
    right.forEach((other, index) => {
      current.push(token === other ? (previous[index] ?? 0) + 1 : Math.max(previous[index + 1] ?? 0, current[index] ?? 0));
    });
    previous = current;
  }
  return previous[right.length] ?? 0;
}

/** A run of words, as the indexes of its first and last word. */
export interface WordSpan {
  first: number;
  last: number;
}

/**
 * The sentences of a run of words, each ending on a word that ends one (`endsSentence`). Words
 * after the last such word belong to no sentence.
 */
export function sentenceSpans(words: ReadonlyArray<{ text: string }>): WordSpan[] {
  const spans: WordSpan[] = [];
  let first = 0;
  words.forEach((word, index) => {
    if (!endsSentence(word.text)) return;
    spans.push({ first, last: index });
    first = index + 1;
  });
  return spans;
}

/** What a span of words says, word by word. */
export function spanText(words: ReadonlyArray<{ text: string }>, span: WordSpan): string {
  return words
    .slice(span.first, span.last + 1)
    .map((word) => word.text)
    .join(" ");
}
