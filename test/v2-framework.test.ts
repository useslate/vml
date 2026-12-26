import { describe, expect, test } from "vitest";
import {
  applySourcePatch,
  buildContext,
  check,
  compile,
  exportVideoJson,
  loadProject,
  migrateProjectToV2,
  toEditorTimeline,
  toRenderGraph,
  type HostFacts
} from "../src/index.js";
import { loadFixture } from "./helpers.js";

describe("VML 2.0 production contracts", () => {
  test("compiles the real fixture through V2 plan, render, editor, VideoJSON, migration, and patch contracts", async () => {
    const { graph, facts } = await loadFixture();

    expect(check(graph, facts)).toEqual([]);

    const plan = compile(graph, facts);
    expect(plan.version).toBe("vml/plan@3");
    expect(plan.factsHash).toMatch(/^sha256:/);
    expect(plan.sequences[0]?.tracks.map((track) => track.id)).toEqual(expect.arrayContaining(["storyline", "graphics", "captions", "music"]));

    const first = plan.sequences.find((sequence) => sequence.id === "main")?.operations[0];
    expect(first?.origin.kind).toBe("clip");
    expect(first?.origin.id).toBe("osqyor");
    expect(first?.uid).toBe("ln_osqyor");
    expect(first?.typography?.color).toBe("#ffffff");
    expect(first?.animations?.[0]?.keys[1]?.value).toBe(1.08);

    const renderGraph = toRenderGraph(plan, { sequenceId: "main" });
    expect(renderGraph.version).toBe("vml/render-graph@3");
    expect(renderGraph.layers.some((layer) => layer.origin?.uid === "ln_osqyor")).toBe(true);
    expect(renderGraph.layers.some((layer) => layer.kind === "shape")).toBe(true);
    expect(renderGraph.layers.some((layer) => layer.kind === "text" && layer.text === "Three days later")).toBe(true);

    const editor = toEditorTimeline(plan, { sequenceId: "main" });
    expect(editor.items.find((item) => item.uid === "ln_osqyor")?.editable.transform).toBe(true);
    expect(editor.items.find((item) => item.kind === "shape")?.trackId).toBe("graphics");

    const videoJson = exportVideoJson(plan, { sequenceId: "main" });
    expect(videoJson.version).toBe("vml/videojson@2");
    expect(videoJson.name).toBe("Treehouse Ladder");
    expect(videoJson.layers.some((layer) => layer.type === "shape")).toBe(true);
    expect(videoJson.layers.some((layer) => layer.animations?.some((animation) => animation.property === "transform.scale"))).toBe(true);

    const context = buildContext(graph, facts);
    expect(context.version).toBe("vml/context@2");
    expect(context.transcripts[0]).toMatchObject({ assetId: "talking-head", sequenceIds: ["main"] });

    const migration = migrateProjectToV2(graph, facts);
    expect(migration.version).toBe("vml/migration@2");
    expect(Object.values(migration.files).some((file) => file.includes("<SegmentGroup"))).toBe(false);

    const patched = applySourcePatch(graph, {
      kind: "setTransform",
      uid: "ttl_three_days",
      transform: { x: 0.51, y: 0.82, rotation: "-3deg" }
    });
    expect(patched.version).toBe("vml/patch-result@2");
    expect(patched.files[graph.entry]).toContain('<Transform x={0.51} y={0.82} rotation="-3deg" />');
  });

  test("accepts vml/facts@2 locked facts through the same schema", async () => {
    const { graph, facts } = await loadFixture();
    const facts2: HostFacts = { ...facts, version: "vml/facts@2" };

    expect(check(graph, facts2)).toEqual([]);
    expect(compile(graph, facts2).factsHash).toMatch(/^sha256:/);
  });
});
