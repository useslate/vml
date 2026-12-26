import { describe, expect, test } from "vitest";
import { rational } from "../src/rational.js";
import { composeTimeMaps, timeMapBounds, constantTimeMap, sliceTimeMap, sourceAt, timeMapDuration } from "../src/time-map.js";

describe("source and timeline clocks", () => {
  test("a half-speed source keeps exact source positions through a timeline split", () => {
    const map = constantTimeMap({ start: rational(10), end: rational(14) }, rational(1, 2));
    expect(timeMapDuration(map)).toEqual(rational(8));
    expect(sourceAt(map, rational(2))).toEqual(rational(11));
    const left = sliceTimeMap(map, rational(0), rational(2));
    const right = sliceTimeMap(map, rational(2), rational(8));
    expect(timeMapDuration(left)).toEqual(rational(2));
    expect(timeMapDuration(right)).toEqual(rational(6));
    expect(sourceAt(right, rational(1))).toEqual(sourceAt(map, rational(3)));
  });

});


test("three composed sequence clocks retain interior reverse extrema in source bounds", () => {
  const identity = constantTimeMap({ start: rational(0), end: rational(4) });
  const reversal = { segments: [
    { start: rational(0), end: rational(2), sourceStart: rational(0), sourceEnd: rational(4) },
    { start: rational(2), end: rational(4), sourceStart: rational(4), sourceEnd: rational(0) }
  ] };
  const nested = composeTimeMaps(composeTimeMaps(identity, identity), reversal);
  expect(sourceAt(nested, rational(0))).toEqual(rational(0));
  expect(sourceAt(nested, rational(4))).toEqual(rational(0));
  expect(timeMapBounds(nested)).toEqual({ start: rational(0), end: rational(4) });
});
