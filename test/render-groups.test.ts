import { describe, expect, test } from "vitest";
import { check, compile, exportFcpXml, loadProject, rational, sourceAt, toRenderGraph, VmlCompileError, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const main = projectFile(root, "main.vml");
const child = projectFile(root, "child.vml");
const inner = projectFile(root, "inner.vml");
const transcript = projectFile(root, "talk.vmlt");

const facts: HostFacts = {
  assets: { a: { duration: "10s" }, b: { duration: "10s" }, talk: { duration: "10s" } },
  transcripts: {
    [transcript]: {
      words: [
        { text: "hello", start: rational(0), end: rational(1, 2) },
        { text: "world", start: rational(1, 2), end: rational(1) }
      ]
    }
  }
};

async function project(files: Record<string, string>) {
  return loadProject(main, memoryHost({ [transcript]: `<Segment id="hook">hello world</Segment>`, ...files }, root));
}

const childWithFootage = [
  `<Asset id="a" file="./a.mp4" />`,
  `<Asset id="b" file="./b.mp4" />`,
  `<Sequence id="child">`,
  `  <Storyline>`,
  `    <Clip id="base" ref="a" range="0s..2s" opacity={0.8} />`,
  `  </Storyline>`,
  `  <Clip ref="b" range="0s..1s" on="base" region="pip-top-right" />`,
  `</Sequence>`
].join("\n");

describe("subcomp groups", () => {
  test("a subcomp instance is one group: its opacity, blend, transform, keyframes and mask act on the group, not on each layer", async () => {
    const graph = await project({
      [main]: [
        `import Child from "./child.vml"`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Child opacity={0.5} blend="screen">`,
        `      <Transform x={0.1} scale={0.8} />`,
        `      <Animate property="opacity"><Keyframe at="start" value={0} /><Keyframe at="1s" value={0.5} /></Animate>`,
        `      <Mask shape="ellipse" x={0} y={0} width={960} height={1080} feather={10} />`,
        `    </Child>`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [child]: childWithFootage
    });
    expect(check(graph, facts)).toEqual([]);
    const rendered = toRenderGraph(compile(graph, facts));
    const [group] = rendered.groups;
    expect(rendered.groups).toHaveLength(1);
    expect(group).toMatchObject({
      sequenceId: "main",
      refSequenceId: "child",
      groupPath: [],
      visual: { opacity: 0.5, blendMode: "screen", transform: { x: 0.1, scale: 0.8 } },
      masks: [{ shape: "ellipse", feather: 10 }],
      timeline: { startFrame: 0, durationInFrames: 60 }
    });
    expect(group?.visual.animations?.map((animation) => animation.property)).toEqual(["opacity"]);
    const videos = rendered.layers.filter((layer) => layer.kind === "video");
    expect(videos).toHaveLength(2);
    for (const layer of videos) {
      expect(layer.groupPath).toEqual([group?.id]);
      // Nothing of the group's is folded into its layers.
      expect(layer.visual?.blendMode).toBe("normal");
      expect(layer.visual?.transform).toBeUndefined();
      expect(layer.masks).toBeUndefined();
    }
    expect(videos.map((layer) => layer.visual?.opacity).sort()).toEqual([0.8, 1]);
  });

  test("subcomps nested in subcomps list their groups outermost first and their layers name every enclosing group", async () => {
    const graph = await project({
      [main]: [`import Child from "./child.vml"`, `<Sequence id="main"><Storyline><Child opacity={0.5} /></Storyline></Sequence>`].join("\n"),
      [child]: [`import Inner from "./inner.vml"`, `<Sequence id="child"><Storyline><Inner opacity={0.25} /></Storyline></Sequence>`].join("\n"),
      [inner]: [`<Asset id="a" file="./a.mp4" />`, `<Sequence id="inner"><Storyline><Clip ref="a" range="0s..2s" /></Storyline></Sequence>`].join("\n")
    });
    const rendered = toRenderGraph(compile(graph, facts));
    expect(rendered.groups.map((group) => [group.refSequenceId, group.groupPath.length, group.visual.opacity])).toEqual([["child", 0, 0.5], ["inner", 1, 0.25]]);
    const [outer, nested] = rendered.groups;
    expect(nested?.groupPath).toEqual([outer?.id]);
    const video = rendered.layers.find((layer) => layer.kind === "video");
    expect(video?.groupPath).toEqual([outer?.id, nested?.id]);
    expect(video?.visual?.opacity).toBe(1);
  });

  test("a group under a trimmed, faster placement plays where the placement plays it, on its own clock", async () => {
    const graph = await project({
      [main]: [`import Child from "./child.vml"`, `<Sequence id="main"><Storyline><Child range="1s..5s" speed="2x" /></Storyline></Sequence>`].join("\n"),
      [child]: [`import Inner from "./inner.vml"`, `<Asset id="b" file="./b.mp4" />`, `<Sequence id="child"><Storyline><Clip ref="b" range="0s..2s" /><Inner><Animate property="opacity"><Keyframe at="start" value={0} /><Keyframe at="end" value={1} /></Animate></Inner></Storyline></Sequence>`].join("\n"),
      [inner]: [`<Asset id="a" file="./a.mp4" />`, `<Sequence id="inner"><Storyline><Clip ref="a" range="0s..4s" /></Storyline></Sequence>`].join("\n")
    });
    const rendered = toRenderGraph(compile(graph, facts));
    const nested = rendered.groups.find((group) => group.refSequenceId === "inner");
    // The inner subcomp plays child 2s..6s; the placement plays child 1s..5s at twice the speed.
    expect(nested?.timeline.startTime).toEqual(rational(1, 2));
    expect(nested?.timeline.duration).toEqual(rational(3, 2));
    const clock = nested?.animationContext.localTimeMap;
    expect(clock && sourceAt(clock, rational(0))).toEqual(rational(0));
    expect(clock && sourceAt(clock, rational(3, 2))).toEqual(rational(3));
  });

  test("captions said inside a subcomp stay in the root caption band, outside every group", async () => {
    const graph = await project({
      [main]: [
        `import Child from "./child.vml"`,
        `<Asset id="b" file="./b.mp4" />`,
        `<Sequence id="main">`,
        `  <Captions component="captions" />`,
        `  <Storyline><Child id="talking" opacity={0.5}><Mask shape="rectangle" x={0} y={0} width={10} height={10} /></Child></Storyline>`,
        `  <Clip ref="b" range="0s..1s" on="talking" />`,
        `</Sequence>`
      ].join("\n"),
      [child]: [
        `import Talk from "./talk.vmlt"`,
        `<Asset id="talk" file="./talk.mov" transcript="./talk.vmlt" />`,
        `<Sequence id="child"><Storyline><Transcript ref={Talk} /></Storyline></Sequence>`
      ].join("\n")
    });
    expect(check(graph, facts)).toEqual([]);
    const rendered = toRenderGraph(compile(graph, facts));
    const captions = rendered.layers.filter((layer) => layer.kind === "caption");
    const overlay = rendered.layers.find((layer) => layer.kind === "video" && layer.source?.assetId === "b");
    expect(captions.length).toBeGreaterThan(0);
    for (const caption of captions) {
      expect(caption.groupPath).toBeUndefined();
      expect(caption.timeline.zIndex).toBe(Number.MAX_SAFE_INTEGER);
      expect(caption.timeline.zIndex).toBeGreaterThan(overlay?.timeline.zIndex ?? Number.MAX_SAFE_INTEGER);
    }
    expect(rendered.layers.at(-1)?.kind).toBe("caption");
    // Sound has no picture and joins no group.
    expect(rendered.layers.filter((layer) => layer.kind === "audio").every((layer) => layer.groupPath === undefined)).toBe(true);
  });
});

describe("scoped effect stages (D1)", () => {
  test("a subcomp's effects run on each footage layer inside it after the layer's own chain, on the instance's clock", async () => {
    const graph = await project({
      [main]: [
        `import Child from "./child.vml"`,
        `<Asset id="b" file="./b.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline><Clip ref="b" range="0s..3s" /><Child><Effects><Color exposure={0.5} /><Lut file="./warm.cube" intensity={0.6} /></Effects></Child></Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [child]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="child"><Storyline><Clip ref="a" range="0s..2s"><Effects><Blur radius={2} /></Effects></Clip><Clip ref="a" range="4s..6s" /></Storyline></Sequence>`
      ].join("\n")
    });
    expect(check(graph, facts)).toEqual([]);
    const rendered = toRenderGraph(compile(graph, facts));
    const [group] = rendered.groups;
    const inside = rendered.layers.filter((layer) => layer.kind === "video" && layer.groupPath !== undefined).sort((left, right) => left.timeline.startFrame - right.timeline.startFrame);
    expect(inside).toHaveLength(2);
    for (const [index, layer] of inside.entries()) {
      expect(layer.stages).toHaveLength(1);
      const [stage] = layer.stages ?? [];
      expect(stage).toMatchObject({ owner: group?.id, mix: 1, window: { start: rational(0), end: rational(4) } });
      expect(stage?.chain.map((effect) => effect.kind)).toEqual(["color", "lut"]);
      expect(stage?.clock.sequenceStart).toEqual(rational(3));
      expect(stage?.clock.localDuration).toEqual(rational(4));
      // Time since the layer's start on the root clock lands on the instance's local clock.
      expect(stage && sourceAt(stage.clock.localTimeMap, rational(1, 2))).toEqual(rational(index * 4 + 1, 2));
    }
    // The layer keeps its own chain; the stage follows it.
    expect(inside[0]?.visualEffects?.map((effect) => effect.kind)).toEqual(["blur"]);
    // Footage outside the subcomp is not graded.
    expect(rendered.layers.find((layer) => layer.kind === "video" && layer.groupPath === undefined)?.stages).toBeUndefined();
  });

  test("an inner subcomp's stage runs before an enclosing one's, each on its own owner's clock", async () => {
    const graph = await project({
      [main]: [`import Child from "./child.vml"`, `<Sequence id="main"><Storyline><Child range="1s..3s" speed="2x"><Effects><Color saturation={0} /></Effects></Child></Storyline></Sequence>`].join("\n"),
      [child]: [`import Inner from "./inner.vml"`, `<Sequence id="child"><Storyline><Inner><Effects><Lut file="./warm.cube" /></Effects></Inner></Storyline></Sequence>`].join("\n"),
      [inner]: [`<Asset id="a" file="./a.mp4" />`, `<Sequence id="inner"><Storyline><Clip ref="a" range="0s..4s" /></Storyline></Sequence>`].join("\n")
    });
    expect(check(graph, facts)).toEqual([]);
    const rendered = toRenderGraph(compile(graph, facts));
    const [outer, nested] = rendered.groups;
    const video = rendered.layers.find((layer) => layer.kind === "video");
    expect(video?.stages?.map((stage) => [stage.owner, stage.chain[0]?.kind])).toEqual([[nested?.id, "lut"], [outer?.id, "color"]]);
    const [innerStage, outerStage] = video?.stages ?? [];
    // The placement plays child 1s..3s at twice the speed: one root second is two of the child's.
    expect(innerStage && sourceAt(innerStage.clock.localTimeMap, rational(0))).toEqual(rational(1));
    expect(innerStage && sourceAt(innerStage.clock.localTimeMap, rational(1, 2))).toEqual(rational(2));
    expect(outerStage && sourceAt(outerStage.clock.localTimeMap, rational(1, 2))).toEqual(rational(1, 2));
    expect(outerStage?.window).toEqual({ start: rational(0), end: rational(1) });
  });

  test("lut= on a subcomp grades it instead of being dropped", async () => {
    const graph = await project({
      [main]: [`import Child from "./child.vml"`, `<Sequence id="main"><Storyline><Child lut="./warm.cube" /></Storyline></Sequence>`].join("\n"),
      [child]: childWithFootage
    });
    const rendered = toRenderGraph(compile(graph, facts));
    for (const layer of rendered.layers.filter((candidate) => candidate.kind === "video")) {
      expect(layer.stages?.[0]?.chain).toEqual([{ kind: "lut", file: "./warm.cube", intensity: 1 }]);
      expect(layer.visual?.lut).toBeUndefined();
    }
  });
});

describe("graphics restriction", () => {
  const diagnosticsFor = async (childSource: string, placement = `<Child><Effects><Color exposure={1} /></Effects></Child>`) => {
    const graph = await project({
      [main]: [`import Child from "./child.vml"`, `<Sequence id="main"><Storyline>${placement}</Storyline></Sequence>`].join("\n"),
      [child]: childSource,
      [inner]: [`<Sequence id="inner"><Storyline><Text duration="1s">Inner words</Text></Storyline></Sequence>`].join("\n")
    });
    // Whether a subcomp holds graphics is known once its sequence is compiled.
    try {
      compile(graph, facts);
      return check(graph, facts);
    } catch (thrown) {
      if (thrown instanceof VmlCompileError) return thrown.diagnostics;
      throw thrown;
    }
  };

  test("a subcomp with pixel effects that holds graphics is refused with a clear reason", async () => {
    const diagnostics = await diagnosticsFor([`<Asset id="a" file="./a.mp4" />`, `<Sequence id="child"><Storyline><Clip id="base" ref="a" range="0s..2s" /></Storyline><Text on="base" duration="1s">Title</Text></Sequence>`].join("\n"));
    const refused = diagnostics.find((diagnostic) => diagnostic.code === "VML_GROUP_EFFECT_GRAPHICS");
    expect(refused?.severity).toBe("error");
    expect(refused?.message).toBe('<Child> has pixel effects, but its subcomp "child" holds a text. Effects on a subcomp grade the footage inside it and cannot reach graphics: move the graphics out of the subcomp, or put the effects on its clips.');
  });

  test("graphics are found through every subcomp inside it", async () => {
    const diagnostics = await diagnosticsFor([`import Inner from "./inner.vml"`, `<Sequence id="child"><Storyline><Inner /></Storyline></Sequence>`].join("\n"));
    expect(diagnostics.find((diagnostic) => diagnostic.code === "VML_GROUP_EFFECT_GRAPHICS")?.message).toContain('its subcomp "inner" holds a text');
  });

  test("a mask, opacity or transform alone acts on the whole picture and allows graphics; captions are never graded", async () => {
    const withText = [`<Asset id="a" file="./a.mp4" />`, `<Sequence id="child"><Storyline><Clip id="base" ref="a" range="0s..2s" /></Storyline><Text on="base" duration="1s">Title</Text></Sequence>`].join("\n");
    expect(await diagnosticsFor(withText, `<Child opacity={0.5}><Transform x={0.1} /><Mask shape="ellipse" x={0} y={0} width={10} height={10} /></Child>`)).toEqual([]);
    const captioned = [`import Talk from "./talk.vmlt"`, `<Asset id="talk" file="./talk.mov" transcript="./talk.vmlt" />`, `<Sequence id="child"><Captions component="captions" /><Storyline><Transcript ref={Talk} /></Storyline></Sequence>`].join("\n");
    expect(await diagnosticsFor(captioned)).toEqual([]);
  });
});

describe("native export of subcomp intent", () => {
  test("subcomp effects, masks and trims are reported rather than silently dropped", async () => {
    const graph = await project({
      [main]: [`import Child from "./child.vml"`, `<Sequence id="main"><Storyline><Child range="0s..1s"><Effects><Color exposure={1} /></Effects><Mask shape="ellipse" x={0} y={0} width={10} height={10} /></Child></Storyline></Sequence>`].join("\n"),
      [child]: childWithFootage
    });
    const unsupported = exportFcpXml(compile(graph, facts), { assetSrc: { a: "file:///a.mp4", b: "file:///b.mp4" } }).unsupported.join(" ");
    expect(unsupported).toMatch(/subcomp effects, subcomp masks/);
    expect(unsupported).toMatch(/trims its subcomp, which native export does not support yet/);
  });
});

describe("subcomp animation clocks", () => {
  const compileErrors = async (placement: string) => {
    const graph = await project({
      [main]: [`import Child from "./child.vml"`, `<Sequence id="main"><Storyline>${placement}</Storyline></Sequence>`].join("\n"),
      [child]: [`<Asset id="a" file="./a.mp4" />`, `<Sequence id="child"><Storyline><Clip ref="a" range="0s..4s" /></Storyline></Sequence>`].join("\n")
    });
    try {
      compile(graph, facts);
      return [];
    } catch (thrown) {
      if (thrown instanceof VmlCompileError) return thrown.diagnostics.filter((diagnostic) => diagnostic.code === "VML_ANIMATION_SOURCE_CLOCK");
      throw thrown;
    }
  };
  const sourceKeys = `<Animate property="opacity" domain="source"><Keyframe at="0s" value={0} /><Keyframe at="2s" value={1} /></Animate>`;

  test("a source-domain animation on a subcomp, its effects or its masks is refused when it compiles, not when it renders", async () => {
    const onInstance = await compileErrors(`<Child range="1s..3s">${sourceKeys}</Child>`);
    expect(onInstance.map((diagnostic) => diagnostic.message)).toEqual(["A subcomp has no source media clock: animate it, its effects and its masks on the local or sequence domain."]);
    expect(await compileErrors(`<Child><Effects><Color exposure={0}><Animate property="exposure" domain="source"><Keyframe at="0s" value={0} /><Keyframe at="1s" value={1} /></Animate></Color></Effects></Child>`)).toHaveLength(1);
    expect(await compileErrors(`<Child><Mask shape="rectangle" x={0} y={0} width={10} height={10}><Animate property="x" domain="source"><Keyframe at="0s" value={0} /><Keyframe at="1s" value={5} /></Animate></Mask></Child>`)).toHaveLength(1);
    expect(await compileErrors(`<Child range="1s..3s"><Animate property="opacity"><Keyframe at="0s" value={0} /><Keyframe at="2s" value={1} /></Animate></Child>`)).toEqual([]);
  });
});
