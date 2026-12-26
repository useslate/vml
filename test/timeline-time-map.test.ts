import { describe, expect, test } from "vitest";
import { applySourcePatches, compile, evaluateAnimations, loadProject, lowerTimelinePatch, operationSourceAt, rational, toNumber, toRenderGraph, type HostFacts, type TimelinePatch } from "../src/index.js";
import { resolveVisualStyle } from "../src/browser.js";
import { memoryHost, projectFile } from "./helpers.js";

const entry = projectFile("/project", "main.vml");
const child = projectFile("/project", "child.vml");
const facts: HostFacts = { assets: { a: { duration: "20s" } } };
const animation = '<Animate property="x" domain="local"><Keyframe at="0s" value={0} /><Keyframe at="end" value={100} easing="easeInOut" /></Animate>';

async function fixture(markup: string, childSource?: string) {
  const files = {
    [entry]: `${childSource ? 'import Child from "./child.vml"\n' : ''}<Asset id="a" file="./a.mov" /><Sequence id="main"><Storyline>${markup}</Storyline></Sequence>`,
    ...(childSource ? { [child]: childSource } : {})
  };
  const graph = await loadProject(entry, memoryHost(files));
  return { files, graph, plan: compile(graph, facts) };
}

async function edit(input: Awaited<ReturnType<typeof fixture>>, patch: TimelinePatch) {
  const applied = applySourcePatches(input.graph, lowerTimelinePatch(input.graph, input.plan, patch));
  expect(applied.diagnostics).toEqual([]);
  const files = { ...input.files, ...applied.files };
  const graph = await loadProject(entry, memoryHost(files));
  return { files, graph, plan: compile(graph, facts) };
}

function first(input: Awaited<ReturnType<typeof fixture>>) {
  const op = input.plan.sequences.find((sequence) => sequence.id === "main")?.operations[0];
  if (!op) throw new Error("Expected the authored operation");
  return op;
}

const cases = [
  { name: "reverse", markup: `<Clip uid="take" id="take" ref="a" range="1s..5s" playback="reverse">${animation}</Clip>`, split: rational(2) }
];

describe("source-preserving time-map edits", () => {
  test.each(cases)("splitting $name preserves source samples and animation through recompile", async ({ markup, split }) => {
    const input = await fixture(markup);
    const original = first(input);
    const output = await edit(input, { kind: "splitItem", sequenceId: "main", operationId: original.id, frame: toNumber(split) * 30 });
    const pieces = output.plan.sequences.find((sequence) => sequence.id === "main")?.operations ?? [];
    expect(pieces).toHaveLength(2);
    expect(pieces.map((op) => op.uid)).toEqual(["take", "take_2"]);
    let offset = 0;
    for (const piece of pieces) {
      for (const fraction of [0, 0.2, 0.7, 1]) {
        const local = toNumber(piece.duration) * fraction;
        const localTime = rational(Math.round(local * 1e9), 1e9);
        const originalTime = rational(Math.round((offset + local) * 1e9), 1e9);
        expect(toNumber(operationSourceAt(piece, localTime))).toBeCloseTo(toNumber(operationSourceAt(original, originalTime)), 7);
        const profile = input.plan.profile;
        expect(evaluateAnimations(piece.animations, local * 30, toNumber(piece.duration) * 30, profile).x).toBeCloseTo(
          Number(evaluateAnimations(original.animations, (offset + local) * 30, toNumber(original.duration) * 30, profile).x), 7
        );
      }
      offset += toNumber(piece.duration);
    }
    expect(offset).toBeCloseTo(toNumber(original.duration), 9);
  });

  test.each(cases)("trimming $name keeps the selected timeline interval", async ({ markup }) => {
    const input = await fixture(markup);
    const original = first(input);
    const output = await edit(input, { kind: "trimItem", sequenceId: "main", operationId: original.id, edge: "start", frame: 30 });
    const trimmed = first(output);
    expect(toNumber(trimmed.duration)).toBeCloseTo(toNumber(original.duration) - 1, 8);
    for (const fraction of [0, 0.3, 1]) {
      const local = toNumber(trimmed.duration) * fraction;
      expect(toNumber(operationSourceAt(trimmed, rational(Math.round(local * 1e9), 1e9)))).toBeCloseTo(
        toNumber(operationSourceAt(original, rational(Math.round((local + 1) * 1e9), 1e9))), 7
      );
    }
  });

  test.each(cases)("cutting $name preserves both remaining source intervals", async ({ markup }) => {
    const input = await fixture(markup);
    const original = first(input);
    const output = await edit(input, { kind: "cutRangeInItem", sequenceId: "main", operationId: original.id, range: { start: rational(1), end: rational(2) } });
    const pieces = output.plan.sequences.find((sequence) => sequence.id === "main")?.operations ?? [];
    expect(pieces.map((op) => op.uid)).toEqual(["take", "take_2"]);
    expect(pieces.map((op) => toNumber(op.duration))).toEqual([1, toNumber(original.duration) - 2]);
    for (const [index, piece] of pieces.entries()) {
      for (const fraction of [0, 0.4, 1]) {
        const local = toNumber(piece.duration) * fraction;
        const old = local + (index === 0 ? 0 : 2);
        expect(toNumber(operationSourceAt(piece, rational(Math.round(local * 1e9), 1e9)))).toBeCloseTo(
          toNumber(operationSourceAt(original, rational(Math.round(old * 1e9), 1e9))), 7
        );
      }
    }
  });

  test("nested split and trim retain constant speed without editing the child source", async () => {
    const childSource = '<Sequence id="child"><Storyline><Clip ref="a" range="0s..10s" /></Storyline></Sequence>';
    const input = await fixture('<Child uid="instance" id="instance" range="2s..6s" speed="50%" />', childSource);
    const original = first(input);
    const output = await edit(input, { kind: "splitItem", sequenceId: "main", operationId: original.id, frame: 90 });
    const pieces = output.plan.sequences.find((sequence) => sequence.id === "main")?.operations ?? [];
    expect(pieces.map((op) => toNumber(op.duration))).toEqual([3, 5]);
    expect(output.files[child]).toBe(childSource);
    const right = pieces[1];
    if (!right) throw new Error("Nested split lost its right instance");
    expect(toNumber(operationSourceAt(right, rational(0)))).toBe(3.5);
    const trimmed = await edit(output, { kind: "trimItem", sequenceId: "main", operationId: right.id, edge: "end", frame: 180 });
    expect(trimmed.files[child]).toBe(childSource);
    expect(trimmed.plan.sequences.find((sequence) => sequence.id === "main")?.operations.map((op) => toNumber(op.duration))).toEqual([3, 3]);
    const cut = await edit(input, { kind: "cutRangeInItem", sequenceId: "main", operationId: original.id, range: { start: rational(2), end: rational(4) } });
    expect(cut.files[child]).toBe(childSource);
    expect(cut.plan.sequences.find((sequence) => sequence.id === "main")?.operations.map((op) => toNumber(op.duration))).toEqual([2, 4]);
  });
});

// Exercise the source-writing seam, reload, compile and renderer timing together.
test.each(["", 'speed="50%"', 'speed="150%"', 'playback="reverse"'])(
  "timeline edits remain renderable after reload with %s",
  async (retiming) => {
    for (const kind of ["trimStart", "trimEnd", "split", "move", "delete"] as const) {
      const input = await fixture(`<Clip uid="take" ref="a" range="1.18s..2.92s" class="push-in" ${retiming}/>`);
      const operation = first(input);
      const base = { sequenceId: "main", operationId: operation.id };
      const patch: TimelinePatch = kind === "trimStart" ? { ...base, kind: "trimItem", edge: "start", frame: 3 }
        : kind === "trimEnd" ? { ...base, kind: "trimItem", edge: "end", frame: Math.round(toNumber(operation.duration) * 30) + 3 }
        : kind === "split" ? { ...base, kind: "splitItem", frame: 15 }
        : kind === "move" ? { ...base, kind: "moveItem", frame: 30 }
        : { ...base, kind: "deleteItem" };
      const output = await edit(input, patch);
      const rendered = toRenderGraph(output.plan);
      for (const layer of rendered.layers) {
        for (let frame = 0; frame < layer.timeline.durationInFrames; frame++) {
          expect(() => resolveVisualStyle(layer, frame, output.plan.profile)).not.toThrow();
        }
      }
    }
  }
);
