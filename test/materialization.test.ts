import { describe, expect, test } from "vitest";
import {
  compile,
  loadProject,
  materializationLookupKey,
  rational,
  renditionPromptHash,
  sourceAt,
  toRenderGraph,
  type HostFacts
} from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

async function loadSource(files: Record<string, string>, entryName = "main.vml") {
  return loadProject(projectFile(root, entryName), memoryHost(files, root));
}

async function compileBackgroundRemovalClip() {
  const graph = await loadSource({
    [projectFile(root, "main.vml")]: [
      `<Asset id="talking" file="./talking.mp4" />`,
      `<Sequence id="main">`,
      `  <Storyline>`,
      `    <Clip ref="talking" range="0s..2s" class="remove-background" />`,
      `  </Storyline>`,
      `</Sequence>`
    ].join("\n")
  });
  const facts: HostFacts = { assets: { talking: { duration: "3s" } } };
  return compile(graph, facts);
}

async function compileBackgroundRemovalClipWithRange(attrs = "") {
  const graph = await loadSource({
    [projectFile(root, "main.vml")]: [
      `<Asset id="talking" file="./talking.mp4" />`,
      `<Sequence id="main">`,
      `  <Storyline>`,
      `    <Clip ref="talking" range="2s..4s" class="remove-background"${attrs} />`,
      `  </Storyline>`,
      `</Sequence>`
    ].join("\n")
  });
  const facts: HostFacts = { assets: { talking: { duration: "5s" } } };
  return compile(graph, facts);
}

async function compileEditClipWithRange(attrs = ` edit="remove the mug"`) {
  const graph = await loadSource({
    [projectFile(root, "main.vml")]: [
      `<Asset id="talking" file="./talking.mp4" />`,
      `<Sequence id="main">`,
      `  <Storyline>`,
      `    <Clip ref="talking" range="2s..4s"${attrs} />`,
      `  </Storyline>`,
      `</Sequence>`
    ].join("\n")
  });
  const facts: HostFacts = { assets: { talking: { duration: "5s" } } };
  return compile(graph, facts);
}

describe("render graph materializations", () => {
  test("records missing background-removal materialization without touching source media", async () => {
    const plan = await compileBackgroundRemovalClip();
    const graph = toRenderGraph(plan);
    const visualLayer = graph.layers.find((layer) => layer.media?.stream === "visual");
    const audioLayer = graph.layers.find((layer) => layer.media?.stream === "audio");

    expect(graph.materializations).toEqual([
      { kind: "background-removal", status: "missing", sourceOperationId: "main:0" }
    ]);
    expect(visualLayer?.media?.assetId).toBe("talking");
    expect(visualLayer?.media?.file).toBe("./talking.mp4");
    expect(audioLayer?.media?.assetId).toBe("talking");
  });

  test("attaches ready background-removal matte while preserving source media", async () => {
    const plan = await compileBackgroundRemovalClipWithRange();
    const missingGraph = toRenderGraph(plan);
    const graph = toRenderGraph(plan, {
      materializations: {
        [materializationLookupKey("talking", "background-removal", { startMs: 2000, endMs: 4000 })]: {
          status: "ready",
          tier: "draft",
          assetId: "talking-mask",
          file: "./renders/talking-mask.mp4",
          rangeMs: { startMs: 1000, endMs: 5000 }
        }
      }
    });
    const visualLayer = graph.layers.find((layer) => layer.media?.stream === "visual");
    const audioLayer = graph.layers.find((layer) => layer.media?.stream === "audio");

    expect(graph.materializations).toEqual([
      {
        kind: "background-removal",
        status: "ready",
        assetId: "talking-mask",
        tier: "draft",
        sourceOperationId: "main:0"
      }
    ]);
    expect(visualLayer?.media?.assetId).toBe("talking");
    expect(visualLayer?.media?.file).toBe("./talking.mp4");
    expect(visualLayer?.matte).toEqual({
      assetId: "talking-mask",
      file: "./renders/talking-mask.mp4",
      mode: "luminance",
      tier: "draft",
      startInSourceFrames: 30,
      startInSourceTime: { num: 1, den: 1 }
    });
    expect(audioLayer?.media?.assetId).toBe("talking");
    expect(audioLayer?.media?.file).toBe("./talking.mp4");
    expect(graph.graphHash).not.toBe(missingGraph.graphHash);
  });

  test("missing state records materialization without attaching a matte", async () => {
    const plan = await compileBackgroundRemovalClipWithRange();
    const graph = toRenderGraph(plan);
    const visualLayer = graph.layers.find((layer) => layer.media?.stream === "visual");

    expect(visualLayer?.matte).toBeUndefined();
    expect(graph.materializations).toEqual([{ kind: "background-removal", status: "missing", sourceOperationId: "main:0" }]);
  });

  test("a ready reverse rendition plays forwards in place of the reversed source, picture and sound", async () => {
    const entry = "/project/main.vml";
    const project = await loadProject(entry, memoryHost({
      [entry]: '<Asset id="take" file="./take.mov" /><Sequence id="main"><Storyline><Clip ref="take" range="2s..4s" playback="reverse" /></Storyline></Sequence>'
    }));
    const plan = compile(project, { assets: { take: { duration: "10s" } } });
    const key = materializationLookupKey("take", "reverse", { startMs: 2000, endMs: 4000 });

    const waiting = toRenderGraph(plan);
    expect(waiting.materializations).toEqual([{ kind: "reverse", status: "missing", sourceOperationId: "main:0" }]);
    expect(waiting.layers.find((layer) => layer.kind === "video")?.media).toMatchObject({ assetId: "take", playbackRate: 1 });

    const file = "media/generated/take.reverse.mp4";
    const graph = toRenderGraph(plan, {
      materializations: { [key]: { status: "ready", tier: "final", assetId: file, file, rangeMs: { startMs: 1000, endMs: 5000 } } }
    });
    for (const kind of ["video", "audio"] as const) {
      const media = graph.layers.find((layer) => layer.kind === kind)?.media;
      // Source second 4 sits at 5 - 4 = 1 in the rendition, and second 2 at 3.
      expect(media).toMatchObject({ assetId: file, file, sourceStartTime: rational(1), trimBefore: 30, trimAfter: 90 });
      expect(media?.timeMap?.segments).toEqual([{ start: rational(0), end: rational(2), sourceStart: rational(1), sourceEnd: rational(3) }]);
    }
  });

  test("a reverse rendition that only overlaps the range, or sits under a matte, is not played", async () => {
    const entry = "/project/main.vml";
    const ready = (stale: boolean) => ({ status: "ready" as const, tier: "final" as const, assetId: "r.mp4", file: "r.mp4", rangeMs: { startMs: 1000, endMs: 5000 }, ...(stale ? { stale: true } : {}) });
    const compileClip = async (attributes: string) => compile(await loadProject(entry, memoryHost({
      [entry]: `<Asset id="take" file="./take.mov" /><Sequence id="main"><Storyline><Clip ref="take" range="2s..4s" playback="reverse" ${attributes}/></Storyline></Sequence>`
    })), { assets: { take: { duration: "10s" } } });
    const key = materializationLookupKey("take", "reverse", { startMs: 2000, endMs: 4000 });

    const overlapping = toRenderGraph(await compileClip(""), { materializations: { [key]: ready(true) } });
    expect(overlapping.layers.find((layer) => layer.kind === "video")?.media?.assetId).toBe("take");

    const matted = toRenderGraph(await compileClip('class="remove-background" '), { materializations: { [key]: ready(false) } });
    expect(matted.layers.find((layer) => layer.kind === "video")?.media?.assetId).toBe("take");
  });

  test("a reversed clip's cut-out or edit is played backwards with it, each from where it ends", async () => {
    const entry = "/project/main.vml";
    const used = { startMs: 2000, endMs: 4000 };
    const state = (name: string, startMs: number, endMs: number) => ({ assetId: name, file: name, rangeMs: { startMs, endMs } });
    const draw = async (attributes: string, key: string) => toRenderGraph(compile(await loadProject(entry, memoryHost({
      [entry]: `<Asset id="take" file="./take.mov" /><Sequence id="main"><Storyline><Clip ref="take" range="2s..4s" playback="reverse" ${attributes}/></Storyline></Sequence>`
    })), { assets: { take: { duration: "10s" } } }), { materializations: {
      [materializationLookupKey("take", "reverse", used)]: { status: "ready", tier: "final", ...state("backwards.mp4", 1000, 5000) },
      [key]: { status: "ready", tier: "final", ...state("made.mp4", 500, 6000), reversed: state("made-backwards.mp4", 1000, 4500) }
    } }).layers.find((layer) => layer.kind === "video");

    const cut = await draw('class="remove-background" ', materializationLookupKey("take", "background-removal", used));
    expect(cut?.media).toMatchObject({ assetId: "backwards.mp4", sourceStartTime: rational(1) });
    // Source second 4 sits at 1 in the picture and at 4.5 - 4 = 0.5 in the cut-out.
    expect(cut?.matte).toMatchObject({ assetId: "made-backwards.mp4", startInSourceTime: rational(1, 2) });

    const edited = await draw('edit="remove the mug" ', materializationLookupKey("take", "edit", used, renditionPromptHash("remove the mug")));
    expect(edited?.media).toMatchObject({ assetId: "made-backwards.mp4", sourceStartTime: rational(1, 2) });
    expect(edited?.matte).toBeUndefined();
  });

  test("a reversed picture and its cut-out that end short of the clip start with the first frame both have", async () => {
    const used = { startMs: 0, endMs: 2000 }, entry = projectFile("/project", "main.vml");
    const state = (name: string, endMs: number) => ({ assetId: name, file: name, rangeMs: { startMs: 0, endMs } });
    const layer = toRenderGraph(compile(await loadProject(entry, memoryHost({
      [entry]: `<Asset id="take" file="./take.mov" /><Sequence id="main" fps="50"><Storyline><Clip ref="take" range="0s..2s" playback="reverse" class="remove-background" /></Storyline></Sequence>`
    })), { assets: { take: { duration: "10s" } } }), { materializations: {
      [materializationLookupKey("take", "reverse", used)]: { status: "ready", tier: "final", ...state("backwards.mp4", 1980) },
      [materializationLookupKey("take", "background-removal", used)]: { status: "ready", tier: "final", ...state("cut.mp4", 1980), reversed: state("cut-backwards.mp4", 1960) }
    } }).layers.find((candidate) => candidate.kind === "video");
    // Source second 1.96 sits a frame into the picture, and at the start of the cut-out.
    expect(layer?.media).toMatchObject({ assetId: "backwards.mp4", trimBefore: 1, sourceStartTime: rational(1, 50) });
    expect(layer?.matte).toMatchObject({ assetId: "cut-backwards.mp4", startInSourceTime: rational(1, 50) });
  });

  test("an edit under a transition starts as far before the cut as the transition does", async () => {
    const entry = projectFile("/project", "main.vml"), used = { startMs: 1500, endMs: 4000 };
    const layer = toRenderGraph(compile(await loadProject(entry, memoryHost({
      [entry]: `<Asset id="take" file="./take.mov" /><Sequence id="main" fps="50"><Storyline><Clip ref="take" range="5s..7s" /><Transition kind="crossfade" duration="1s" /><Clip id="edited" ref="take" range="2s..4s" edit="remove the mug" /></Storyline></Sequence>`
    })), { assets: { take: { duration: "10s" } } }), { materializations: {
      [materializationLookupKey("take", "edit", used, renditionPromptHash("remove the mug"))]: { status: "ready", tier: "final", assetId: "made.mp4", file: "made.mp4", rangeMs: { startMs: 500, endMs: 4000 } }
    } }).layers.find((candidate) => candidate.media?.assetId === "made.mp4");
    if (!layer?.media?.timeMap) throw new Error("Expected the edited picture");
    // Source second 1.5, half a second before the cut, is a second into the made file.
    expect(sourceAt(layer.media.timeMap, rational(0))).toEqual(rational(1));
    expect(layer.media.trimBefore).toBe(50);
  });

  test("substitutes ready edit materializations and remaps visual trims", async () => {
    const plan = await compileEditClipWithRange();
    const promptHash = renditionPromptHash("remove the mug");
    const graph = toRenderGraph(plan, {
      materializations: {
        [materializationLookupKey("talking", "edit", { startMs: 2000, endMs: 4000 }, promptHash)]: {
          status: "ready",
          tier: "final",
          assetId: "talking-edit",
          file: "./renders/talking-edit.mp4",
          rangeMs: { startMs: 1000, endMs: 5000 }
        }
      }
    });
    const visualLayer = graph.layers.find((layer) => layer.media?.stream === "visual");
    const audioLayer = graph.layers.find((layer) => layer.media?.stream === "audio");

    expect(graph.materializations).toEqual([
      {
        kind: "edit",
        status: "ready",
        assetId: "talking-edit",
        tier: "final",
        sourceOperationId: "main:0"
      }
    ]);
    expect(visualLayer?.media).toMatchObject({
      assetId: "talking-edit",
      file: "./renders/talking-edit.mp4",
      sourceStartFrame: 30,
      trimBefore: 30,
      trimAfter: 90
    });
    expect(visualLayer?.matte).toBeUndefined();
    expect(audioLayer?.media?.assetId).toBe("talking");
    expect(audioLayer?.media?.file).toBe("./talking.mp4");
  });

  test("ready edit materializations suppress background-removal mattes on the substituted visual layer", async () => {
    const plan = await compileEditClipWithRange(` class="remove-background" edit="remove the mug"`);
    const promptHash = renditionPromptHash("remove the mug");
    const graph = toRenderGraph(plan, {
      materializations: {
        [materializationLookupKey("talking", "background-removal", { startMs: 2000, endMs: 4000 })]: {
          status: "ready",
          tier: "draft",
          assetId: "talking-mask",
          file: "./renders/talking-mask.mp4",
          rangeMs: { startMs: 1000, endMs: 5000 }
        },
        [materializationLookupKey("talking", "edit", { startMs: 2000, endMs: 4000 }, promptHash)]: {
          status: "ready",
          tier: "final",
          assetId: "talking-edit",
          file: "./renders/talking-edit.mp4",
          rangeMs: { startMs: 1000, endMs: 5000 }
        }
      }
    });
    const visualLayer = graph.layers.find((layer) => layer.media?.stream === "visual");

    expect(graph.materializations).toEqual([
      {
        kind: "background-removal",
        status: "ready",
        assetId: "talking-mask",
        tier: "draft",
        sourceOperationId: "main:0"
      },
      {
        kind: "edit",
        status: "ready",
        assetId: "talking-edit",
        tier: "final",
        sourceOperationId: "main:0"
      }
    ]);
    expect(visualLayer?.media?.assetId).toBe("talking-edit");
    expect(visualLayer?.matte).toBeUndefined();
  });

  test("empty edit prompts do not emit materialization entries", async () => {
    const plan = await compileEditClipWithRange(` edit=""`);
    const graph = toRenderGraph(plan);

    expect(graph.materializations).toEqual([]);
  });

  test("speed and reverse do not change the source-range lookup key", async () => {
    const normalPlan = await compileBackgroundRemovalClipWithRange();
    const speedPlan = await compileBackgroundRemovalClipWithRange(` speed="50%"`);
    const reversePlan = await compileBackgroundRemovalClipWithRange(` playback="reverse"`);
    const normalOperation = normalPlan.sequences[0]?.operations[0];
    const speedOperation = speedPlan.sequences[0]?.operations[0];
    const reverseOperation = reversePlan.sequences[0]?.operations[0];

    expect(normalOperation).toBeDefined();
    expect(speedOperation).toBeDefined();
    expect(reverseOperation).toBeDefined();
    expect(normalOperation?.effects.some((effect) => effect.kind === "speed")).toBe(false);
    expect(speedOperation?.effects.some((effect) => effect.kind === "speed")).toBe(true);
    expect(reverseOperation?.effects.some((effect) => effect.kind === "reverse")).toBe(true);

    const readyState = {
      status: "ready" as const,
      assetId: "talking-mask",
      file: "./renders/talking-mask.mp4",
      rangeMs: { startMs: 1000, endMs: 5000 }
    };
    const normalGraph = toRenderGraph(normalPlan, {
      materializations: {
        [materializationLookupKey("talking", "background-removal", { startMs: 2000, endMs: 4000 })]: readyState
      }
    });
    const speedGraph = toRenderGraph(speedPlan, {
      materializations: {
        [materializationLookupKey("talking", "background-removal", { startMs: 2000, endMs: 4000 })]: readyState
      }
    });
    const reverseGraph = toRenderGraph(reversePlan, {
      materializations: {
        [materializationLookupKey("talking", "background-removal", { startMs: 2000, endMs: 4000 })]: readyState
      }
    });

    expect(normalGraph.layers.find((layer) => layer.media?.stream === "visual")?.matte?.assetId).toBe("talking-mask");
    expect(speedGraph.layers.find((layer) => layer.media?.stream === "visual")?.matte?.assetId).toBe("talking-mask");
    expect(reverseGraph.layers.find((layer) => layer.media?.stream === "visual")?.matte?.assetId).toBe("talking-mask");
  });
});
