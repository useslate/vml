import { resolveGraph } from "./model.js";
import { narrativeOf } from "./narrative.js";
import { add, cmp, rational, seconds, sub } from "./rational.js";
import { operationTimeMap, pointOccurrences, sourceAt, timeMapBounds } from "./time-map.js";
import type { CompiledPlan, CompiledSequence, PlanOperation, ProjectGraph, Rational, SourcePatch, TimeMap, TimeRange } from "./types.js";

const ZERO = rational(0);

type Plan = Pick<CompiledPlan, "sequences">;

/** A placement of a subcomp: which parent places it, which of that parent's placements of it, and the stretch of the subcomp it plays. */
export interface SubcompTrim {
  parent: string;
  ref: string;
  /** Which of the parent's placements of this subcomp, in the order they are written. */
  nth: number;
  range: TimeRange;
}

/** Every placement of a subcomp, with the stretch it plays: a trim, or the whole subcomp as it is now. */
export function subcompTrims(plan: Plan): SubcompTrim[] {
  return plan.sequences.flatMap((parent) => {
    const placed = new Map<string, number>();
    // Placements are counted in the order they are written, as `trimPatches` finds them again.
    const instances = parent.operations.filter((operation) => operation.kind === "sequence").sort((left, right) => left.sourceMap.start.offset - right.sourceMap.start.offset);
    return instances.flatMap((operation): SubcompTrim[] => {
      if (operation.refSequenceId === undefined || operation.timeMap === undefined) return [];
      const nth = placed.get(operation.refSequenceId) ?? 0;
      placed.set(operation.refSequenceId, nth + 1);
      return [{ parent: parent.id, ref: operation.refSequenceId, nth, range: timeMapBounds(operation.timeMap) }];
    });
  });
}

/** The sequences an edit to these changes: themselves and every sequence that places one of them, all the way up. */
export function changedSequences(plan: Plan, touched: readonly string[]): Set<string> {
  const parents = new Map<string, string[]>();
  for (const sequence of plan.sequences) {
    for (const operation of sequence.operations) {
      if (operation.kind === "sequence" && operation.refSequenceId !== undefined) parents.set(operation.refSequenceId, [...(parents.get(operation.refSequenceId) ?? []), sequence.id]);
    }
  }
  const changed = new Set<string>();
  const visit = (id: string) => {
    if (changed.has(id)) return;
    changed.add(id);
    for (const parent of parents.get(id) ?? []) visit(parent);
  };
  for (const id of touched) visit(id);
  return changed;
}

/** Where a placement's stretch is after an edit to its subcomp (see `carryTrims`). */
export type CarriedTrim = TimeRange | "whole" | "nothing" | "instant";

/**
 * Where each placement's stretch of one subcomp is after an edit to it: its ends carried to the
 * same moments of footage, paragraph or nested subcomp; the whole subcomp when that is all of it;
 * nothing when the edit took its stretch away; and "instant" when only a heading it showed would be
 * left, which no range can hold. Each distinct end is carried once, for every placement it bounds:
 * where one placement ends and another begins (two windows onto the subcomp), it is carried as an
 * end, so they still meet and what the edit put at the seam plays in the later one. An end that
 * bounds placements on one side only is carried as their start or end.
 */
export function carryTrims<T extends { range: TimeRange }>(before: Plan, after: Plan, ref: string, placements: readonly T[]): Array<{ placement: T; carried: CarriedTrim }> {
  const is = after.sequences.find((sequence) => sequence.id === ref);
  if (!is) return placements.map((placement) => ({ placement, carried: "nothing" }));
  const known = before.sequences.some((sequence) => sequence.id === ref);
  const shown = (range: TimeRange) => known && stillShown(narrativeOf(before, ref), narrativeOf(after, ref), range);
  // A subcomp left taking no time (a heading alone) keeps a placement only if the placement showed
  // something it still says; otherwise what the placement showed is gone, and so is the placement.
  if (cmp(is.duration, ZERO) === 0) return placements.map((placement) => ({ placement, carried: shown(placement.range) ? "whole" : "nothing" }));
  const carry = carrier(before, after);
  const ends = new Set(placements.map(({ range }) => seconds(range.end)));
  const edges = new Map<string, Rational | undefined>();
  const moved = (at: Rational): Rational | undefined => {
    const key = seconds(at);
    if (!edges.has(key)) edges.set(key, carry(ref, at, ends.has(key) ? "end" : "start"));
    return edges.get(key);
  };
  const carried = (range: TimeRange): CarriedTrim => {
    const start = moved(range.start);
    const end = moved(range.end);
    // A stretch the edit took away leaves nothing to show, unless an instant it showed survives: a
    // range cannot hold an instant alone, so that edit cannot be written ("instant").
    if (start === undefined || end === undefined || cmp(start, end) >= 0) return shown(range) ? "instant" : "nothing";
    if (cmp(start, ZERO) === 0 && cmp(end, is.duration) === 0) return "whole";
    return { start, end };
  };
  return placements.map((placement) => ({ placement, carried: carried(placement.range) }));
}

// Whether a placement showed, before the edit, an instant the subcomp still says, its nested subcomps'
// included: an instant counts at the placement's in point and not its out point, except one at the
// subcomp's very end.
function stillShown(was: CompiledSequence, is: CompiledSequence, range: TimeRange): boolean {
  const instants = (sequence: CompiledSequence) => [
    ...sequence.markers.map((marker) => ({ block: marker.block, at: marker.at })),
    ...sequence.operations.filter((operation) => cmp(operation.duration, ZERO) === 0).map((operation) => ({ block: operation.block, at: operation.start }))
  ];
  const before = instants(was);
  const now = instants(is);
  // The same instant by its paragraph, or, renamed, by its place among them while their number held.
  return now.some(({ block }, index) => {
    const then = before.find((instant) => block !== undefined && instant.block === block) ?? (before.length === now.length ? before[index] : undefined);
    if (!then) return false;
    const atEnd = cmp(then.at, was.duration) === 0 && cmp(range.end, was.duration) === 0;
    return (cmp(range.start, then.at) <= 0 && cmp(then.at, range.end) < 0) || atEnd;
  });
}

/** The sequences these files hold: what an edit to them changes. */
export function sequencesInFiles(graph: ProjectGraph, files: readonly string[]): string[] {
  const byFile = resolveGraph(graph).sequenceByPath;
  return files.flatMap((file) => byFile.get(file)?.id ?? []);
}

/** The patches that put each placement at its new stretch: no range where it now plays all of its subcomp, and no placement where nothing of it plays. */
export function trimPatches(graph: ProjectGraph, trims: ReadonlyArray<{ trim: SubcompTrim; range: TimeRange | "whole" | "nothing" }>): SourcePatch[] {
  const project = resolveGraph(graph);
  return trims.flatMap(({ trim, range }): SourcePatch[] => {
    const parent = project.sequences.get(trim.parent);
    const placements = [...(parent?.storyline ?? []), ...(parent?.connected ?? [])]
      .filter((item) => item.kind === "sequence" && project.sequenceByPath.get(item.refPath)?.id === trim.ref)
      .sort((left, right) => left.element.range.start.offset - right.element.range.start.offset);
    const element = placements[trim.nth]?.element;
    if (!element) throw new Error(`placement ${trim.nth + 1} of "${trim.ref}" in "${trim.parent}" is no longer there`);
    const target = { sourceRange: element.range };
    if (range === "nothing") return [{ kind: "removeElement", target }];
    return [{ kind: "setAttribute", target, name: "range", value: range === "whole" ? null : { kind: "string", value: `${seconds(range.start)}..${seconds(range.end)}` } }];
  });
}

type Edge = "start" | "end";
type Pair = { was: CompiledSequence; is: CompiledSequence; before: PlanOperation[]; after: PlanOperation[] };

// Carries moments of any sequence of the plan across the edit, each sequence's storylines read once.
function carrier(before: Plan, after: Plan): (ref: string, at: Rational, edge: Edge) => Rational | undefined {
  const pairs = new Map<string, Pair | undefined>();
  const pairOf = (ref: string): Pair | undefined => {
    if (pairs.has(ref)) return pairs.get(ref);
    const was = before.sequences.find((sequence) => sequence.id === ref);
    const is = after.sequences.find((sequence) => sequence.id === ref);
    const pair = was && is ? { was, is, before: storyline(was), after: storyline(is) } : undefined;
    pairs.set(ref, pair);
    return pair;
  };

  // Where a moment of a sequence is after an edit to it: the same moment of the same footage,
  // written paragraph or nested subcomp, wherever it now plays. A moment the edit cut snaps to the
  // nearest one that still plays, then the search walks outward to the items beside it.
  const carry = (ref: string, at: Rational, edge: Edge): Rational | undefined => {
    const pair = pairOf(ref);
    if (!pair) return undefined;
    if (cmp(at, ZERO) <= 0) return ZERO;
    if (cmp(at, pair.was.duration) >= 0) return pair.is.duration;
    const index = pair.before.findIndex((operation) => (edge === "start" ? cmp(operation.start, at) <= 0 && cmp(at, end(operation)) < 0 : cmp(operation.start, at) < 0 && cmp(at, end(operation)) <= 0));
    if (index < 0) return edge === "start" ? pair.is.duration : ZERO;
    const walk = edge === "start" ? pair.before.slice(index) : pair.before.slice(0, index + 1).reverse();
    for (const [step, operation] of walk.entries()) {
      const local = step === 0 ? sub(at, operation.start) : edge === "start" ? ZERO : operation.duration;
      const found = momentAfter(pair, operation, local, edge);
      if (found !== undefined) return found;
    }
    return edge === "start" ? pair.is.duration : ZERO;
  };

  const momentAfter = (pair: Pair, operation: PlanOperation, local: Rational, edge: Edge): Rational | undefined => {
    // A nested subcomp: the same moment of it, carried through its own edit, where its placement now plays it.
    if (operation.kind === "sequence" && operation.refSequenceId !== undefined && operation.timeMap !== undefined) {
      const ref = operation.refSequenceId;
      const nested = carry(ref, sourceAt(operation.timeMap, local), edge);
      if (nested === undefined) return undefined;
      // The same placement is the one now playing the stretch it played, carried; while no placement
      // of it came or went, the one in its place.
      const bounds = timeMapBounds(operation.timeMap);
      const start = carry(ref, bounds.start, "start");
      const finish = carry(ref, bounds.end, "end");
      const placements = pair.after.filter((candidate) => candidate.kind === "sequence" && candidate.refSequenceId === ref && candidate.timeMap !== undefined);
      const placement =
        placements.find((candidate) => {
          const now = candidate.timeMap ? timeMapBounds(candidate.timeMap) : undefined;
          return now !== undefined && start !== undefined && finish !== undefined && cmp(now.start, start) === 0 && cmp(now.end, finish) === 0;
        }) ?? sameOfKind(pair, operation, (candidate) => candidate.refSequenceId === ref);
      return placement?.timeMap ? onItem(placement, placement.timeMap, nested, edge) : undefined;
    }
    const own = operationTimeMap(operation);
    if (own && operation.source) return footageAfter(pair, operation, own, sourceAt(own, local), edge);
    // An item with no footage is the same item where it writes the same paragraph, or the same gap or title in its place.
    const same = operation.block !== undefined ? pair.after.find((candidate) => candidate.block === operation.block && candidate.kind === operation.kind) : sameOfKind(pair, operation, () => true);
    if (!same) return undefined;
    return cmp(local, same.duration) > 0 ? end(same) : add(same.start, local);
  };

  return carry;
}

// The same moment of footage: on an item that still plays it (the same paragraph's first, then any),
// else right after what still plays of the item's footage before the cut (a trim's start) or right
// before what plays after it (a trim's end).
function footageAfter(pair: Pair, operation: PlanOperation, own: TimeMap, source: Rational, edge: Edge): Rational | undefined {
  const assetId = operation.source?.assetId;
  const footage = pair.after
    .flatMap((candidate) => {
      const map = operationTimeMap(candidate);
      return map && candidate.kind === operation.kind && candidate.source?.assetId === assetId ? [{ candidate, map, bounds: timeMapBounds(map) }] : [];
    })
    .sort((left, right) => Number(left.candidate.block !== operation.block) - Number(right.candidate.block !== operation.block));
  for (const { candidate, map } of footage) {
    const found = onItem(candidate, map, source, edge);
    if (found !== undefined) return found;
  }
  // Before and after the cut in the order the item plays its footage, forwards or in reverse.
  const span = timeMapBounds(own);
  const forward = cmp(sourceAt(own, operation.duration), sourceAt(own, ZERO)) >= 0;
  const earlier = footage
    .filter(({ bounds }) => (forward ? cmp(bounds.end, source) <= 0 && cmp(bounds.end, span.start) > 0 : cmp(bounds.start, source) >= 0 && cmp(bounds.start, span.end) < 0))
    .sort((left, right) => (forward ? cmp(right.bounds.end, left.bounds.end) : cmp(left.bounds.start, right.bounds.start)))[0];
  const later = footage
    .filter(({ bounds }) => (forward ? cmp(bounds.start, source) >= 0 && cmp(bounds.start, span.end) < 0 : cmp(bounds.end, source) <= 0 && cmp(bounds.end, span.start) > 0))
    .sort((left, right) => (forward ? cmp(left.bounds.start, right.bounds.start) : cmp(right.bounds.end, left.bounds.end)))[0];
  if (edge === "start") return earlier ? end(earlier.candidate) : later?.candidate.start;
  return later ? later.candidate.start : earlier ? end(earlier.candidate) : undefined;
}

// Where an item plays a moment of what it maps from: a start counts at the item's in point and not
// its out point, an end at its out point and not its in point, whichever way the item plays.
function onItem(item: PlanOperation, map: TimeMap, at: Rational, edge: Edge): Rational | undefined {
  const playIn = sourceAt(map, ZERO);
  const playOut = sourceAt(map, item.duration);
  if (edge === "end" && cmp(at, playOut) === 0) return end(item);
  if (edge === "end" && cmp(at, playIn) === 0) return undefined;
  const [found] = pointOccurrences(map, at);
  return found !== undefined ? add(item.start, found) : undefined;
}

// The same item of a kind with no footage or paragraph to know it by: the one in the same place
// among items of its kind, while the edit kept their number.
function sameOfKind(pair: Pair, operation: PlanOperation, alike: (candidate: PlanOperation) => boolean): PlanOperation | undefined {
  const was = pair.before.filter((candidate) => candidate.kind === operation.kind && alike(candidate));
  const is = pair.after.filter((candidate) => candidate.kind === operation.kind && alike(candidate));
  return was.length === is.length ? is[was.indexOf(operation)] : undefined;
}

function storyline(sequence: CompiledSequence): PlanOperation[] {
  return sequence.operations.filter((operation) => operation.track === "storyline" && operation.enabled !== false).sort((left, right) => cmp(left.start, right.start));
}

function end(operation: PlanOperation): Rational {
  return add(operation.start, operation.duration);
}
