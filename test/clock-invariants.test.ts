import { expect, it } from 'vitest';
import fc from 'fast-check';
import { animationEditContext } from '../src/animated-properties.js';
import { animationKeyTime, keyframeCompositionTime, keyframeFrame } from '../src/visual-style.js';
import { easeProgress, evaluateAnimations } from '../src/animation.js';
import { localTimesAtSource, sourceAt } from '../src/time-map.js';
import { add, mul, rational, toNumber } from '../src/rational.js';
import { compile, loadProject } from '../src/index.js';
import type { AnimationIntent, VideoProfile } from '../src/types.js';

const seed = 20261103;
const graph = await loadProject('/main.vml', { readFile: async () => '<Asset id="a" file="a.mov"/><Sequence id="main"><Storyline><Clip uid="shot" ref="a" range="4s..8s"/></Storyline></Sequence>', resolve: (_from, file) => file });
const base = compile(graph, { assets: { a: { duration: '30s', hasVideo: true } } }).sequences[0]!.operations[0]!;
const profiles = [rational(24), rational(25), rational(30000, 1001), rational(30), rational(60)];
const generated = fc.record({ start: fc.integer({ min: 0, max: 200 }), frame: fc.integer({ min: 0, max: 240 }), trim: fc.integer({ min: 40, max: 60 }), rate1: fc.integer({ min: 1, max: 4 }), rate2: fc.integer({ min: 1, max: 4 }), reverse: fc.boolean() });
it('composition → domain → composition is exact at every fps through trimmed variable-speed/reverse maps', () => {
  fc.assert(fc.property(generated, s => {
    for (const frameRate of profiles) {
      const profile: VideoProfile = { width: 1920, height: 1080, frameRate };
      const tick = rational(frameRate.den, frameRate.num), midpoint = mul(rational(120), tick), duration = mul(rational(240), tick);
      const a = rational(s.trim), b = add(a, mul(midpoint, rational(s.reverse ? -s.rate1 : s.rate1))), c = add(b, mul(midpoint, rational(s.reverse ? -s.rate2 : s.rate2)));
      const map = { segments: [{ start: rational(0), end: midpoint, sourceStart: a, sourceEnd: b }, { start: midpoint, end: duration, sourceStart: b, sourceEnd: c }] };
      const operation = { ...base, start: mul(rational(s.start), tick), duration, editTimeMap: map, logicalSourceDuration: rational(100) };
      for (const domain of ['local', 'sequence', 'source'] as const) {
        const animation: AnimationIntent = { property: 'opacity', domain, keys: [] };
        const context = animationEditContext(operation, s.start + s.frame, profile, animation, rational(100));
        expect(context.inRange).toBe(true);
        expect(context.at).toBeDefined();
        const key = { at: context.at!, value: 0.5 };
        expect(animationKeyTime(operation, animation, key, profile)).toEqual(context.at);
        expect(keyframeCompositionTime(operation, animation, key, profile)).toEqual(mul(rational(s.start + s.frame), tick));
        const local = mul(rational(s.frame), tick);
        expect(localTimesAtSource(map, sourceAt(map, local))).toEqual([local]);
      }
    }
  }), { seed, numRuns: 60 });
});
it('a key is found at the frame it is read in and at no other, wherever between frames it falls', () => {
  fc.assert(fc.property(fc.record({ start: fc.integer({ min: 0, max: 50 }), rate: fc.constantFrom(0.25, 0.5, 1, 1.5, 4), reverse: fc.boolean(), eighths: fc.integer({ min: 0, max: 160 }) }), s => {
    for (const frameRate of profiles) {
      const profile: VideoProfile = { width: 1920, height: 1080, frameRate };
      const tick = rational(frameRate.den, frameRate.num), duration = mul(rational(20), tick), span = mul(duration, rational(s.rate * 4, 4));
      const map = { segments: [{ start: rational(0), end: duration, sourceStart: rational(50), sourceEnd: add(rational(50), s.reverse ? mul(span, rational(-1)) : span) }] };
      const operation = { ...base, start: mul(rational(s.start), tick), duration, editTimeMap: map, logicalSourceDuration: rational(100) };
      const local = mul(rational(s.eighths, 8), tick);
      for (const [domain, at] of [['local', local], ['sequence', add(operation.start, local)], ['source', sourceAt(map, local)]] as const) {
        const animation: AnimationIntent = { property: 'opacity', domain, keys: [] }, key = { at, value: 1 };
        const read = keyframeFrame(operation, animation, key, profile);
        expect(read).toBe(s.start + Math.round(s.eighths / 8));
        const found = Array.from({ length: 21 }, (_, index) => s.start + index).filter((frame) => animationEditContext(operation, frame, profile, animation, rational(100)).matchesCurrentKey(key));
        expect(found).toEqual([read]);
      }
    }
  }), { seed, numRuns: 60 });
});
it('repeated source occurrences are ambiguous, never assigned to an arbitrary frame', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 99 }), fc.boolean(), (percent, reverse) => {
    const sourceStart = rational(reverse ? 2 : 1), sourceEnd = rational(reverse ? 1 : 2);
    const map = { segments: [{ start: rational(0), end: rational(1), sourceStart, sourceEnd }, { start: rational(1), end: rational(2), sourceStart, sourceEnd }] };
    const at = rational(100 + percent, 100);
    expect(localTimesAtSource(map, at)).toHaveLength(2);
    expect(keyframeCompositionTime({ ...base, duration: rational(2), editTimeMap: map }, { property: 'opacity', domain: 'source', keys: [] }, { at, value: 1 }, { width: 100, height: 100, frameRate: rational(30) })).toBeUndefined();
  }), { seed, numRuns: 50 });
});
it('evaluated two-key tracks share easing semantics, exact endpoints, and bounded values', () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 100 }), fc.integer({ min: -100, max: 100 }), fc.integer({ min: -100, max: 100 }), fc.constantFrom('linear', 'easeIn', 'easeOut', 'easeInOut', 'step', 'hold', 'cubic-bezier(0.2,0,0.8,1)'), (frame, left, right, easing) => {
    const profile = { width: 100, height: 100, frameRate: rational(25) };
    const animation: AnimationIntent = { property: 'opacity', domain: 'local', keys: [{ at: rational(0), value: left }, { at: rational(4), value: right, easing }] };
    const value = evaluateAnimations([animation], frame, 100, profile).opacity;
    expect(value).toBeCloseTo(frame === 100 ? right : left + (right - left) * easeProgress(frame / 100, easing), 8);
    expect(Number(value)).toBeGreaterThanOrEqual(Math.min(left, right) - 1e-8);
    expect(Number(value)).toBeLessThanOrEqual(Math.max(left, right) + 1e-8);
    expect(toNumber(animationKeyTime(base, animation, animation.keys[0]!, profile))).toBe(0);
  }), { seed, numRuns: 100 });
});

it('discontinuous source boundaries never invert to a frame displaying a different source point', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 10 }), fc.integer({ min: 1, max: 10 }), (trim, jump) => {
    const map = { segments: [
      { start: rational(0), end: rational(1), sourceStart: rational(trim), sourceEnd: rational(trim + 1) },
      { start: rational(1), end: rational(2), sourceStart: rational(trim + 1 + jump), sourceEnd: rational(trim + 2 + jump) }
    ] };
    const at = rational(trim + 1);
    const placements = localTimesAtSource(map, at);
    for (const local of placements) expect(sourceAt(map, local)).toEqual(at);
    expect(keyframeCompositionTime({ ...base, duration: rational(2), editTimeMap: map }, { property: 'opacity', domain: 'source', keys: [] }, { at, value: 1 }, { width: 100, height: 100, frameRate: rational(30) })).toBeUndefined();
  }), { seed, numRuns: 50 });
});
