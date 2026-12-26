import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { captionPaging, chunkCaptionGroups, chunkCaptions, DEFAULT_CAPTION_MAX_CHARS, DEFAULT_CAPTION_PAUSE_BREAK, endsSentence, type CaptionPaging } from "../src/captions.js";
import { add, cmp, rational, sub } from "../src/rational.js";
import type { Caption, SourceRange } from "../src/types.js";

const sourceMap: SourceRange = {
  file: "main.vmlt",
  start: { line: 1, column: 1, offset: 0 },
  end: { line: 1, column: 1, offset: 0 }
};

function word(text: string, startMs: number, durationMs: number): Caption {
  return { text, start: rational(startMs, 1000), duration: rational(durationMs, 1000), sourceMap };
}

/** Words said back to back, `durationMs` each, with `gapsMs[i]` of silence before word i + 1. */
function spoken(texts: string[], durationMs = 300, gapsMs: number[] = []): Caption[] {
  let cursor = 0;
  return texts.map((text, index) => {
    const caption = word(text, cursor, durationMs);
    cursor += durationMs + (gapsMs[index] ?? 0);
    return caption;
  });
}

const texts = (groups: Caption[][]) => groups.map((group) => group.map((entry) => entry.text).join(" "));

describe("chunkCaptions", () => {
  const words = [word("one", 0, 400), word("two", 500, 300), word("three", 1000, 500), word("four", 2000, 250)];

  test("one word per chunk reproduces the per-word captions", () => {
    expect(chunkCaptions(words, { maxWords: 1 })).toEqual(words);
  });

  test("groups N words spanning first word start to last word end, leaving inter-chunk pauses caption-free", () => {
    const chunks = chunkCaptions(words, { maxWords: 3 });
    expect(chunks).toEqual([
      { text: "one two three", start: rational(0, 1000), duration: rational(1500, 1000), sourceMap },
      { text: "four", start: rational(2000, 1000), duration: rational(250, 1000), sourceMap }
    ]);
  });

  test("a chunk larger than the caption list yields a single chunk", () => {
    const chunks = chunkCaptions(words, { maxWords: 8 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toBe("one two three four");
    expect(chunks[0]!.start).toEqual(rational(0, 1000));
    expect(chunks[0]!.duration).toEqual(rational(2250, 1000));
  });

  test("empty input and degenerate sizes are inert", () => {
    expect(chunkCaptions([], { maxWords: 3 })).toEqual([]);
    expect(chunkCaptions(words, { maxWords: 0 })).toEqual(words);
    expect(chunkCaptions(words, { maxWords: 2.7 })).toEqual(chunkCaptions(words, { maxWords: 2 }));
    expect(chunkCaptions(words, { maxWords: Number.NaN })).toEqual(words);
    expect(chunkCaptions(words, { maxWords: Number.POSITIVE_INFINITY })).toEqual(words);
  });
});

describe("chunkCaptionGroups", () => {
  const words = [word("one", 0, 400), word("two", 500, 300), word("three", 1000, 500), word("four", 2000, 250)];

  test("groups N words per chunk and leaves the remainder as a short tail group", () => {
    expect(chunkCaptionGroups(words, { maxWords: 3 })).toEqual([[words[0], words[1], words[2]], [words[3]]]);
  });

  test("keeps every word, in order, across the groups", () => {
    expect(chunkCaptionGroups(words, { maxWords: 2 }).flat()).toEqual(words);
  });

  test("floors degenerate sizes at one word per group", () => {
    const perWord = words.map((entry) => [entry]);
    expect(chunkCaptionGroups(words, { maxWords: 0 })).toEqual(perWord);
    expect(chunkCaptionGroups(words, { maxWords: 2.7 })).toEqual(chunkCaptionGroups(words, { maxWords: 2 }));
    expect(chunkCaptionGroups(words, { maxWords: Number.NaN })).toEqual(perWord);
    expect(chunkCaptionGroups([], { maxWords: 3 })).toEqual([]);
  });

  test("a pause at least pauseBreak long starts a new page", () => {
    const said = spoken(["so", "here", "is", "the", "thing"], 300, [0, 600, 0, 0]);
    expect(texts(chunkCaptionGroups(said, { maxWords: 4, pauseBreak: rational(1, 2) }))).toEqual(["so here", "is the thing"]);
    // A shorter silence is just the space between words.
    expect(texts(chunkCaptionGroups(said, { maxWords: 4, pauseBreak: rational(7, 10) }))).toEqual(["so here is the", "thing"]);
  });

  test("a word that ends a sentence closes its page", () => {
    const said = spoken(["It", "works.", "Now", "what?", "We", "ship!"]);
    expect(texts(chunkCaptionGroups(said, { maxWords: 3, sentenceBreaks: true }))).toEqual(["It works.", "Now what?", "We ship!"]);
    expect(texts(chunkCaptionGroups(said, { maxWords: 3 }))).toEqual(["It works. Now", "what? We ship!"]);
  });

  test("maxChars caps a page by its characters, and a single long word still gets its own page", () => {
    const said = spoken(["internationalization", "is", "hard", "to", "say"]);
    expect(texts(chunkCaptionGroups(said, { maxWords: 5, maxChars: 10 }))).toEqual(["internationalization", "is hard to", "say"]);
  });
});

describe("endsSentence", () => {
  test("reads sentence punctuation through closing quotes and brackets", () => {
    for (const ending of ["done.", "why?", "go!", "and…", "wait...", 'said "no."', "(really?)", "“yes.”"]) {
      expect(endsSentence(ending), ending).toBe(true);
    }
  });

  test("abbreviations, initialisms and mid-sentence punctuation do not end a sentence", () => {
    for (const middle of ["Dr.", "Mr.", "vs.", "e.g.", "U.S.", "J.", "well,", "3.5", "so:", "word"]) {
      expect(endsSentence(middle), middle).toBe(false);
    }
  });
});

describe("breaks by phrase", () => {
  const pages = (said: Caption[], maxWords: number, maxChars: number) =>
    texts(chunkCaptionGroups(said, captionPaging({ wordsPerChunk: maxWords, maxChars, breaks: "phrases" })));

  test("a page isn't left with a word or two that the page before it had no room for", () => {
    const said = spoken("That is all, now go and bake one.".split(" "));
    expect(texts(chunkCaptionGroups(said, captionPaging({ wordsPerChunk: 6, maxChars: 26 })))).toEqual(["That is all, now go and", "bake one."]);
    expect(pages(said, 6, 26)).toEqual(["That is all,", "now go and bake one."]);
    expect(pages(spoken("Keep the oven door closed today".split(" ")), 5, 40)).toEqual(["Keep the oven", "door closed today"]);
  });

  test("a short word stays with the one it belongs to", () => {
    expect(pages(spoken("Weigh your flour with a kitchen scale".split(" ")), 5, 26)).toEqual(["Weigh your flour", "with a kitchen scale"]);
    expect(pages(spoken("Deja la masa en la nevera toda la noche".split(" ")), 4, 24)).toEqual(["Deja la masa", "en la nevera", "toda la noche"]);
  });

  test("the speech still decides first, and what fits on one page stays on it", () => {
    expect(pages(spoken("Tip one. Use cold butter".split(" ")), 6, 26)).toEqual(["Tip one.", "Use cold butter"]);
    expect(pages(spoken(["so", "here", "it", "is"], 300, [0, 800]), 6, 26)).toEqual(["so here", "it is"]);
    expect(pages(spoken("bake one.".split(" ")), 6, 26)).toEqual(["bake one."]);
  });

  test("never takes more pages than filling each one would", () => {
    fc.assert(
      fc.property(fc.array(wordArbitrary, { maxLength: 40 }), pagingArbitrary, (entries, paging) => {
        const said = toCaptions(entries);
        expect(chunkCaptionGroups(said, { ...paging, phrases: true }).length).toBe(chunkCaptionGroups(said, { ...paging, phrases: false }).length);
      })
    );
  });
});

describe("captionPaging", () => {
  test("fills in the defaults and keeps wordsPerChunk as the word cap", () => {
    expect(captionPaging({ wordsPerChunk: 3 })).toEqual({ maxWords: 3, maxChars: DEFAULT_CAPTION_MAX_CHARS, pauseBreak: DEFAULT_CAPTION_PAUSE_BREAK, sentenceBreaks: true });
  });

  test("honors maxChars and pauseBreak, and pauseBreak={false} never breaks on a pause", () => {
    expect(captionPaging({ wordsPerChunk: 2, maxChars: 20, pauseBreak: rational(1) })).toEqual({ maxWords: 2, maxChars: 20, pauseBreak: rational(1), sentenceBreaks: true });
    expect(captionPaging({ wordsPerChunk: 2, pauseBreak: false })).not.toHaveProperty("pauseBreak");
  });

  test("one word per chunk (the default declaration) pages exactly as before", () => {
    const said = spoken(["Hello.", "Is", "it", "me", "you're", "looking", "for?"], 250, [900, 0, 50, 0, 0, 0]);
    expect(chunkCaptionGroups(said, captionPaging({ wordsPerChunk: 1 }))).toEqual(said.map((entry) => [entry]));
  });
});

const wordArbitrary = fc.record({
  text: fc.stringMatching(/^[A-Za-z']{1,14}[.,?!]?$/),
  durationMs: fc.integer({ min: 1, max: 900 }),
  gapMs: fc.integer({ min: 0, max: 1500 })
});

const pagingArbitrary: fc.Arbitrary<CaptionPaging> = fc.record(
  {
    maxWords: fc.integer({ min: 1, max: 8 }),
    maxChars: fc.integer({ min: 1, max: 60 }),
    pauseBreak: fc.integer({ min: 1, max: 1200 }).map((ms) => rational(ms, 1000)),
    sentenceBreaks: fc.boolean(),
    phrases: fc.boolean()
  },
  { requiredKeys: ["maxWords"] }
);

function toCaptions(entries: Array<{ text: string; durationMs: number; gapMs: number }>): Caption[] {
  let cursor = 0;
  return entries.map(({ text, durationMs, gapMs }) => {
    const caption = word(text, cursor, durationMs);
    cursor += durationMs + gapMs;
    return caption;
  });
}

describe("caption paging properties", () => {
  test("every word is kept once, in order, and no page is empty", () => {
    fc.assert(
      fc.property(fc.array(wordArbitrary, { maxLength: 40 }), pagingArbitrary, (entries, paging) => {
        const captions = toCaptions(entries);
        const groups = chunkCaptionGroups(captions, paging);
        expect(groups.flat()).toEqual(captions);
        expect(groups.every((group) => group.length > 0)).toBe(true);
      })
    );
  });

  test("pages respect the word cap, and the character cap unless a page is one long word", () => {
    fc.assert(
      fc.property(fc.array(wordArbitrary, { maxLength: 40 }), pagingArbitrary, (entries, paging) => {
        for (const group of chunkCaptionGroups(toCaptions(entries), paging)) {
          expect(group.length).toBeLessThanOrEqual(paging.maxWords);
          if (paging.maxChars !== undefined && group.length > 1) {
            expect(group.map((entry) => entry.text).join(" ").length).toBeLessThanOrEqual(paging.maxChars);
          }
        }
      })
    );
  });

  test("no page holds a pause at least pauseBreak long, and no page runs past a sentence end", () => {
    fc.assert(
      fc.property(fc.array(wordArbitrary, { maxLength: 40 }), pagingArbitrary, (entries, paging) => {
        for (const group of chunkCaptionGroups(toCaptions(entries), paging)) {
          for (let index = 1; index < group.length; index++) {
            const previous = group[index - 1]!;
            const silence = sub(group[index]!.start, add(previous.start, previous.duration));
            if (paging.pauseBreak) expect(cmp(silence, paging.pauseBreak)).toBeLessThan(0);
            if (paging.sentenceBreaks) expect(endsSentence(previous.text)).toBe(false);
          }
        }
      })
    );
  });

  test("a page only closes early for a reason: the next word would break a cap, follow a pause, or start a sentence", () => {
    fc.assert(
      fc.property(fc.array(wordArbitrary, { maxLength: 40 }), pagingArbitrary, (entries, paging) => {
        const groups = chunkCaptionGroups(toCaptions(entries), { ...paging, phrases: false });
        for (let index = 1; index < groups.length; index++) {
          const page = groups[index - 1]!;
          const next = groups[index]![0];
          const last = page.at(-1)!;
          const silence = sub(next.start, add(last.start, last.duration));
          const reasons = [
            page.length >= paging.maxWords,
            paging.maxChars !== undefined && page.map((entry) => entry.text).join(" ").length + 1 + next.text.length > paging.maxChars,
            paging.pauseBreak !== undefined && cmp(silence, paging.pauseBreak) >= 0,
            paging.sentenceBreaks === true && endsSentence(last.text)
          ];
          expect(reasons.some(Boolean)).toBe(true);
        }
      })
    );
  });
});
