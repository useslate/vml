import { add, cmp, rational, sub } from "./rational.js";
import type { Caption, CaptionsDeclaration, PlanOperation, Rational } from "./types.js";

// Whether an operation's words are captioned. Only the storyline speaks: a connected copy
// of A-roll (a masked subject layer, a picture-in-picture) never captions the same words
// twice. A Segment/Clip `captions="on|off"` overrides the sequence's <Captions default>.
export function showsCaptions(operation: PlanOperation, captions: CaptionsDeclaration): boolean {
  return operation.track === "storyline" && (operation.captionsOn ?? captions.defaultOn);
}

/**
 * How spoken words are paged into captions. A page closes at whichever rule trips first:
 * the word cap, the character cap, a pause in the speech, or the end of a sentence. A
 * cut always closes a page too, because each storyline item is paged on its own.
 */
export interface CaptionPaging {
  /** Most words on one page (`wordsPerChunk`). */
  maxWords: number;
  /** Most characters on one page, spaces between words included. A longer single word still gets its own page. */
  maxChars?: number;
  /** A silence at least this long between two words starts a new page. */
  pauseBreak?: Rational;
  /** A word that ends a sentence (`.`, `?`, `!`, `…`) closes its page. */
  sentenceBreaks?: boolean;
  /** Share a sentence out over its pages instead of filling each to its cap (`pauseBreak="0.4s phrases"`). */
  phrases?: boolean;
}

/** Characters on one page unless `<Captions maxChars>` says otherwise: a short line a phone can read at a glance. */
export const DEFAULT_CAPTION_MAX_CHARS = 32;
/** The silence that starts a new page unless `<Captions pauseBreak>` says otherwise: a breath, not the gap between words. */
export const DEFAULT_CAPTION_PAUSE_BREAK = rational(1, 2);

/** The paging a `<Captions>` declaration asks for, with the defaults filled in. */
export function captionPaging(declaration: Pick<CaptionsDeclaration, "wordsPerChunk" | "maxChars" | "pauseBreak" | "breaks">): CaptionPaging {
  const pauseBreak = declaration.pauseBreak === false ? undefined : (declaration.pauseBreak ?? DEFAULT_CAPTION_PAUSE_BREAK);
  return {
    maxWords: declaration.wordsPerChunk,
    maxChars: declaration.maxChars ?? DEFAULT_CAPTION_MAX_CHARS,
    ...(pauseBreak ? { pauseBreak } : {}),
    sentenceBreaks: true,
    ...(declaration.breaks === "phrases" ? { phrases: true } : {})
  };
}

// Abbreviations whose period does not end a sentence. Lowercase, without the period.
const ABBREVIATIONS = new Set(["mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "eg", "ie", "approx"]);
const CLOSERS = /["'”’)\]}»]+$/u;

/** Whether a word ends its sentence: it closes on `.`, `?`, `!` or `…`, and is not an abbreviation or initialism. */
export function endsSentence(text: string): boolean {
  const word = text.trim().replace(CLOSERS, "");
  if (/[?!…]$/u.test(word)) return true;
  if (!word.endsWith(".")) return false;
  if (word.endsWith("..")) return true;
  const stem = word.slice(0, -1);
  // U.S. / e.g. / i.e.: a period inside the word marks an initialism, not an ending.
  if (stem.includes(".")) return false;
  if (/^\p{Lu}$/u.test(stem)) return false;
  return !ABBREVIATIONS.has(stem.toLowerCase().replace(/[^\p{L}]/gu, ""));
}

function wholeWords(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : undefined;
}

/** Whether the speech itself ends a page between two words: a pause, or the end of a sentence. */
function speechBreaks(previous: Caption, word: Caption, paging: CaptionPaging): boolean {
  const silence = sub(word.start, add(previous.start, previous.duration));
  const paused = paging.pauseBreak !== undefined && cmp(silence, paging.pauseBreak) >= 0;
  return paused || (paging.sentenceBreaks === true && endsSentence(previous.text));
}

/** The words between one break in the speech and the next. */
function stretches(captions: Caption[], paging: CaptionPaging): Caption[][] {
  const runs: Caption[][] = [];
  for (const word of captions) {
    const run = runs.at(-1);
    const previous = run?.at(-1);
    if (run && previous && !speechBreaks(previous, word, paging)) run.push(word);
    else runs.push([word]);
  }
  return runs;
}

/** What a break after `text` costs: nothing after a comma, most after a short word such as "and", "the" or "de", which belongs to the next one. */
function breakCost(text: string): number {
  if (/[,;:\u2013\u2014]$/u.test(text.trim().replace(CLOSERS, ""))) return 0;
  return text.replace(/[^\p{L}]/gu, "").length <= 3 ? 0.7 : 0.3;
}

/**
 * One stretch on as few pages as its caps allow, broken where it reads best: pages of about the same length, a break
 * after a comma rather than inside a phrase, and no word or two left on a page alone.
 */
function phrasePages(words: Caption[], maxWords: number, maxChars: number | undefined): Array<[Caption, ...Caption[]]> {
  // The best way to page the words up to each one: how many pages, what they cost, and where the last one starts.
  const best = [{ pages: 0, cost: 0, from: 0 }];
  for (let end = 1; end <= words.length; end += 1) {
    let choice: (typeof best)[number] | undefined;
    let length = -1;
    for (let from = end - 1; from >= 0 && end - from <= maxWords; from -= 1) {
      length += 1 + (words[from]?.text.length ?? 0);
      if (from < end - 1 && maxChars !== undefined && length > maxChars) break;
      const before = best[from];
      if (!before) break;
      const count = end - from;
      const alone = count === words.length ? 0 : count === 1 && maxWords > 2 ? 1 : count === 2 && maxWords > 3 ? 0.5 : 0;
      const last = words[end - 1];
      const cost = before.cost + (maxChars === undefined ? count / maxWords : length / maxChars) ** 2 + alone
        + (last && end < words.length ? breakCost(last.text) : 0);
      const pages = before.pages + 1;
      if (!choice || pages < choice.pages || (pages === choice.pages && cost < choice.cost)) choice = { pages, cost, from };
    }
    best.push(choice ?? { pages: end, cost: 0, from: end - 1 });
  }
  const pages: Array<[Caption, ...Caption[]]> = [];
  for (let end = words.length; end > 0; end = best[end]?.from ?? 0) {
    const [first, ...rest] = words.slice(best[end]?.from ?? 0, end);
    if (first) pages.unshift([first, ...rest]);
  }
  return pages;
}

/**
 * Group per-word captions into non-empty pages, in order, every word kept. The plan keeps
 * per-word captions (they drive transcript tokens and deletion mapping); paging applies
 * only where captions are consumed, and consumers that need the words keep the group.
 */
export function chunkCaptionGroups(captions: Caption[], paging: CaptionPaging): Array<[Caption, ...Caption[]]> {
  const maxWords = wholeWords(paging.maxWords) ?? 1;
  const maxChars = wholeWords(paging.maxChars);
  if (paging.phrases) return stretches(captions, paging).flatMap((stretch) => phrasePages(stretch, maxWords, maxChars));
  const groups: Array<[Caption, ...Caption[]]> = [];
  let page: Caption[] = [];
  let length = 0;

  const close = () => {
    const [first, ...rest] = page;
    if (first) groups.push([first, ...rest]);
    page = [];
    length = 0;
  };

  for (const word of captions) {
    const previous = page.at(-1);
    if (previous) {
      const full = page.length >= maxWords;
      const tooLong = maxChars !== undefined && length + 1 + word.text.length > maxChars;
      if (full || tooLong || speechBreaks(previous, word, paging)) close();
    }
    length += (page.length > 0 ? 1 : 0) + word.text.length;
    page.push(word);
  }
  close();
  return groups;
}

// Merge each group into one caption visible from its first word's start to its last
// word's end, so word timing is honored and inter-chunk pauses stay caption-free.
export function chunkCaptions(captions: Caption[], paging: CaptionPaging): Caption[] {
  return chunkCaptionGroups(captions, paging).map(([first, ...rest]) => {
    const last = rest.at(-1) ?? first;
    return {
      text: [first, ...rest].map((caption) => caption.text).join(" "),
      start: first.start,
      duration: sub(add(last.start, last.duration), first.start),
      sourceMap: first.sourceMap
    };
  });
}
