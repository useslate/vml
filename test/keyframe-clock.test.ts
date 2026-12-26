import { it, expect } from 'vitest';
import { localTimesAtSource, sourceAt } from '../src/time-map.js';
import { rational } from '../src/rational.js';
it('inverts nested trimmed speed/reverse maps exactly and omits unused source points', () => {
  const map = {
    segments: [{ start: rational(0), end: rational(2), sourceStart: rational(1), sourceEnd: rational(5) }],
    parent: { segments: [{ start: rational(0), end: rational(10), sourceStart: rational(20), sourceEnd: rational(0) }] },
  };
  const local = rational(3, 2);
  const source = sourceAt(map, local);
  expect(source).toEqual(rational(12));
  expect(localTimesAtSource(map, source)).toEqual([local]);
  expect(localTimesAtSource(map, rational(0))).toEqual([]);
  expect(localTimesAtSource(map, rational(18))).toEqual([rational(0)]);
});
it('deduplicates a shared boundary but preserves distinct repeated occurrences', () => {
  const segments = [
    { start: rational(0), end: rational(1), sourceStart: rational(2), sourceEnd: rational(3) },
    { start: rational(1), end: rational(2), sourceStart: rational(3), sourceEnd: rational(4) },
  ];
  expect(localTimesAtSource({ segments }, rational(3))).toEqual([rational(1)]);
  expect(
    localTimesAtSource({ segments: [segments[0]!, { ...segments[1]!, sourceStart: rational(2), sourceEnd: rational(3) }] }, rational(5, 2)),
  ).toEqual([rational(1, 2), rational(3, 2)]);
});
