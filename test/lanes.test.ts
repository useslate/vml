import { describe, expect, test } from "vitest";
import { arrangedOrders, packLanes, type ArrangedSpan } from "../src/browser.js";

type Item = [id: string, startFrame: number, endFrame: number, more?: Partial<ArrangedSpan>];

/** `items` on the rows they pack to. */
function stacked(items: Item[]): ArrangedSpan[] {
  const spans = items.map(([id, startFrame, endFrame, more]) => ({ id, startFrame, endFrame, priority: 2, isFootage: false, isOn: true, lane: 0, ...more }));
  return packLanes(spans).map(({ span, lane }) => ({ ...span, lane }));
}

/** Which of every two that overlap is under the other, as "under<over". */
function order(spans: ArrangedSpan[]): string[] {
  const row = new Map(packLanes(spans).map(({ span, lane }) => [span.id, lane]));
  return spans.flatMap((one, at) => spans.slice(at + 1).filter((two) => one.startFrame < two.endFrame && two.startFrame < one.endFrame)
    .map((two) => (row.get(one.id)! < row.get(two.id)! ? `${one.id}<${two.id}` : `${two.id}<${one.id}`))).sort();
}

function arranged(spans: ArrangedSpan[], id: string, back: boolean) {
  const orders = arrangedOrders(spans, id, back);
  return { orders: Object.fromEntries(orders), order: order(spans.map((span) => ({ ...span, stackOrder: orders.get(span.id) ?? span.stackOrder ?? 0 }))) };
}

describe("putting one behind the others, or in front", () => {
  test("writes one number where one is enough", () => {
    const spans = stacked([["a", 0, 10], ["b", 2, 10], ["c", 4, 10]]);
    expect(order(spans)).toEqual(["a<b", "a<c", "b<c"]);
    expect(arranged(spans, "c", true)).toEqual({ orders: { c: -1 }, order: ["a<b", "c<a", "c<b"] });
    expect(arranged(spans, "a", false)).toEqual({ orders: { a: 1 }, order: ["b<a", "b<c", "c<a"] });
  });

  test("leaves the order of the others as it was, where one that hangs between two would turn it", () => {
    const spans = stacked([["a", 0, 2], ["b", 1, 4], ["c", 3, 5]]);
    for (const [id, back] of [["a", false], ["c", true], ["b", true], ["b", false]] as const) {
      const before = order(spans).filter((pair) => !pair.includes(id));
      expect(arranged(spans, id, back).order.filter((pair) => !pair.includes(id))).toEqual(before);
    }
    // Footage lifts the first over what starts after it, so rows of equal numbers aren't in the order they start.
    const lifted = stacked([["photo", 2, 3, { priority: 1, isFootage: true }], ["a", 0, 6], ["b", 4, 8], ["c", 4, 7]]);
    expect(arranged(lifted, "b", false).order.filter((pair) => !pair.includes("b"))).toEqual(order(lifted).filter((pair) => !pair.includes("b")));
    expect(arranged(lifted, "b", false).order).toEqual(expect.arrayContaining(["a<b", "c<b"]));
    const high = stacked([["a", 0, 6, { stackOrder: 5 }], ["b", 1, 9], ["c", 5, 12, { stackOrder: 5 }]]);
    expect(arranged(high, "b", false).order).toEqual(["a<b", "a<c", "c<b"]);
  });

  test("goes behind the other graphics, never behind footage", () => {
    const spans = stacked([["photo", 0, 10, { isFootage: true }], ["a", 1, 10], ["b", 2, 10]]);
    expect(arranged(spans, "b", true).order).toEqual(["b<a", "photo<a", "photo<b"]);
  });

  test("writes nothing where it is there already", () => {
    const spans = stacked([["a", 0, 6], ["photo", 2, 6, { isFootage: true }], ["b", 3, 6]]);
    expect(arrangedOrders(spans, "b", true).size).toBe(0);
    expect(arrangedOrders(spans, "b", false).size).toBe(0);
  });

  test("counts only what is seen beside it, of its own kind", () => {
    expect(arrangedOrders(stacked([["a", 0, 10], ["b", 2, 10, { isOn: false }]]), "a", false).size).toBe(0);
    expect(arrangedOrders(stacked([["a", 0, 10], ["b", 10, 20]]), "a", false).size).toBe(0);
    expect(arrangedOrders(stacked([["a", 0, 10], ["photo", 0, 10, { isFootage: true }]]), "a", false).size).toBe(0);
    expect(arrangedOrders(stacked([["a", 0, 10], ["b", 0, 10, { priority: 1 }]]), "a", false).size).toBe(0);
  });

  test("numbers them again where one more or less is no whole number any more", () => {
    const spans = stacked([["a", 0, 10], ["b", 2, 10, { stackOrder: Number.MAX_SAFE_INTEGER }]]);
    expect(arranged(spans, "a", false)).toEqual({ orders: { a: 1, b: 0 }, order: ["b<a"] });
  });
});
