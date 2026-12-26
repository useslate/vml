import { describe, expect, test } from "vitest";
import {
  buildContext,
  check,
  compile,
  defaultProfile,
  explain,
  loadProject,
  peek,
  toFrames,
  toRenderGraph
} from "../src/index.js";
import { resolveGraph } from "../src/model.js";
import { loadFixture, memoryHost, projectFile } from "./helpers.js";

describe("VML framework", () => {
  test("loads and checks the Treehouse Ladder-derived fixture", async () => {
    const { graph, facts } = await loadFixture();

    expect([...graph.documents.keys()].map((file) => file.split("/").slice(-2).join("/")).sort()).toEqual([
      "sequences/office-cutaways.vml",
      "transcripts/interview.vmlt",
      "treehouse-ladder/main.vml"
    ]);
    expect(check(graph, facts)).toEqual([]);
  });

  test("compiles transcript segments, hooks, connected lanes, and nested sequences", async () => {
    const { graph, facts } = await loadFixture();
    const plan = compile(graph, facts);
    const main = plan.sequences.find((sequence) => sequence.id === "main");
    const office = plan.sequences.find((sequence) => sequence.id === "office-cutaways");

    expect(plan.version).toBe("vml/plan@3");
    expect(plan.sourceHash).toMatch(/^sha256:/);
    expect(plan.factsHash).toMatch(/^sha256:/);
    expect(plan.mediaHash).toMatch(/^sha256:/);
    expect(plan.planHash).toMatch(/^sha256:/);
    expect(main).toBeDefined();
    expect(office?.duration).toEqual({ num: 37, den: 10 });
    expect(main?.hooks.map((hook) => hook.id)).toEqual(["osqyor", "itieos", "fybixu"]);

    const first = main?.operations[0];
    expect(first?.kind).toBe("clip");
    expect(first?.text).toContain("We took 12 weekends");
    expect(first?.duration).toEqual({ num: 11303, den: 1000 });
    expect(first?.effects.map((effect) => effect.kind)).toEqual(["framing", "padding", "jcut"]);
    expect(first?.captions?.map((caption) => caption.text).join(" ")).toContain("staircase");
    expect(first?.media?.video).toEqual({ start: { num: 24357, den: 1000 }, end: { num: 1783, den: 50 } });
    expect(first?.media?.audio.start).toEqual({ num: 23557, den: 1000 });

    const connectedOnHook = main?.operations.filter((op) => op.track === "connected" && op.start.num === 0);
    expect(connectedOnHook?.map((op) => op.lane).sort()).toEqual([1, 2, 3]);

    const nested = main?.operations.find((op) => op.kind === "sequence" && op.track === "connected");
    expect(nested?.duration).toEqual({ num: 37, den: 10 });
  });

  test("hydrates editing context with peeks, explanations, and overlap warnings", async () => {
    const { graph, facts } = await loadFixture();
    const context = buildContext(graph, facts);

    expect(context.assets.find((asset) => asset.id === "phone-drawer")?.note).toContain("drawer");
    expect(peek(context, "phone-drawer", "6s..8s").observations.map((item) => item.text)).toEqual(["phone is placed into a drawer"]);

    const explained = explain(context, "main.osqyor");
    expect(explained.hook?.text).toContain("treehouse ladder");
    expect(explained.connected.map((item) => item.kind)).toEqual(["clip", "clip", "shape"]);
    expect(context.usage.assets["phone-drawer"]?.some((use) => use.startsWith("main:"))).toBe(true);
    expect(context.usage.assets["calendar-build"]?.some((use) => use.startsWith("main:"))).toBe(true);
    expect(context.usage.hooks.osqyor).toEqual(["main:connected:0", "main:connected:1", "main:connected:2"]);
    expect(context.warnings.map((item) => item.code)).toContain("VML_CONNECTED_OVERLAP");
  });

  test("hydrates asset generation image references only when present and non-empty", async () => {
    const root = "/project";
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(
      entry,
      memoryHost({
        [entry]: [
          `<Asset id="with-images" file="./generated.mp4" images="./media/a.jpg, ./media/b.jpg" />`,
          `<Asset id="without-images" file="./plain.mp4" />`,
          `<Asset id="empty-images" file="./empty.mp4" images="" />`
        ].join("\n")
      })
    );
    const context = buildContext(graph);

    expect(context.assets.find((asset) => asset.id === "with-images")?.images).toEqual(["./media/a.jpg", "./media/b.jpg"]);
    expect(context.assets.find((asset) => asset.id === "without-images")).not.toHaveProperty("images");
    expect(context.assets.find((asset) => asset.id === "empty-images")).not.toHaveProperty("images");
  });

  test("derives a slate asset file and exposes slate in editing context", async () => {
    const root = "/project";
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({ [entry]: '<Asset id="take" slate="clip-take-1" />' }));

    expect(resolveGraph(graph).assets.get("take")).toMatchObject({
      id: "take",
      slate: "clip-take-1",
      file: "./media/clip-take-1.mp4"
    });
    expect(buildContext(graph).assets.find((asset) => asset.id === "take")).toMatchObject({
      slate: "clip-take-1",
      file: "./media/clip-take-1.mp4"
    });
  });

  test("derives generated asset files from prompts and preserves explicit files", async () => {
    const root = "/project";
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({
      [entry]: [
        '<Asset id="g1" prompt="A quiet establishing shot" />',
        '<Asset id="slate-file" slate="clip-take-2" file="./authored/slate.mov" />',
        '<Asset id="prompt-file" prompt="A title card" file="./authored/title.webm" />'
      ].join("\n")
    }));
    const assets = resolveGraph(graph).assets;

    expect(assets.get("g1")?.file).toBe("./media/generated/g1.mp4");
    expect(assets.get("slate-file")?.file).toBe("./authored/slate.mov");
    expect(assets.get("prompt-file")?.file).toBe("./authored/title.webm");
  });

  test("keeps the existing missing-file diagnostic when an asset file cannot be derived", async () => {
    const root = "/project";
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({ [entry]: '<Asset id="missing" />' }));
    const project = resolveGraph(graph);

    expect(project.assets.has("missing")).toBe(false);
    expect(project.diagnostics.map(({ code, message }) => ({ code, message }))).toEqual([
      { code: "VML_REQUIRED_ATTR", message: 'Asset requires "file".' }
    ]);
  });

  test("does not derive an asset file from an empty slate id", async () => {
    const root = "/project";
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({ [entry]: '<Asset id="missing" slate="" />' }));
    const project = resolveGraph(graph);

    expect(project.assets.has("missing")).toBe(false);
    expect(project.diagnostics.map(({ code, message }) => ({ code, message }))).toEqual([
      { code: "VML_REQUIRED_ATTR", message: 'Asset requires "file".' }
    ]);
  });

  test("does not derive an asset file from an empty prompt", async () => {
    const root = "/project";
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({ [entry]: '<Asset id="missing" prompt="" />' }));
    const project = resolveGraph(graph);

    expect(project.assets.has("missing")).toBe(false);
    expect(project.diagnostics.map(({ code, message }) => ({ code, message }))).toEqual([
      { code: "VML_REQUIRED_ATTR", message: 'Asset requires "file".' }
    ]);
  });

  test("converts a compiled plan to a canonical render graph", async () => {
    const { graph, facts } = await loadFixture();
    const plan = compile(graph, facts);
    const renderGraph = toRenderGraph(plan, { sequenceId: "main" });

    expect(renderGraph.version).toBe("vml/render-graph@3");
    expect(renderGraph.fps).toBe(30);
    expect(renderGraph.width).toBe(plan.profile.width);
    expect(renderGraph.durationInFrames).toBe(toFrames(plan.sequences[0]?.duration ?? { num: 0, den: 1 }, plan.profile));
    expect(renderGraph.tracks.map((track) => track.id)).toEqual(expect.arrayContaining(["storyline", "audio", "captions", "v2"]));
    expect(renderGraph.layers.some((layer) => layer.kind === "caption" && layer.text?.includes("staircase"))).toBe(true);
    expect(renderGraph.layers.some((layer) => layer.kind === "audio")).toBe(true);
  });
});
