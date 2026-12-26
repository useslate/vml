import type { CompiledSequence, PlanOperation, StoryMarker } from "./types.js";

type Item = StoryMarker | PlanOperation;

// The written order of everything a narrative holds, for items that share an instant.
const orders = new WeakMap<CompiledSequence, Map<Item, number>>();

/** Records where each item of a narrative is written, first to last. */
export function recordWrittenOrder(sequence: CompiledSequence, items: readonly Item[]): void {
  orders.set(sequence, new Map(items.map((item, index) => [item, index])));
}

/** An item's place in a narrative's written order, when the narrative records one. */
export function writtenPlace(sequence: CompiledSequence, item: Item): number | undefined {
  return orders.get(sequence)?.get(item);
}

/**
 * Which of two items of a narrative at the same instant comes first: the order they are written
 * in, a subcomp's items where its instance is written. Items of one file compare by where they are written.
 */
export function writtenOrder(sequence: CompiledSequence, left: Item, right: Item): number {
  const l = writtenPlace(sequence, left);
  const r = writtenPlace(sequence, right);
  if (l !== undefined && r !== undefined) return l - r;
  return left.sourceMap.file === right.sourceMap.file ? left.sourceMap.start.offset - right.sourceMap.start.offset : 0;
}
