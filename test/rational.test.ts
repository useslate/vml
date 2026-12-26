import { expect, test } from "vitest";
import { add, cmp, frameRateOf, frameTime, fromDecimal, mul, parseDuration, rational, seconds, sub } from "../src/rational.js";

test("decimal exponents and fractional frames retain their timing", () => {
  expect(fromDecimal(1e-7)).toEqual(rational(1, 10_000_000));
  expect(fromDecimal(2.5e-7)).toEqual(rational(1, 4_000_000));
  expect(parseDuration("0.5f", { frameRate: rational(24000, 1001), width: 1, height: 1 })).toEqual(rational(1001, 48000));
  const boundary = rational(1001, 24000);
  expect(seconds(boundary)).toBe("1001/24000s");
  expect(parseDuration(seconds(boundary))).toEqual(boundary);
  expect(seconds(rational(1, 8))).toBe("0.125s");
  expect(parseDuration("1.5/2s")).toEqual(rational(3, 4));
});

test("wide intermediate products reduce before returning serialized rational values", () => {
  const a = rational(9_007_199_254_740_991, 9_007_199_254_740_990);
  const inverse = rational(a.den, a.num);
  expect(mul(a, inverse)).toEqual(rational(1));
  expect(sub(a, a)).toEqual(rational(0));
  expect(add(a, a)).toEqual(rational(a.num, a.den / 2));
  expect(cmp(a, rational(1))).toBe(1);
});

test("a numeric frame rate reads back as the exact clock it stands for", () => {
  const rates: Array<[number, number]> = [[24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [50, 1], [60000, 1001], [60, 1]];
  for (const [num, den] of rates) expect(frameRateOf(num / den)).toEqual(rational(num, den));
  // The decimal expansion of 24000/1001 has 17 significant digits: read as a decimal, the next product overflows.
  expect(() => mul(fromDecimal(24000 / 1001), rational(1001, 24000))).toThrow(/representable integer range/);
  expect(() => frameRateOf(0)).toThrow(/Invalid frame rate/);
});

test("frame positions become time on the profile's clock", () => {
  const profile = { frameRate: rational(24000, 1001), width: 1, height: 1 };
  expect(frameTime(7, profile)).toEqual(rational(7007, 24000));
  expect(frameTime(7.25, profile)).toEqual(rational(29029, 96000));
  expect(frameTime(5 / 3, profile)).toEqual(rational(1667 * 1001, 24_000_000));
  expect(frameTime(2_000_000, profile)).toEqual(rational(2_000_000 * 1001, 24000));
});
