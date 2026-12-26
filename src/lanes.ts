import { mediaKind } from "./media-kind.js";
import type { PlanOperation } from "./types.js";

/** A connected item as row packing sees it: whole-frame span, layer priority, and where it was put in the stack. */
export interface LaneSpan {
  id: string;
  startFrame: number;
  endFrame: number;
  priority: number;
  /** 0 when absent. */
  stackOrder?: number;
}

/**
 * Lanes are derived, never authored. As in Final Cut, every connected item takes the
 * lowest row above the storyline where nothing it overlaps already sits. Overlapping
 * items stack by priority, within a priority by `stackOrder`, and then by start. Overlap is judged in whole
 * frames, as the timeline renders: two shots that meet within a frame share a row.
 */
export function packLanes<T extends LaneSpan>(spans: readonly T[]): Array<{ span: T; lane: number }> {
  const assigned: Array<{ span: T; lane: number }> = [];
  const above = (left: LaneSpan, right: LaneSpan) => left.priority - right.priority || (left.stackOrder ?? 0) - (right.stackOrder ?? 0);
  const sorted = [...spans].sort((left, right) => above(left, right) || left.startFrame - right.startFrame || left.id.localeCompare(right.id, undefined, { numeric: true }));

  for (const span of sorted) {
    const overlapping = assigned.filter((candidate) => candidate.span.startFrame < span.endFrame && span.startFrame < candidate.span.endFrame);
    const beneath = overlapping
      .filter((candidate) => above(candidate.span, span) < 0)
      .reduce((maxLane, candidate) => Math.max(maxLane, candidate.lane), 0);
    let lane = beneath + 1;
    while (overlapping.some((candidate) => candidate.lane === lane)) {
      lane += 1;
    }
    assigned.push({ span, lane });
  }
  return assigned;
}

/** An item that can be put behind or in front of others: the row it is on now, and whether it is footage or can be seen at all. */
export interface ArrangedSpan extends LaneSpan {
  lane: number;
  isFootage: boolean;
  isOn: boolean;
}

/**
 * The orders that put `id` behind, or in front of, everything of its kind it overlaps, for each item whose own changes.
 * Every other two that overlap are drawn as they were, and nothing goes behind footage. Often that is one number; where one
 * isn't enough, those that hang together by overlapping are numbered from the back. Empty when it is there already.
 */
export function arrangedOrders(spans: readonly ArrangedSpan[], id: string, back: boolean): Map<string, number> {
  const item = spans.find((span) => span.id === id);
  const meets = (left: LaneSpan, right: LaneSpan) => left.startFrame < right.endFrame && right.startFrame < left.endFrame;
  if (!item) return new Map();
  // From the back. Two that overlap are never on one row.
  const others = spans.filter((span) => span !== item && span.priority === item.priority).sort((left, right) => left.lane - right.lane);
  const beside = others.filter((span) => span.isOn && span.isFootage === item.isFootage && meets(span, item));
  if (!beside.length) return new Map();
  const floor = others.filter((span) => span.isFootage && !item.isFootage && meets(span, item)).at(-1);
  const under = floor ? others.indexOf(floor) + 1 : 0;
  const at = Math.max(under, back ? others.indexOf(beside[0]!) : others.indexOf(beside.at(-1)!) + 1);
  const stack = [...others.slice(0, at), item, ...others.slice(at)];
  // Every item takes part, as those of another priority move the rows of these.
  const holds = (orders: ReadonlyMap<string, number>) => {
    const row = new Map(packLanes(spans.map((span) => ({ ...span, stackOrder: orders.get(span.id) ?? span.stackOrder ?? 0 }))).map(({ span, lane }) => [span.id, lane]));
    return stack.every((lower, index) => stack.slice(index + 1).every((upper) => !meets(lower, upper) || row.get(lower.id)! < row.get(upper.id)!));
  };
  if (holds(new Map())) return new Map();
  const given = beside.map((span) => span.stackOrder ?? 0);
  const one = new Map([[id, back ? Math.min(...given) - 1 : Math.max(...given) + 1]]);
  if ([...one.values()].every(Number.isSafeInteger) && holds(one)) return one;
  const together = new Set([item]);
  for (const span of together) for (const other of stack) if (meets(span, other)) together.add(other);
  return new Map(stack.filter((span) => together.has(span)).map((span, order) => [span, order] as const)
    .filter(([span, order]) => (span.stackOrder ?? 0) !== order).map(([span, order]) => [span.id, order]));
}

/**
 * The roles connected rows stack in, bottom first: footage, then adjustments (above the footage
 * they process), then graphics, then a cut-out subject (foreground by definition, so it stands in
 * front of text set behind it).
 */
const CONNECTED_LAYER_ROLES = ["footage", "adjustment", "graphics", "foreground"] as const;

export function connectedLayerPriority(operation: PlanOperation): number {
  return CONNECTED_LAYER_ROLES.indexOf(connectedLayerRole(operation)) + 1;
}

function connectedLayerRole(operation: PlanOperation): (typeof CONNECTED_LAYER_ROLES)[number] {
  if (operation.effects.some((effect) => effect.kind === "background-removal")) return "foreground";
  if (operation.kind === "adjustment") return "adjustment";
  return operation.trackId === "graphics" || operation.kind === "component" || operation.kind === "title" || operation.kind === "text" || operation.kind === "shape" ? "graphics" : "footage";
}

/** Sound with no picture — an `<Audio>` or an audio-file clip — packs on its own rows below the storyline. */
export function isAudioOnlyConnected(operation: PlanOperation): boolean {
  return operation.kind === "audio" || (operation.kind === "clip" && operation.source !== undefined && mediaKind(operation.source.file) === "audio");
}
