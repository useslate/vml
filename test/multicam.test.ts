import { describe, expect, test } from "vitest";
import { resolveMulticamClock, type MulticamClockInput } from "../src/multicam.js";
import { rational, toNumber } from "../src/rational.js";
const input = (changes: Partial<MulticamClockInput>): MulticamClockInput => ({ id: "interview", sync: "manual", angles: [{ id: "a", assetId: "cam-a" }, { id: "b", assetId: "cam-b" }], ...changes });

describe("multicam shared source clock", () => {
  test("manual offsets retain signed source alignment and designated audio angle", () => {
    const resolved = resolveMulticamClock(input({ audioAngle: "b", angles: [{ id: "a", assetId: "cam-a", offset: rational(-1, 2) }, { id: "b", assetId: "cam-b", offset: rational(1, 4) }] }));
    expect(resolved).toEqual({ angles: [{ id: "a", assetId: "cam-a", offset: rational(-1, 2) }, { id: "b", assetId: "cam-b", offset: rational(1, 4) }], audioAngle: "b" });
    expect(resolveMulticamClock(input({ audioAngle: "off" })).audioAngle).toBeUndefined();
  });
  test.each([24, 25])("%i fps timecode offsets count exact recording frames", (fps) => {
    const resolved = resolveMulticamClock(input({ sync: "timecode", angles: [{ id: "a", assetId: "a", timecode: "01:00:00:00", timecodeFrameRate: rational(fps) }, { id: "b", assetId: "b", timecode: "01:00:00:12", timecodeFrameRate: rational(fps) }] }));
    expect(resolved.angles[1]?.offset).toEqual(rational(12, fps));
  });
  test.each([[30000, 2], [60000, 4]])("NTSC %i/1001 drop-frame removes the legal minute labels", (numerator, drop) => {
    const fps = rational(numerator, 1001), nominal = numerator / 1000;
    const resolved = resolveMulticamClock(input({ sync: "timecode", angles: [{ id: "a", assetId: "a", timecode: `00:00:59;${nominal - 1}`, timecodeFrameRate: fps }, { id: "b", assetId: "b", timecode: `00:01:00;0${drop}`, timecodeFrameRate: fps }] }));
    expect(resolved.angles[1]?.offset).toEqual(rational(1001, numerator));
  });
  test("mixed timecode frame rates align elapsed time rather than frame labels", () => {
    const resolved = resolveMulticamClock(input({ sync: "timecode", angles: [{ id: "a", assetId: "a", timecode: "00:01:00:00", timecodeFrameRate: rational(24) }, { id: "b", assetId: "b", timecode: "00:01:00:10", timecodeFrameRate: rational(25) }] }));
    expect(toNumber(resolved.angles[1]!.offset)).toBeCloseTo(0.4);
  });
  test("audio-only recorders may use an explicit offset without inferred FPS", () => {
    const resolved = resolveMulticamClock(input({ sync: "timecode", angles: [{ id: "a", assetId: "camera", timecode: "01:00:00:00", timecodeFrameRate: rational(24) }, { id: "recorder", assetId: "sound", offset: rational(-1, 10) }], audioAngle: "recorder" }));
    expect(resolved.angles[1]?.offset).toEqual(rational(-1, 10));
  });
  test("missing rate, duplicate angles, unavailable audio, and midnight wraps fail explicitly", () => {
    expect(() => resolveMulticamClock(input({ sync: "timecode", angles: [{ id: "a", assetId: "a", timecode: "01:00:00:00" }] }))).toThrow(/frame rate/);
    expect(() => resolveMulticamClock(input({ angles: [{ id: "a", assetId: "a" }, { id: "a", assetId: "b" }] }))).toThrow(/distinct/);
    expect(() => resolveMulticamClock(input({ audioAngle: "absent" }))).toThrow(/unknown audio/);
    expect(() => resolveMulticamClock(input({ sync: "timecode", angles: [{ id: "a", assetId: "a", timecode: "23:59:59:00", timecodeFrameRate: rational(25) }, { id: "b", assetId: "b", timecode: "00:00:01:00", timecodeFrameRate: rational(25) }] }))).toThrow(/24-hour wrap/);
  });
  test.each([["00:01:00;00", 30000, 1001], ["00:01:00;03", 60000, 1001], ["00:00:00;00", 25, 1], ["25:00:00:00", 24, 1]])("rejects impossible timecode %s at %i/%i", (timecode, num, den) => {
    expect(() => resolveMulticamClock(input({ sync: "timecode", angles: [{ id: "a", assetId: "a", timecode, timecodeFrameRate: rational(num, den) }] }))).toThrow();
  });
});
