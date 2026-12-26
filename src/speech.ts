import { add, cmp } from "./rational.js";
import type { Caption, CompiledSequence, PlanOperation, Rational } from "./types.js";

/**
 * The operation that carries an authored clip's speech: a multicam's audio angle, independently of
 * its picture angle. A synced clip's words are its camera's own, so it keeps them.
 */
export function speechSourceOperation(sequence: Pick<CompiledSequence, "operations">, operation: PlanOperation): PlanOperation {
  if (operation.kind === "audio" || !operation.linkId || operation.sound) return operation;
  const audio = sequence.operations.find((candidate) => candidate.kind === "audio" && candidate.linkId === operation.linkId);
  if (audio) return audio;
  if (operation.transcript) throw new Error(`Linked speech "${operation.id}" has no recording source.`);
  return operation;
}

// Spoken words and cue phrases. A scene placed over the speaker can time its beats to what
// is being said: a `cue` prop names a phrase, and the scene starts that beat on the frame the
// phrase is spoken. The renderer and `vml check` both match cues through `findCue`, so a cue
// the check accepts is the cue the scene finds.

/** The storyline's spoken words that start within [start, end), in sequence time. */
export function spokenWords(sequence: Pick<CompiledSequence, "operations">, start: Rational, end: Rational): Caption[] {
  return wordsStarting(storylineWords(sequence), start, end);
}

/** The storyline's spoken words in the order they are said, in sequence time. */
export function storylineWords(sequence: Pick<CompiledSequence, "operations">): Caption[] {
  return sequence.operations
    .filter((operation) => operation.track === "storyline" && operation.enabled !== false)
    .flatMap((operation) => operation.captions ?? [])
    .sort((left, right) => cmp(left.start, right.start));
}

/** Of words in the order they are said, those that start within [start, end). */
export function wordsStarting(words: ReadonlyArray<Caption>, start: Rational, end: Rational): Caption[] {
  return words.slice(firstFrom(words, start), firstFrom(words, end));
}

/** The index of the first word, of words in the order they are said, that starts at `time` or later. */
function firstFrom(words: ReadonlyArray<Caption>, time: Rational): number {
  let low = 0;
  let high = words.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const word = words[middle];
    if (word !== undefined && cmp(word.start, time) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Of words in the order they are said (`storylineWords`), those spoken while an operation plays. */
export function spokenDuring(words: ReadonlyArray<Caption>, operation: { start: Rational; duration: Rational }): Caption[] {
  return wordsStarting(words, operation.start, add(operation.start, operation.duration));
}

/** Index of the word that begins the first occurrence of `phrase`, ignoring case and punctuation. */
export function findCue(words: ReadonlyArray<{ text: string }>, phrase: string): number | undefined {
  return findPhrase(words, phrase)?.first;
}

/**
 * The words that say `phrase`, first to last, ignoring case and punctuation: its first occurrence,
 * or its `occurrence`-th. The matching every reader of spoken words shares (scene cues, word anchors).
 */
export function findPhrase(words: ReadonlyArray<{ text: string }>, phrase: string, occurrence = 1): { first: number; last: number } | undefined {
  const target = tokens(phrase);
  if (target.length === 0 || occurrence < 1) return undefined;
  const spoken = spokenTokens(words);
  let found = 0;
  for (let index = findTokens(spoken, target); index !== undefined; index = findTokens(spoken, target, index + 1)) {
    found += 1;
    const first = spoken[index]?.wordIndex;
    const last = spoken[index + target.length - 1]?.wordIndex;
    if (found === occurrence && first !== undefined && last !== undefined) return { first, last };
  }
  return undefined;
}

/**
 * What is said that comes closest to `phrase`, as it is written: for whoever hung something on words nobody says. The
 * recognizer spells a word its own way, so a stretch is judged by its letters.
 */
export function nearestSaid(words: ReadonlyArray<{ text: string }>, phrase: string): string | undefined {
  const target = tokens(phrase).join(" ");
  const length = Math.max(1, tokens(phrase).length);
  let nearest: { text: string; apart: number } | undefined;
  for (let first = 0; first < words.length; first += 1) {
    for (const count of [length, length + 1, length - 1]) {
      if (count < 1 || first + count > words.length) continue;
      const text = words.slice(first, first + count).map((word) => word.text).join(" ");
      const apart = lettersApart(tokens(text).join(" "), target);
      if (!nearest || apart < nearest.apart) nearest = { text, apart };
    }
  }
  return nearest?.text.replace(/[.,;:!?…]+$/, "");
}

/** How many letters to put in, take out or change to make one of the other. */
function lettersApart(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1) {
      next[j] = Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, (row[j - 1] ?? 0) + (left[i - 1] === right[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[right.length] ?? 0;
}

/**
 * Spoken words as one flat stream of tokens, each with the word it was said in. Phrases are
 * matched on this stream, so "twenty-two" spoken as one word matches either spelling.
 */
export function spokenTokens(words: ReadonlyArray<{ text: string }>): Array<{ token: string; wordIndex: number }> {
  return words.flatMap((word, wordIndex) => tokens(word.text).map((token) => ({ token, wordIndex })));
}

/** Where in `spoken`, at `from` or after, the tokens of `target` are first said in a row. */
export function findTokens(spoken: ReadonlyArray<{ token: string }>, target: ReadonlyArray<string>, from = 0): number | undefined {
  if (target.length === 0) return undefined;
  for (let index = Math.max(0, from); index + target.length <= spoken.length; index += 1) {
    if (target.every((token, offset) => spoken[index + offset]?.token === token)) return index;
  }
  return undefined;
}

/** Every `cue` string in a component's props, at any depth (`cue`, `items[2].cue`, …). */
export function cuePhrases(props: unknown): string[] {
  if (Array.isArray(props)) return props.flatMap(cuePhrases);
  if (typeof props !== "object" || props === null) return [];
  return Object.entries(props).flatMap(([key, value]) => (key === "cue" && typeof value === "string" ? [value] : cuePhrases(value)));
}

/** The words of `text`, lower-cased, with punctuation and apostrophes dropped. */
export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’']/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
}
