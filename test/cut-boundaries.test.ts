import { describe, expect, test } from "vitest";
import { refineCutBoundaries, parseSilences } from "../src/index.js";

describe("refineCutBoundaries (seconds wrapper)", () => {
  test("snaps each boundary to the speech edge of the neighboring silence", () => {
    // Cut [2,4]; start gap [1,2] holds silence [1.8,2.0]: start → 2.0 − 0.05 roll = 1.95;
    // end gap [4,5] holds silence [4.0,4.2]: end → 4.0 + 0.05 roll = 4.05.
    const refined = refineCutBoundaries({
      start: 2,
      end: 4,
      prevWordEnd: 1,
      nextWordStart: 5,
      silences: [
        { start: 1.8, end: 2.0 },
        { start: 4.0, end: 4.2 }
      ]
    });
    expect(refined).toEqual({ start: 1.95, end: 4.05 });
  });

  test("no silences leaves boundaries untouched", () => {
    const refined = refineCutBoundaries({ start: 2, end: 4, silences: [] });
    expect(refined).toEqual({ start: 2, end: 4 });
  });

  test("a gap with no intersecting silence leaves that boundary at the word", () => {
    const refined = refineCutBoundaries({
      start: 2,
      end: 4,
      prevWordEnd: 1,
      nextWordStart: 5,
      silences: [{ start: 4.0, end: 4.05 }]
    });
    expect(refined.start).toBe(2);
    expect(refined.end).toBeCloseTo(4.025, 6);
  });

  test("never emits an invalid range for degenerate sub-millisecond input", () => {
    const refined = refineCutBoundaries({
      start: 1e-7,
      end: 2e-7,
      silences: [
        { start: 0, end: 1e-7 },
        { start: 2e-7, end: 3e-7 },
      ],
    });
    expect(refined.end).toBeGreaterThan(refined.start);
    expect(refined).toEqual({ start: 1e-7, end: 2e-7 });
  });

  test("tightens the end when the reported offset sits inside the trailing silence", () => {
    // ElevenLabs stretches the last word's reported end across the pause; the true speech
    // offset is the silence START, so the cut end pulls BACK to 40.10 + 0.05 roll.
    const refined = refineCutBoundaries({
      start: 38,
      end: 40.66,
      prevWordEnd: 37.5,
      nextWordStart: 47.56,
      silences: [{ start: 40.1, end: 42.5 }]
    });
    expect(refined.end).toBeCloseTo(40.15, 6);
  });

  test("tightens the start when the reported onset sits inside the leading silence", () => {
    // The true speech onset is the silence END, so the cut start moves FORWARD to 20.80 − 0.05 roll.
    const refined = refineCutBoundaries({
      start: 20,
      end: 25,
      prevWordEnd: 19.4,
      nextWordStart: 26,
      silences: [{ start: 19.5, end: 20.8 }]
    });
    expect(refined.start).toBeCloseTo(20.75, 6);
  });

  test("ignores a silence that swallows the whole cut, on either boundary", () => {
    const refined = refineCutBoundaries({
      start: 10,
      end: 11,
      prevWordEnd: 8,
      nextWordStart: 13,
      silences: [{ start: 9, end: 12 }]
    });
    expect(refined).toEqual({ start: 10, end: 11 });
  });

  test("two cuts sharing one narrow silence meet at its midpoint and never cross", () => {
    // 60ms silence: the roll caps at half its width (30ms), so both edges land on 2.23.
    const silences = [{ start: 2.2, end: 2.26 }];
    const first = refineCutBoundaries({ start: 1, end: 2.25, prevWordEnd: 0.5, nextWordStart: 2.3, silences });
    const second = refineCutBoundaries({ start: 2.3, end: 3, prevWordEnd: 2.25, nextWordStart: 3.5, silences });
    expect(first.end).toBeCloseTo(2.23, 6);
    expect(second.start).toBeCloseTo(2.23, 6);
    expect(first.end).toBeLessThanOrEqual(second.start);
  });

  test("snaps to the silence edge nearest the word, never crossing a neighbor word", () => {
    // Long silence fills the whole start gap; onset edge is its end (2.0) − 0.05 roll = 1.95.
    const refined = refineCutBoundaries({
      start: 2,
      end: 4,
      prevWordEnd: 0,
      nextWordStart: 6,
      silences: [{ start: 0, end: 2 }]
    });
    expect(refined.start).toBeCloseTo(1.95, 6);
    expect(refined.start).toBeGreaterThan(0);
  });
});

describe("parseSilences", () => {
  test("parses paired silence_start/silence_end into intervals", () => {
    const stderr = "[silencedetect] silence_start: 1.5\n[silencedetect] silence_end: 2.0 | silence_duration: 0.5\n";
    expect(parseSilences(stderr)).toEqual([{ start: 1.5, end: 2.0 }]);
  });

  test("closes a trailing open silence at the media duration when known", () => {
    const stderr = "silence_start: 9.5\n";
    expect(parseSilences(stderr, 9.98)).toEqual([{ start: 9.5, end: 9.98 }]);
    expect(parseSilences(stderr)).toEqual([]);
  });

  test("starts a silence the file opens with at the start of the file", () => {
    // What ffmpeg prints for a recording that begins with digital silence.
    const stderr = "[silencedetect] silence_start: -4.16667\n[silencedetect] silence_end: 3.74856 | silence_duration: 3.7486\n";
    expect(parseSilences(stderr)).toEqual([{ start: 0, end: 3.74856 }]);
  });

  test("ignores lines without silence markers", () => {
    expect(parseSilences("size=N/A time=00:00:09.98\n")).toEqual([]);
  });
});
