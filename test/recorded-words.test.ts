import { expect, test } from "vitest";
import { add, cmp, mul, rational, sub, toNumber } from "../src/rational.js";
import { saidWords } from "../src/recorded-words.js";
import { constantTimeMap, operationTimeMap, sourceAt } from "../src/time-map.js";
import { resolveGraph } from "../src/model.js";
import { loadProject } from "../src/index.js";
import type { Caption, HostFacts, PlanOperation, Rational, SourceRange, TranscriptWord } from "../src/types.js";
import { memoryHost } from "./helpers.js";

const RANGE: SourceRange = {
  file: "/project/main.vml",
  start: { offset: 0, line: 1, column: 1 },
  end: { offset: 0, line: 1, column: 1 }
};

async function takeAssets() {
  const graph = await loadProject(
    "/project/main.vml",
    memoryHost({
      "/project/main.vml": `<Asset id="take" file="take.mov" transcript="./take.vmlt"/><Sequence id="main"><Storyline/></Sequence>`,
      "/project/take.vmlt": "a"
    })
  );
  return resolveGraph(graph).assets;
}

function makeCaption(text: string, start: Rational, duration: Rational, corrected?: true): Caption {
  return { text, start, duration, sourceMap: RANGE, ...(corrected ? { corrected } : {}) };
}

function clipOperation(
  id: string,
  start: Rational,
  duration: Rational,
  captions: Caption[],
  options: { sourceStart?: Rational; sourceEnd?: Rational; reverse?: boolean } = {}
): PlanOperation {
  const sourceStart = options.sourceStart ?? start;
  const sourceEnd = options.sourceEnd ?? add(sourceStart, duration);
  return {
    id,
    kind: "clip",
    sequenceId: "main",
    track: "storyline",
    lane: 0,
    start,
    duration,
    timeMap: constantTimeMap({ start: sourceStart, end: sourceEnd }, rational(1), options.reverse ?? false),
    source: { assetId: "take", file: "take.mov", range: { start: sourceStart, end: sourceEnd } },
    captions,
    props: {},
    sourceMap: RANGE
  };
}

function naiveWordIndex(recorded: readonly TranscriptWord[], operation: PlanOperation, caption: Caption): number | undefined {
  if (caption.corrected) return undefined;
  const map = operationTimeMap(operation);
  const at = add(caption.start, mul(caption.duration, rational(1, 2)));
  const middle = map ? sourceAt(map, sub(at, operation.start)) : at;
  const index = recorded.findIndex((candidate) => cmp(candidate.start, middle) <= 0 && cmp(middle, candidate.end) < 0);
  return index >= 0 ? index : undefined;
}

test("matches exact first index for unsorted, overlapping, identical, zero-length, and inverted recorded words", async () => {
  const assets = await takeAssets();
  const recorded: TranscriptWord[] = [
    { text: "zero", start: rational(1), end: rational(1) }, // index 0: zero-duration, never matches
    { text: "inverted", start: rational(3), end: rational(2) }, // index 1: inverted, never matches
    { text: "late-inner", start: rational(2), end: rational(4) }, // index 2: smaller index inside index 3
    { text: "wide-outer", start: rational(0), end: rational(6) }, // index 3: covers [0, 6)
    { text: "dup-outer", start: rational(0), end: rational(6) }, // index 4: identical span after index 3
    { text: "earlier-touching", start: rational(6), end: rational(8) }, // index 5: starts at 6
    { text: "unsorted-early", start: rational(-2), end: rational(0) } // index 6: unsorted, before 0
  ];
  const facts: HostFacts = { transcripts: { take: { words: recorded } } };
  const captions = [
    makeCaption("before", rational(-3), rational(1, 2)), // middle -2.75 -> none
    makeCaption("neg-start", rational(-2), rational(0)), // middle -2 -> index 6 (exact start)
    makeCaption("neg-mid", rational(-1), rational(1, 2)), // middle -0.75 -> index 6
    makeCaption("at-zero", rational(0), rational(0)), // middle 0 -> index 3 (index 6 excludes end 0)
    makeCaption("at-one", rational(1), rational(0)), // middle 1 -> index 3 (index 0 is zero-length)
    makeCaption("at-two", rational(2), rational(0)), // middle 2 -> index 2 (smaller index beats index 3)
    makeCaption("at-three", rational(3), rational(0)), // middle 3 -> index 2 (index 1 is inverted)
    makeCaption("at-four", rational(4), rational(0)), // middle 4 -> index 3 (index 2 ended at 4)
    makeCaption("at-six", rational(6), rational(0)), // middle 6 -> index 5 (index 3 & 4 ended at 6)
    makeCaption("at-eight", rational(8), rational(0)) // middle 8 -> none (index 5 ended at 8)
  ];
  const op = clipOperation("c1", rational(-4), rational(14), captions, { sourceStart: rational(-4), sourceEnd: rational(10) });

  const result = saidWords({ operations: [op] }, assets, facts);
  const expected = captions.map((caption) => naiveWordIndex(recorded, op, caption));
  expect(result.map((word) => word.word)).toEqual(expected);
  expect(result.map((word) => word.word)).toEqual([undefined, 6, 6, 3, 3, 2, 2, 3, 5, undefined]);
});

test("preserves exact rational boundaries even when rationals collapse to the same IEEE-754 float", async () => {
  const assets = await takeAssets();
  // Safe-integer rationals that strictly straddle 2/3 (below) and 5/6 (above) while collapsing
  // to the exact same IEEE-754 float64 value as the boundary itself.
  const twoThirds = rational(2, 3);
  const belowTwoThirds = rational(5999999999999999, 8999999999999999);
  const fiveSixths = rational(5, 6);
  const aboveFiveSixths = rational(7500000000000001, 9000000000000001);
  expect(toNumber(belowTwoThirds)).toBe(toNumber(twoThirds));
  expect(cmp(belowTwoThirds, twoThirds)).toBeLessThan(0);
  expect(toNumber(aboveFiveSixths)).toBe(toNumber(fiveSixths));
  expect(cmp(aboveFiveSixths, fiveSixths)).toBeGreaterThan(0);

  const sortedRecorded: TranscriptWord[] = [
    { text: "first", start: rational(0), end: twoThirds },
    { text: "second", start: twoThirds, end: fiveSixths },
    { text: "third", start: fiveSixths, end: rational(1) }
  ];
  const unsortedRecorded: TranscriptWord[] = [
    { text: "third", start: fiveSixths, end: rational(1) },
    { text: "second", start: twoThirds, end: fiveSixths },
    { text: "first", start: rational(0), end: twoThirds }
  ];
  const captions = [
    makeCaption("below-2/3", belowTwoThirds, rational(0)),
    makeCaption("at-2/3", twoThirds, rational(0)),
    makeCaption("at-5/6", fiveSixths, rational(0)),
    makeCaption("above-5/6", aboveFiveSixths, rational(0))
  ];
  const op = clipOperation("c1", rational(0), rational(1), captions);

  const sortedResult = saidWords({ operations: [op] }, assets, { transcripts: { take: { words: sortedRecorded } } });
  expect(sortedResult.map((word) => word.word)).toEqual([0, 1, 2, 2]);

  const unsortedResult = saidWords({ operations: [op] }, assets, { transcripts: { take: { words: unsortedRecorded } } });
  expect(unsortedResult.map((word) => word.word)).toEqual([2, 1, 0, 0]);
});

test("matches naive findIndex across deterministic unsorted and overlapping rational transcripts", async () => {
  const assets = await takeAssets();
  let seed = 0x51a7e123;
  const nextInt = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };
  const dens = [1, 2, 3, 5, 6, 7, 10, 12];

  for (let trial = 0; trial < 40; trial += 1) {
    const recorded: TranscriptWord[] = [];
    for (let i = 0; i < 20; i += 1) {
      const denA = dens[nextInt(dens.length)]!;
      const denB = dens[nextInt(dens.length)]!;
      const start = rational(nextInt(24) - 2, denA);
      const end = rational(nextInt(24) - 2, denB);
      recorded.push({ text: `w${i}`, start, end });
    }
    const captions: Caption[] = [];
    for (let j = 0; j < 35; j += 1) {
      const den = dens[nextInt(dens.length)]!;
      const start = rational(nextInt(30) - 3, den);
      const duration = rational(nextInt(4), dens[nextInt(dens.length)]!);
      captions.push(makeCaption(`c${j}`, start, duration, j % 9 === 0 ? true : undefined));
    }
    const op = clipOperation("c1", rational(-5), rational(40), captions, { sourceStart: rational(-5), sourceEnd: rational(35) });
    const actual = saidWords({ operations: [op] }, assets, { transcripts: { take: { words: recorded } } });
    const sortedCaptions = [...captions].sort((left, right) => cmp(left.start, right.start));
    const expected = sortedCaptions.map((caption) => naiveWordIndex(recorded, op, caption));
    expect(actual.map((word) => word.word)).toEqual(expected);
  }
});

test("joins split words across three clips and in reversed playback, while keeping replays and corrected words separate", async () => {
  const assets = await takeAssets();
  const recorded: TranscriptWord[] = [
    { text: "one", start: rational(0), end: rational(1) },
    { text: "two", start: rational(1), end: rational(2) },
    { text: "three", start: rational(2), end: rational(3) }
  ];
  const facts: HostFacts = { transcripts: { take: { words: recorded } } };

  // 3-way split of "two" across three contiguous operations -> joined into one SaidWord
  const threeWay = saidWords(
    {
      operations: [
        clipOperation("a", rational(0), rational(1, 3), [makeCaption("two", rational(0), rational(1, 3))], { sourceStart: rational(1), sourceEnd: rational(4, 3) }),
        clipOperation("b", rational(1, 3), rational(1, 3), [makeCaption("two", rational(1, 3), rational(1, 3))], { sourceStart: rational(4, 3), sourceEnd: rational(5, 3) }),
        clipOperation("c", rational(2, 3), rational(1, 3), [makeCaption("two", rational(2, 3), rational(1, 3))], { sourceStart: rational(5, 3), sourceEnd: rational(2) })
      ]
    },
    assets,
    facts
  );
  expect(threeWay).toHaveLength(1);
  expect(threeWay[0]?.word).toBe(1);
  expect(threeWay[0]?.caption.start).toEqual(rational(0));
  expect(threeWay[0]?.caption.duration).toEqual(rational(1));
  expect([threeWay[0]?.from, threeWay[0]?.to]).toEqual([1, 2]);

  // Reversed playback split through "two" (recording runs 2 -> 1.5 then 1.5 -> 1) -> joined
  const reversed = saidWords(
    {
      operations: [
        clipOperation("r1", rational(0), rational(1, 2), [makeCaption("two", rational(0), rational(1, 2))], { sourceStart: rational(3, 2), sourceEnd: rational(2), reverse: true }),
        clipOperation("r2", rational(1, 2), rational(1, 2), [makeCaption("two", rational(1, 2), rational(1, 2))], { sourceStart: rational(1), sourceEnd: rational(3, 2), reverse: true })
      ]
    },
    assets,
    facts
  );
  expect(reversed).toHaveLength(1);
  expect(reversed[0]?.word).toBe(1);
  expect(reversed[0]?.caption.duration).toEqual(rational(1));
  expect([reversed[0]?.from, reversed[0]?.to]).toEqual([1, 2]);

  // Corrected words never receive a recorded word index and never join across operations
  const corrected = saidWords(
    {
      operations: [
        clipOperation("k1", rational(0), rational(1, 2), [makeCaption("two", rational(0), rational(1, 2), true)], { sourceStart: rational(1), sourceEnd: rational(3, 2) }),
        clipOperation("k2", rational(1, 2), rational(1, 2), [makeCaption("two", rational(1, 2), rational(1, 2), true)], { sourceStart: rational(3, 2), sourceEnd: rational(2) })
      ]
    },
    assets,
    facts
  );
  expect(corrected).toHaveLength(2);
  expect(corrected.every((word) => word.word === undefined)).toBe(true);
});

test("reuses transcript lookup across many clips sharing the same recording", async () => {
  const assets = await takeAssets();
  const words: TranscriptWord[] = Array.from({ length: 50 }, (_, index) => ({
    text: `w${index}`,
    start: rational(index),
    end: rational(index * 2 + 1, 2)
  }));
  let transcriptReads = 0;
  const facts: HostFacts = {
    get transcripts() {
      transcriptReads += 1;
      return { take: { words } };
    }
  };
  const operations = Array.from({ length: 10 }, (_, clipIndex) => {
    const start = rational(clipIndex * 5);
    const captions = Array.from({ length: 5 }, (_, wordOffset) => {
      const idx = clipIndex * 5 + wordOffset;
      return makeCaption(`w${idx}`, rational(idx), rational(1, 2));
    });
    return clipOperation(`c${clipIndex}`, start, rational(5), captions);
  });

  const result = saidWords({ operations }, assets, facts);
  expect(result).toHaveLength(50);
  expect(result.map((word) => word.word)).toEqual(Array.from({ length: 50 }, (_, index) => index));
  expect(transcriptReads).toBe(1);
});
