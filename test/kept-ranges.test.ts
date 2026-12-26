import { describe, expect, test } from "vitest";
import { bridgePauses, finalizeKeptRanges, finalizeNarratedRanges } from "../src/index.js";

const words = [
  { start: 1.0, end: 1.6 },
  { start: 2.0, end: 2.5 },
  { start: 2.6, end: 3.0 },
  { start: 4.5, end: 5.0 },
  { start: 6.0, end: 6.4 }
];

describe("finalizeKeptRanges", () => {
  test("without silence facts the range plays as it was picked", () => {
    expect(finalizeKeptRanges({ start: 2, end: 3 }, words, [])).toEqual([{ start: 2, end: 3 }]);
  });

  test("snaps the outer boundaries to the speech edges of the neighboring silences", () => {
    // Start gap [1.6, 2.0] holds silence [1.7, 1.95]: start → 1.95 − 0.05 roll.
    // End gap [3.0, 4.5] holds silence [3.1, 4.4]: end → 3.1 + 0.05 roll.
    const ranges = finalizeKeptRanges({ start: 2, end: 3 }, words, [
      { start: 1.7, end: 1.95 },
      { start: 3.1, end: 4.4 }
    ]);
    expect(ranges).toHaveLength(1);
    expect(ranges[0]?.start).toBeCloseTo(1.9, 6);
    expect(ranges[0]?.end).toBeCloseTo(3.15, 6);
  });

  test("splits at a long silence inside the range and drops the dead air", () => {
    const ranges = finalizeKeptRanges({ start: 2, end: 5 }, words, [{ start: 3.1, end: 4.4 }]);
    expect(ranges).toHaveLength(2);
    expect(ranges[0]?.start).toBe(2);
    expect(ranges[0]?.end).toBeCloseTo(3.15, 6);
    expect(ranges[1]?.start).toBeCloseTo(4.35, 6);
    expect(ranges[1]?.end).toBe(5);
  });

  test("keeps a short internal pause as rhythm", () => {
    expect(finalizeKeptRanges({ start: 2, end: 3 }, words, [{ start: 2.5, end: 2.6 }])).toEqual([
      { start: 2, end: 3 }
    ]);
  });

  test("drops a short range that holds no transcribed word", () => {
    expect(finalizeKeptRanges({ start: 3.4, end: 3.9 }, words, [])).toEqual([]);
  });

  test("keeps a wordless range long enough to be an intentional hold", () => {
    expect(finalizeKeptRanges({ start: 3.2, end: 4.3 }, words, [])).toEqual([{ start: 3.2, end: 4.3 }]);
  });

  test("a source with no transcript is never judged wordless", () => {
    expect(finalizeKeptRanges({ start: 3.4, end: 3.9 }, [], [])).toEqual([{ start: 3.4, end: 3.9 }]);
  });
});

describe("narrated footage", () => {
  test("finalizeNarratedRanges joins kept ranges across a pause and snaps only the outer edges", () => {
    // [2,3] and [4.5,5] join across the silence [3.1,4.4]; the start snaps back to the speech edge of
    // the silence [1.7,1.95] before it, less the 0.05 roll: 1.9.
    const ranges = finalizeNarratedRanges([{ start: 2, end: 3 }, { start: 4.5, end: 5 }], words, [
      { start: 1.7, end: 1.95 },
      { start: 3.1, end: 4.4 }
    ]);
    expect(ranges).toHaveLength(1);
    expect(ranges[0]?.start).toBeCloseTo(1.9, 6);
    expect(ranges[0]?.end).toBe(5);
  });

  test("finalizeNarratedRanges keeps the cut where a left-out word lies between kept ranges", () => {
    expect(finalizeNarratedRanges([{ start: 1, end: 1.6 }, { start: 4.5, end: 5 }], words, [])).toEqual([
      { start: 1, end: 1.6 },
      { start: 4.5, end: 5 }
    ]);
  });

  test("bridgePauses joins kept ranges across gaps that hold no words", () => {
    expect(bridgePauses([{ start: 4.5, end: 5 }, { start: 2, end: 3 }], words)).toEqual([{ start: 2, end: 5 }]);
  });

  test("bridgePauses keeps the cut where a left-out word lies between two kept ranges", () => {
    expect(bridgePauses([{ start: 1, end: 1.6 }, { start: 4.5, end: 5 }], words)).toEqual([
      { start: 1, end: 1.6 },
      { start: 4.5, end: 5 }
    ]);
  });

  test("bridgePauses joins overlapping ranges too", () => {
    expect(bridgePauses([{ start: 2, end: 3 }, { start: 2.5, end: 5 }], words)).toEqual([{ start: 2, end: 5 }]);
  });
});
