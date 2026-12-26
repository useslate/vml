import { add, cmp, durationOf, max, min, mul, rational, sub } from "./rational.js";
import type { PlanOperation, Rational, TimeMap, TimeMapSegment, TimeRange } from "./types.js";

const ZERO = rational(0);

export function constantTimeMap(range: TimeRange, rate = rational(1), reverse = false): TimeMap {
  if (cmp(rate, ZERO) <= 0) throw new Error("Playback rate must be positive.");
  return { segments: [{
    start: ZERO,
    end: mul(durationOf(range), rational(rate.den, rate.num)),
    sourceStart: reverse ? range.end : range.start,
    sourceEnd: reverse ? range.start : range.end
  }] };
}

export function timeMapDuration(map: TimeMap): Rational {
  return map.segments.at(-1)?.end ?? ZERO;
}

export function timeMapRate(map: TimeMap): Rational | undefined {
  const segment = map.segments[0];
  if (map.segments.length !== 1 || !segment) return undefined;
  const duration = sub(segment.end, segment.start);
  const rate = cmp(duration, ZERO) > 0 ? mul(sub(segment.sourceEnd, segment.sourceStart), rational(duration.den, duration.num)) : undefined;
  if (!map.parent) return rate;
  const parentRate = timeMapRate(map.parent);
  return rate && parentRate ? mul(rate, parentRate) : undefined;
}

export function sourceAt(map: TimeMap, local: Rational): Rational {
  const source = sourceAtSegments(map, local);
  return map.parent ? sourceAt(map.parent, source) : source;
}

function sourceAtSegments(map: TimeMap, local: Rational): Rational {
  const segment = map.segments.find((candidate) => cmp(local, candidate.end) < 0) ?? map.segments.at(-1);
  if (!segment) throw new Error("A time map must contain at least one segment.");
  if (cmp(local, segment.start) === 0) return segment.sourceStart;
  if (cmp(local, segment.end) === 0) return segment.sourceEnd;
  const duration = sub(segment.end, segment.start);
  // A still on a beat is mapped for as long as the beat, which is no time at all, and shows its one moment for longer.
  if (cmp(duration, ZERO) === 0) return segment.sourceEnd;
  if (cmp(duration, ZERO) < 0) throw new Error("Time-map segments must not end before they start.");
  const progress = mul(sub(local, segment.start), rational(duration.den, duration.num));
  return add(segment.sourceStart, mul(sub(segment.sourceEnd, segment.sourceStart), progress));
}

/** All displayed placements of a source point, including reverse playback and the final endpoint. */
export function localTimesAtSource(map: TimeMap, source: Rational): Rational[] {
  const points = map.parent ? localTimesAtSource(map.parent, source) : [source];
  return points.flatMap((point) => map.segments.flatMap((segment) => {
    if (cmp(point, min(segment.sourceStart, segment.sourceEnd)) < 0 || cmp(point, max(segment.sourceStart, segment.sourceEnd)) > 0) return [];
    if (cmp(segment.sourceStart, segment.sourceEnd) === 0) return [];
    return [localInSegment(segment, point)];
  })).filter((point, index, all) =>
    // At a discontinuity the next segment owns the boundary, just as in sourceAt.
    cmp(sourceAt(map, point), source) === 0 && all.findIndex((other) => cmp(point, other) === 0) === index);
}

export function sliceTimeMap(map: TimeMap, start: Rational, end: Rational): TimeMap {
  if (cmp(start, ZERO) < 0 || cmp(end, timeMapDuration(map)) > 0 || cmp(end, start) <= 0) {
    throw new Error("Time-map slice must be inside the operation.");
  }
  return { ...(map.parent ? { parent: map.parent } : {}), segments: map.segments.flatMap((segment): TimeMapSegment[] => {
    const from = max(start, segment.start);
    const to = min(end, segment.end);
    if (cmp(to, from) <= 0) return [];
    return [{
      start: sub(from, start), end: sub(to, start),
      sourceStart: sourceAt({ segments: [segment] }, from), sourceEnd: sourceAt({ segments: [segment] }, to)
    }];
  }) };
}

export function sourceOccurrences(map: TimeMap, range: TimeRange): TimeRange[] {
  if (map.parent) {
    return sourceOccurrences(map.parent, range).flatMap((occurrence) => sourceOccurrences({ segments: map.segments }, occurrence));
  }
  return map.segments.flatMap((segment): TimeRange[] => {
    const from = max(min(segment.sourceStart, segment.sourceEnd), range.start);
    const to = min(max(segment.sourceStart, segment.sourceEnd), range.end);
    if (cmp(to, from) <= 0 || cmp(segment.sourceStart, segment.sourceEnd) === 0) return [];
    const a = localInSegment(segment, from);
    const b = localInSegment(segment, to);
    return [{ start: min(a, b), end: max(a, b) }];
  });
}

/**
 * Where a stretch of a nested sequence plays through an instance of it: each occurrence's span on
 * the instance's local clock, and the clock from that span to the stretch's own local time.
 */
export function nestedOccurrences(instanceMap: TimeMap, childDuration: Rational, stretch: TimeRange): Array<TimeRange & { clock: TimeMap }> {
  return sourceOccurrences(instanceMap, stretch).map((occurrence) => ({
    ...occurrence,
    clock: composeTimeMaps(sliceTimeMap(instanceMap, occurrence.start, occurrence.end), constantTimeMap({ start: sub(ZERO, stretch.start), end: sub(childDuration, stretch.start) }))
  }));
}

/** Where an instant of the source plays: every local time it falls on, counting an instant at a segment's in point and not at its out point. */
export function pointOccurrences(map: TimeMap, point: Rational): Rational[] {
  if (map.parent) {
    return pointOccurrences(map.parent, point).flatMap((occurrence) => pointOccurrences({ segments: map.segments }, occurrence));
  }
  return map.segments.flatMap((segment): Rational[] => {
    const forward = cmp(segment.sourceEnd, segment.sourceStart) > 0;
    const inside = forward
      ? cmp(point, segment.sourceStart) >= 0 && cmp(point, segment.sourceEnd) < 0
      : cmp(point, segment.sourceStart) <= 0 && cmp(point, segment.sourceEnd) > 0;
    return inside ? [localInSegment(segment, point)] : [];
  });
}

/**
 * Where an instant of a nested sequence plays through an instance of it, on the instance's local
 * clock: as `pointOccurrences` has it, and an instant at the sequence's very end where the
 * instance plays it through to its end.
 */
export function instantThrough(instanceMap: TimeMap, childDuration: Rational, at: Rational): Rational | undefined {
  const [local] = pointOccurrences(instanceMap, at);
  if (local !== undefined) return local;
  const last = instanceMap.segments.at(-1);
  return last !== undefined && cmp(last.sourceEnd, childDuration) === 0 && cmp(at, childDuration) === 0 ? timeMapDuration(instanceMap) : undefined;
}

/**
 * Whether a stretch of a sequence holds an instant of it (a marker, an item that takes no time): an
 * instant counts at the stretch's in point and not its out point, except one at the sequence's very
 * end, which a stretch that plays through to the end holds.
 */
export function holdsInstant(range: TimeRange, at: Rational, duration: Rational): boolean {
  return (cmp(range.start, at) <= 0 && cmp(at, range.end) < 0) || (cmp(at, range.end) === 0 && cmp(at, duration) === 0);
}

export function composeTimeMaps(outer: TimeMap, inner: TimeMap): TimeMap {
  return { segments: outer.segments, parent: outer.parent ? composeTimeMaps(outer.parent, inner) : inner };
}

/** The same playback of a source whose instants sit elsewhere in the file read for it: `to` says where. */
export function moveSource(map: TimeMap, to: (source: Rational) => Rational): TimeMap {
  if (map.parent) return { ...map, parent: moveSource(map.parent, to) };
  return { segments: map.segments.map((segment) => ({ ...segment, sourceStart: to(segment.sourceStart), sourceEnd: to(segment.sourceEnd) })) };
}

export function timeMapBounds(map: TimeMap): TimeRange {
  const first = map.segments[0];
  if (!first) throw new Error("A time map must contain at least one segment.");
  return boundsOverLocal(map, { start: first.start, end: timeMapDuration(map) });
}

function boundsOverLocal(map: TimeMap, range: TimeRange): TimeRange {
  if (cmp(range.start, range.end) === 0) {
    const value = sourceAt(map, range.start);
    return { start: value, end: value };
  }
  const first = map.segments[0], last = map.segments.at(-1);
  if (!first || !last) throw new Error("A time map must contain source positions.");
  const spans = map.segments.flatMap((segment): TimeRange[] => {
    const from = max(range.start, segment.start), to = min(range.end, segment.end);
    if (cmp(to, from) < 0) return [];
    const a = sourceAtSegments({ segments: [segment] }, from), b = sourceAtSegments({ segments: [segment] }, to);
    const input = { start: min(a, b), end: max(a, b) };
    return [map.parent ? boundsOverLocal(map.parent, input) : input];
  });
  for (const outside of [cmp(range.start, first.start) < 0 ? range.start : undefined, cmp(range.end, last.end) > 0 ? range.end : undefined]) {
    if (!outside) continue;
    const value = sourceAt(map, outside);
    spans.push({ start: value, end: value });
  }
  const start = spans[0]?.start;
  if (!start) throw new Error("A source range does not intersect its time map.");
  return { start: spans.reduce((value, span) => min(value, span.start), start), end: spans.reduce((value, span) => max(value, span.end), start) };
}


/** Where an instant of the source falls on a segment's local clock, carried on at its rate past either end. */
export function localInSegment(segment: TimeMapSegment, source: Rational): Rational {
  const sourceSpan = sub(segment.sourceEnd, segment.sourceStart);
  const progress = mul(sub(source, segment.sourceStart), rational(sourceSpan.den, sourceSpan.num));
  return add(segment.start, mul(sub(segment.end, segment.start), progress));
}

/** Hand-constructed legacy plans normalize at the same seam as compiled plans. */
export function operationTimeMap(operation: Pick<PlanOperation, "timeMap" | "source" | "media" | "effects">): TimeMap | undefined {
  if (operation.timeMap) return operation.timeMap;
  const range = operation.media?.video ?? operation.source?.range ?? operation.media?.audio;
  if (!range) return undefined;
  const rate = operation.effects.find((effect) => effect.kind === "speed")?.value ?? rational(1);
  return constantTimeMap(range, rate, operation.effects.some((effect) => effect.kind === "reverse"));
}

export function operationSourceAt(operation: Pick<PlanOperation, "timeMap" | "source" | "media" | "effects">, local: Rational): Rational {
  const map = operationTimeMap(operation);
  if (!map) throw new Error("This operation has no source time map.");
  return sourceAt(map, local);
}
