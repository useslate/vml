import { describe, expect, test } from "vitest";
import { applySourcePatches, check, compile, exportFcpXml, loadProject, lowerTimelinePatch, rational, sourceAt, toRenderGraph, VmlCompileError, type HostFacts, type TimelinePatch } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const main = projectFile(root, "main.vml");
const child = projectFile(root, "child.vml");
const facts: HostFacts = { assets: { a: { duration: "10s" }, b: { duration: "10s" }, c: { duration: "10s" } } };

async function project(body: string, files: Record<string, string> = {}) {
  return loadProject(main, memoryHost({
    [main]: [`import Child from "./child.vml"`, `<Asset id="a" file="./a.mp4" />`, `<Asset id="b" file="./b.mp4" />`, `<Asset id="c" file="./c.mp4" />`, `<Sequence id="main">${body}</Sequence>`].join("\n"),
    [child]: `<Sequence id="child"><Storyline><Clip ref="c" range="0s..4s" /></Storyline></Sequence>`,
    ...files
  }, root));
}

const adjustment = `<Adjustment id="look" on="base" offset="1s" duration="2s" opacity={0.5}>
  <Effects><Color saturation={0} /></Effects>
  <Mask shape="rectangle" x={0} y={0} width={960} height={1080} />
</Adjustment>`;

describe("<Adjustment>", () => {
  test("parses and compiles as a connected item that stacks above the footage it overlaps and below graphics", async () => {
    const graph = await project(`<Storyline><Clip id="base" ref="a" range="0s..4s" /></Storyline><Clip ref="b" range="0s..2s" on="base" offset="1s" />${adjustment}<Title on="base" offset="1s" duration="2s">Over it</Title>`);
    expect(check(graph, facts)).toEqual([]);
    const operations = compile(graph, facts).sequences[0]?.operations ?? [];
    const look = operations.find((operation) => operation.kind === "adjustment");
    const broll = operations.find((operation) => operation.kind === "clip" && operation.track === "connected");
    const title = operations.find((operation) => operation.kind === "title");
    expect(look).toMatchObject({ track: "connected", start: rational(1), duration: rational(2), semanticId: "look", visual: { opacity: 0.5 } });
    expect(look?.visualEffects?.map((effect) => effect.kind)).toEqual(["color"]);
    expect(look?.masks).toEqual([{ shape: "rectangle", rect: { x: 0, y: 0, width: 960, height: 1080 }, feather: 0, invert: false }]);
    expect(look?.lane).toBeGreaterThan(broll?.lane ?? Infinity);
    expect(title?.lane).toBeGreaterThan(look?.lane ?? Infinity);
  });

  test("pushes a stage onto the footage beneath it while it plays, with its mask as the effect mask and its opacity as the mix", async () => {
    const graph = await project(`<Storyline><Clip id="base" ref="a" range="0s..4s" /><Clip ref="b" range="0s..2s" /></Storyline>${adjustment}`);
    const rendered = toRenderGraph(compile(graph, facts));
    const [base, after] = rendered.layers.filter((layer) => layer.kind === "video");
    const [stage] = base?.stages ?? [];
    expect(base?.stages).toHaveLength(1);
    expect(stage).toMatchObject({
      owner: "main:connected:0",
      mix: 0.5,
      window: { start: rational(0), end: rational(2) },
      effectMask: [{ shape: "rectangle", rect: { x: 0, y: 0, width: 960, height: 1080 } }],
      clock: { sequenceStart: rational(1), localDuration: rational(2) }
    });
    expect(stage?.chain.map((effect) => effect.kind)).toEqual(["color"]);
    // The base starts at 0 and the adjustment at 1s: 1.5s into the base is 0.5s into the adjustment.
    expect(stage && sourceAt(stage.clock.localTimeMap, rational(3, 2))).toEqual(rational(1, 2));
    // Footage that starts after the adjustment ends is left alone; nothing is drawn for the adjustment itself.
    expect(after?.stages).toBeUndefined();
    expect(rendered.layers.some((layer) => layer.sourceOperationId === "main:connected:0")).toBe(false);
  });

  test("processes only what is beneath it in its own sequence, and its cut-outs: never graphics, captions, footage above it, or footage outside it", async () => {
    const graph = await project([
      `<Storyline><Clip id="base" ref="a" range="0s..4s" /><Child id="kid" /></Storyline>`,
      `<Clip ref="b" range="0s..3s" on="base" />`,
      adjustment,
      `<Clip ref="b" range="0s..3s" on="base" class="remove-background" />`,
      `<Title on="base" duration="3s">Over it</Title>`
    ].join("\n"));
    const rendered = toRenderGraph(compile(graph, facts));
    const staged = (predicate: (layer: (typeof rendered.layers)[number]) => boolean) => rendered.layers.filter(predicate).map((layer) => layer.stages?.length ?? 0);
    // The storyline base and the b-roll on the row below it.
    expect(staged((layer) => layer.kind === "video" && layer.source?.assetId === "a")).toEqual([1]);
    const brolls = rendered.layers.filter((layer) => layer.kind === "video" && layer.source?.assetId === "b");
    // The cut-out stands above the title but is footage: it keeps the grade of what it was cut from.
    expect(brolls.map((layer) => [layer.effects.some((effect) => effect.kind === "background-removal"), layer.stages?.length ?? 0]).sort()).toEqual([[false, 1], [true, 1]]);
    // Graphics, and the subcomp that plays after the adjustment, are untouched.
    expect(staged((layer) => layer.kind === "title")).toEqual([0]);
    expect(staged((layer) => layer.kind === "video" && layer.source?.assetId === "c")).toEqual([0]);
  });

  test("an adjustment inside a subcomp processes that subcomp's footage only, inside any group stage it encloses", async () => {
    const graph = await project(`<Storyline><Clip id="base" ref="a" range="0s..2s" /><Child><Effects><Lut file="./warm.cube" /></Effects></Child></Storyline>`, {
      [child]: `<Sequence id="child"><Storyline><Clip id="inside" ref="c" range="0s..4s" /></Storyline><Adjustment on="inside" duration="4s"><Effects><Blur radius={2} /></Effects></Adjustment></Sequence>`
    });
    const rendered = toRenderGraph(compile(graph, facts));
    expect(rendered.layers.find((layer) => layer.kind === "video" && layer.source?.assetId === "a")?.stages).toBeUndefined();
    const inside = rendered.layers.find((layer) => layer.kind === "video" && layer.source?.assetId === "c");
    // The subcomp's own adjustment runs first, then the subcomp's grade around it.
    expect(inside?.stages?.map((stage) => stage.chain[0]?.kind)).toEqual(["blur", "lut"]);
  });

  test("a cut-out inside a subcomp takes the subcomp's adjustment, not one in the parent above the subcomp's footage", async () => {
    const graph = await project(`<Storyline><Child id="kid" /></Storyline><Clip ref="b" range="0s..4s" on="kid" /><Adjustment on="kid"><Effects><Blur radius={2} /></Effects></Adjustment>`, {
      [child]: `<Sequence id="child"><Storyline><Clip id="inside" ref="c" range="0s..4s" /></Storyline><Adjustment><Effects><Color saturation={0} /></Effects></Adjustment><Title on="inside" duration="4s">Behind</Title><Clip ref="c" range="0s..4s" on="inside" class="remove-background" /></Sequence>`
    });
    const rendered = toRenderGraph(compile(graph, facts));
    const chains = (layer: (typeof rendered.layers)[number] | undefined) => layer?.stages?.map((stage) => stage.chain[0]?.kind);
    const inside = rendered.layers.filter((layer) => layer.kind === "video" && layer.source?.assetId === "c");
    // Both the subcomp's footage and its cut-out take its grade, then the parent's blur, which sits above the whole subcomp.
    expect(inside.map(chains)).toEqual([["color", "blur"], ["color", "blur"]]);
    expect(chains(rendered.layers.find((layer) => layer.kind === "title"))).toBeUndefined();
  });

  test("with no on it spans its sequence and follows the cut; an offset or duration still applies", async () => {
    const whole = await project(`<Storyline><Clip ref="a" range="0s..4s" /><Clip ref="b" range="0s..3s" /></Storyline><Adjustment id="grade"><Effects><Color saturation={0} /></Effects></Adjustment>`);
    expect(check(whole, facts)).toEqual([]);
    const plan = compile(whole, facts);
    expect(plan.sequences[0]?.duration).toEqual(rational(7));
    expect(plan.sequences[0]?.operations.find((operation) => operation.kind === "adjustment")).toMatchObject({ start: rational(0), duration: rational(7), semanticId: "grade" });
    expect(toRenderGraph(plan).layers.filter((layer) => layer.kind === "video").map((layer) => layer.stages?.length)).toEqual([1, 1]);

    const later = compile(await project(`<Storyline><Clip ref="a" range="0s..4s" /><Clip ref="b" range="0s..3s" /></Storyline><Adjustment offset="5s"><Effects><Color /></Effects></Adjustment><Adjustment duration="2s"><Effects><Color /></Effects></Adjustment>`), facts);
    expect(later.sequences[0]?.operations.filter((operation) => operation.kind === "adjustment").map((operation) => [operation.start, operation.duration])).toEqual([[rational(5), rational(2)], [rational(0), rational(2)]]);
  });

  test("keyframes on its opacity become the stage's mix on its own clock; its effects and mask keep theirs", async () => {
    const graph = await project(`<Storyline><Clip id="base" ref="a" range="0s..4s" /></Storyline><Adjustment on="base" offset="1s" duration="2s">
      <Effects><Color exposure={0}><Animate property="exposure"><Keyframe at="start" value={0} /><Keyframe at="end" value={1} /></Animate></Color></Effects>
      <Animate property="opacity"><Keyframe at="0s" value={0} /><Keyframe at="2s" value={1} /></Animate>
    </Adjustment>`);
    const [stage] = toRenderGraph(compile(graph, facts)).layers.find((layer) => layer.kind === "video")?.stages ?? [];
    expect(stage?.mix).toBe(1);
    expect(stage?.mixAnimations?.map((animation) => [animation.property, animation.domain, animation.keys.length])).toEqual([["mix", "local", 2]]);
    expect(stage?.chain[0]?.animations?.[0]?.property).toBe("exposure");
  });

  test("refuses placement intent it has no picture for, source-domain keyframes, and the storyline", async () => {
    const refused = check(await project(`<Storyline><Clip id="base" ref="a" range="0s..4s" /></Storyline><Adjustment on="base" region="left" blend="screen"><Transform x={0.1} /></Adjustment>`), facts);
    expect(refused.find((diagnostic) => diagnostic.code === "VML_ADJUSTMENT")?.message).toBe("An Adjustment takes on, offset, duration, opacity, Effects, Mask and Animate, not region, blend, <Transform>.");
    expect(check(await project(`<Storyline><Clip id="base" ref="a" range="0s..4s" /><Adjustment duration="1s" /></Storyline>`), facts).map((diagnostic) => diagnostic.code)).toContain("VML_STORYLINE_CHILD");
    const sourceKeyed = await project(`<Storyline><Clip id="base" ref="a" range="0s..4s" /></Storyline><Adjustment on="base"><Effects><Color /></Effects><Animate property="opacity" domain="source"><Keyframe at="0s" value={0} /><Keyframe at="1s" value={1} /></Animate></Adjustment>`);
    const codes = (() => {
      try {
        compile(sourceKeyed, facts);
        return [];
      } catch (thrown) {
        if (thrown instanceof VmlCompileError) return thrown.diagnostics.map((diagnostic) => diagnostic.code);
        throw thrown;
      }
    })();
    expect(codes).toContain("VML_ANIMATION_SOURCE_CLOCK");
  });

  test("native export reports it rather than dropping it silently", async () => {
    const graph = await project(`<Storyline><Clip id="base" ref="a" range="0s..4s" /></Storyline>${adjustment}`);
    const unsupported = exportFcpXml(compile(graph, facts), { assetSrc: { a: "file:///a.mp4", b: "file:///b.mp4", c: "file:///c.mp4" } }).unsupported.join(" ");
    expect(unsupported).toMatch(/is an adjustment layer, which native export does not support yet; it was left out/);
  });

  test("trims, splits and moves like a connected clip, keyframes included", async () => {
    const body = `<Storyline><Clip id="base" ref="a" range="0s..4s" /></Storyline><Adjustment uid="adj" on="base" offset="1s" duration="2s"><Effects><Color saturation={0} /></Effects><Animate property="opacity"><Keyframe at="0s" value={0} /><Keyframe at="2s" value={1} /></Animate></Adjustment>`;
    const edit = async (patchFor: (operationId: string) => TimelinePatch) => {
      const graph = await project(body);
      const plan = compile(graph, facts);
      const operationId = plan.sequences[0]?.operations.find((operation) => operation.kind === "adjustment")?.id ?? "";
      const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, patchFor(operationId), facts));
      expect(result.diagnostics).toEqual([]);
      const text = result.files[main] ?? "";
      const next = await loadProject(main, memoryHost({ [main]: text, [child]: `<Sequence id="child"><Storyline><Clip ref="c" range="0s..4s" /></Storyline></Sequence>` }, root));
      return compile(next, facts).sequences[0]?.operations.filter((operation) => operation.kind === "adjustment").map((operation) => ({
        start: operation.start,
        duration: operation.duration,
        keys: operation.animations?.[0]?.keys.map((key) => key.value)
      }));
    };
    expect(await edit((operationId) => ({ kind: "trimItem", sequenceId: "main", operationId, edge: "end", frame: 60 }))).toEqual([{ start: rational(1), duration: rational(1), keys: [0, 0.5] }]);
    expect(await edit((operationId) => ({ kind: "trimItem", sequenceId: "main", operationId, edge: "start", frame: 60 }))).toEqual([{ start: rational(2), duration: rational(1), keys: [0.5, 1] }]);
    expect((await edit((operationId) => ({ kind: "splitItem", sequenceId: "main", operationId, frame: 60 })))?.map((piece) => [piece.start, piece.duration])).toEqual([[rational(1), rational(1)], [rational(2), rational(1)]]);
    expect((await edit((operationId) => ({ kind: "moveItem", sequenceId: "main", operationId, frame: 45 })))?.map((piece) => piece.start)).toEqual([rational(3, 2)]);
  });

  test("a trim or split keeps the keyframes inside its effects and masks where they play, for adjustments and clips alike", async () => {
    const nested = `<Effects><Color exposure={0}><Animate property="exposure"><Keyframe at="0s" value={0} /><Keyframe at="4s" value={2} /></Animate></Color></Effects>
      <Mask shape="rectangle" x={0} y={0} width={100} height={100}><Animate property="x"><Keyframe at="0s" value={0} /><Keyframe at="4s" value={100} /></Animate></Mask>`;
    const curves = async (item: string, kind: "adjustment" | "clip", patchFor: (operationId: string) => TimelinePatch) => {
      const graph = await project(`<Storyline><Clip id="base" ref="a" range="0s..4s" /></Storyline>${item}`);
      const plan = compile(graph, facts);
      const operationId = plan.sequences[0]?.operations.find((operation) => operation.kind === kind && operation.track === "connected")?.id ?? "";
      const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, patchFor(operationId), facts));
      expect(result.diagnostics).toEqual([]);
      const next = await loadProject(main, memoryHost({ [main]: result.files[main] ?? "", [child]: `<Sequence id="child"><Storyline><Clip ref="c" range="0s..4s" /></Storyline></Sequence>` }, root));
      return compile(next, facts).sequences[0]?.operations.filter((operation) => operation.kind === kind && operation.track === "connected").map((operation) => ({
        start: operation.start,
        exposure: operation.visualEffects?.[0]?.animations?.[0]?.keys.map((key) => [key.at, key.value]),
        maskX: operation.masks?.[0]?.animations?.[0]?.keys.map((key) => [key.at, key.value])
      }));
    };
    for (const [kind, item] of [
      ["adjustment", `<Adjustment on="base" duration="4s">${nested}</Adjustment>`],
      ["clip", `<Clip ref="b" range="0s..4s" on="base">${nested}</Clip>`]
    ] as const) {
      // Timeline 3s is exposure 1.5 and mask x 75 before the edit; it stays so after.
      expect(await curves(item, kind, (operationId) => ({ kind: "trimItem", sequenceId: "main", operationId, edge: "start", frame: 60 }))).toEqual([
        { start: rational(2), exposure: [[rational(0), 1], [rational(2), 2]], maskX: [[rational(0), 50], [rational(2), 100]] }
      ]);
      expect(await curves(item, kind, (operationId) => ({ kind: "splitItem", sequenceId: "main", operationId, frame: 60 }))).toEqual([
        { start: rational(0), exposure: [[rational(0), 0], [rational(2), 1]], maskX: [[rational(0), 0], [rational(2), 50]] },
        { start: rational(2), exposure: [[rational(0), 1], [rational(2), 2]], maskX: [[rational(0), 50], [rational(2), 100]] }
      ]);
    }
  });
});
