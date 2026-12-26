import { describe, expect, test } from "vitest";
import {
  check,
  compile,
  exportFcpXml,
  exportVideoJson,
  loadProject,
  parseObjectPosition,
  rational,
  toRenderGraph,
  type HostFacts,
  type RenderRect
} from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

async function loadSource(files: Record<string, string>, entryName = "main.vml") {
  const entry = projectFile(root, entryName);
  return loadProject(entry, memoryHost(files, root));
}

function expectRect(actual: RenderRect | undefined, expected: RenderRect) {
  expect(actual?.x).toBeCloseTo(expected.x);
  expect(actual?.y).toBeCloseTo(expected.y);
  expect(actual?.width).toBeCloseTo(expected.width);
  expect(actual?.height).toBeCloseTo(expected.height);
}

describe("visual placement", () => {
  test("compiles authored clip visual attrs into render placement", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="0s..2s" region="right" fit="contain" opacity={0.75} blend="screen" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { a: { duration: "3s" } } };
    const plan = compile(graph, facts);
    const operation = plan.sequences[0]?.operations[0];

    expect(check(graph, facts)).toEqual([]);
    expect(operation?.visual).toEqual({ region: "right", fit: "contain", opacity: 0.75, blendMode: "screen" });

    const layer = toRenderGraph(plan).layers.find((candidate) => candidate.kind === "video");
    expect(layer?.visual?.objectFit).toBe("contain");
    expect(layer?.visual?.opacity).toBe(0.75);
    expect(layer?.visual?.blendMode).toBe("screen");
    expectRect(layer?.visual?.placement?.rect, { x: 0.5, y: 0, width: 0.5, height: 1 });
  });

  test("applies Segment visual attrs to transcript-backed A-roll clips", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadSource({
      [entry]: [
        `import Interview from "./interview.vmlt"`,
        `<Asset id="aroll" file="./aroll.mp4" transcript="./interview.vmlt" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Transcript ref={Interview} />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [transcript]: `<Segment id="hook" region="left" fit="contain" opacity={0.8}>hello world</Segment>`
    });
    const facts: HostFacts = {
      assets: { aroll: { duration: "4s" } },
      transcripts: {
        interview: {
          words: [
            { text: "hello", start: rational(0), end: rational(1) },
            { text: "world", start: rational(1), end: rational(2) }
          ]
        }
      }
    };
    const plan = compile(graph, facts);
    const operation = plan.sequences[0]?.operations[0];

    expect(operation?.visual).toEqual({ region: "left", fit: "contain", opacity: 0.8 });

    const layer = toRenderGraph(plan).layers.find((candidate) => candidate.kind === "video");
    expect(layer?.visual?.objectFit).toBe("contain");
    expect(layer?.visual?.opacity).toBe(0.8);
    expectRect(layer?.visual?.placement?.rect, { x: 0, y: 0, width: 0.5, height: 1 });
  });

  test("connected clips blend normally with or without explicit placement", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Asset id="b" file="./b.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip id="base" ref="a" range="0s..2s" />`,
        `  </Storyline>`,
        `  <Clip ref="b" range="0s..1s" on="base" />`,
        `  <Clip ref="b" range="1s..2s" on="base" offset="1s" region="full" />`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { a: { duration: "4s" }, b: { duration: "4s" } } };
    const layers = toRenderGraph(compile(graph, facts)).layers.filter((layer) => layer.kind === "video");
    const legacy = layers.find((layer) => layer.sourceOperationId === "main:connected:0");
    const placed = layers.find((layer) => layer.sourceOperationId === "main:connected:1");

    expect(legacy?.visual?.blendMode).toBe("normal");
    expect(legacy?.visual?.placement).toBeUndefined();
    expect(placed?.visual?.blendMode).toBe("normal");
    expectRect(placed?.visual?.placement?.rect, { x: 0, y: 0, width: 1, height: 1 });
  });

  test("derives rows from overlap: overlapping clips stack upward and a clear clip drops to the first row", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="base" file="./base.mp4" />`,
        `<Asset id="shot" file="./shot.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline><Clip id="hook" ref="base" range="0s..6s" /></Storyline>`,
        `  <Clip ref="shot" range="0s..2s" on="hook" />`,
        `  <Clip ref="shot" range="0s..2s" on="hook" offset="1s" />`,
        `  <Clip ref="shot" range="0s..2s" on="hook" offset="4s" />`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { base: { duration: "6s" }, shot: { duration: "2s" } } };
    const plan = compile(graph, facts);
    const connected = plan.sequences[0]?.operations.filter((operation) => operation.track === "connected") ?? [];
    expect(connected.map((operation) => operation.lane)).toEqual([1, 2, 1]);
    const layers = toRenderGraph(plan).layers
      .filter((layer) => layer.sourceOperationId.includes(":connected:"))
      .sort((left, right) => left.sourceOperationId.localeCompare(right.sourceOperationId));
    expect(layers.map((layer) => layer.timeline.lane)).toEqual([1, 2, 1]);
  });

  test("shots that meet within a frame share a row", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="base" file="./base.mp4" />`,
        `<Asset id="shot" file="./shot.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline><Clip id="hook" ref="base" range="0s..6s" /></Storyline>`,
        `  <Clip ref="shot" range="0s..2.001s" on="hook" />`,
        `  <Clip ref="shot" range="0s..2s" on="hook" offset="2s" />`,
        `</Sequence>`
      ].join("\n")
    });
    const plan = compile(graph, { assets: { base: { duration: "6s" }, shot: { duration: "3s" } } });
    const connected = plan.sequences[0]?.operations.filter((operation) => operation.track === "connected") ?? [];
    expect(connected.map((operation) => operation.lane)).toEqual([1, 1]);
  });

  test("a cut-out subject stands in front of the text set behind it", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="take" file="./take.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline><Clip id="hook" ref="take" range="0s..3s" /></Storyline>`,
        `  <Clip ref="take" range="0s..3s" on="hook" class="remove-background" />`,
        `  <Text on="hook" duration="3s">STOPPED</Text>`,
        `</Sequence>`
      ].join("\n")
    });
    const plan = compile(graph, { assets: { take: { duration: "3s" } } });
    const connected = plan.sequences[0]?.operations.filter((operation) => operation.track === "connected") ?? [];
    const text = connected.find((operation) => operation.kind === "text");
    const cutout = connected.find((operation) => operation.kind === "clip");
    expect(text?.lane).toBe(1);
    expect(cutout?.lane).toBe(2);
  });

  test("keeps legacy graphics above video when implicit lanes are derived", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="base" file="./base.mp4" />`,
        `<Asset id="video" file="./video.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline><Clip id="hook" ref="base" range="0s..3s" /></Storyline>`,
        `  <Text on="hook" offset="0.5s" duration="1s">Card</Text>`,
        `  <Clip ref="video" range="0s..2s" on="hook" offset="1s" />`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { base: { duration: "3s" }, video: { duration: "2s" } } };
    const plan = compile(graph, facts);
    const sequence = plan.sequences[0];
    const graphics = sequence?.operations.find((operation) => operation.kind === "text");
    const video = sequence?.operations.find((operation) => operation.kind === "clip" && operation.track === "connected");
    expect(graphics?.lane).toBeGreaterThan(video?.lane ?? 0);

    const layers = toRenderGraph(plan).layers.filter((layer) => layer.sourceOperationId.includes(":connected:"));
    const graphicLayer = layers.find((layer) => layer.kind === "text");
    const videoLayer = layers.find((layer) => layer.kind === "video");
    expect(graphicLayer?.timeline.zIndex).toBeGreaterThan(videoLayer?.timeline.zIndex ?? 0);
  });

  test("stacks what plays at the same time by stackOrder before start, graphics still over footage", async () => {
    const entry = projectFile(root, "main.vml");
    const compiled = async (order: string) => compile(await loadSource({
      [entry]: [
        `<Asset id="base" file="./base.mp4" />`,
        `<Asset id="video" file="./video.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline><Clip id="hook" ref="base" range="0s..3s" /></Storyline>`,
        `  <Clip ref="video" range="0s..2s" on="hook" />`,
        `  <Text id="first" on="hook" duration="2s">First</Text>`,
        `  <Text id="last" on="hook" offset="1s" duration="1s" ${order}>Last</Text>`,
        `</Sequence>`
      ].join("\n")
    }), { assets: { base: { duration: "3s" }, video: { duration: "2s" } } });
    const lanes = async (order: string) => {
      const operations = (await compiled(order)).sequences[0]?.operations ?? [];
      return ["first", "last"].map((id) => operations.find((operation) => operation.semanticId === id)?.lane);
    };
    expect(await lanes("")).toEqual([2, 3]);
    expect(await lanes("stackOrder={-1}")).toEqual([3, 2]);
    await expect(compiled("stackOrder={0.5}")).rejects.toThrow("stackOrder must be a whole number");
  });

  test("reads what stands behind a text's words into its layer, and says what is wrong with one", async () => {
    const entry = projectFile(root, "main.vml");
    const compiled = async (inside: string) => compile(await loadSource({ [entry]: `<Sequence id="main"><Storyline><Text id="words" duration="2s">Hi${inside}</Text></Storyline></Sequence>` }), {});
    const backdrop = async (inside: string) => toRenderGraph(await compiled(inside)).layers.find((layer) => layer.kind === "text")?.visual?.backdrop;
    expect(await backdrop("")).toBeUndefined();
    expect(await backdrop('<Backdrop kind="highlight" color="#0c0a09cc" />')).toEqual({ kind: "highlight", color: "#0c0a09cc", corners: 0.16, spacing: 0.22 });
    expect(await backdrop('<Backdrop kind="card" color="#FFD60A" corners={0} spacing="0.5" />')).toEqual({ kind: "card", color: "#FFD60A", corners: 0, spacing: 0.5 });
    await expect(compiled('<Backdrop color="#0c0a09" />')).rejects.toThrow("needs a kind");
    await expect(compiled('<Backdrop kind="card" color="black" />')).rejects.toThrow("needs a color");
    await expect(compiled('<Backdrop kind="card" color="#0c0a09" spacing={-1} />')).rejects.toThrow("share of the font size");
  });

  test("gives a component a stackOrder it had as a setting of its own, and stacks it only by a whole number", async () => {
    const entry = projectFile(root, "main.vml");
    const piece = async (order: string) => compile(await loadSource({ [entry]: `<Sequence id="main"><Storyline><Text id="words" duration="2s">Hi</Text></Storyline><Component id="piece" name="chart" on="words" duration="1s" stackOrder=${order} /></Sequence>` }), {})
      .sequences[0]?.operations.find((operation) => operation.semanticId === "piece");
    expect(await piece("{0.5}")).toMatchObject({ component: { props: { stackOrder: 0.5 } } });
    expect((await piece("{0.5}"))?.stackOrder).toBeUndefined();
    expect(await piece("{-1}")).toMatchObject({ stackOrder: -1, component: { props: { stackOrder: -1 } } });
  });

  test("keeps nested connected sequence descendants above lower root rows", async () => {
    const entry = projectFile(root, "main.vml");
    const child = projectFile(root, "child.vml");
    const graph = await loadSource({
      [entry]: [
        `import Child from "./child.vml"`,
        `<Asset id="base" file="./base.mp4" />`,
        `<Asset id="overlay" file="./overlay.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline><Clip id="hook" ref="base" range="0s..3s" /></Storyline>`,
        `  <Clip ref="overlay" range="0s..2s" on="hook" />`,
        `  <Child on="hook" />`,
        `  <Clip ref="overlay" range="0s..2s" on="hook" />`,
        `</Sequence>`
      ].join("\n"),
      [child]: [
        `<Sequence id="child">`,
        `  <Storyline><Clip id="child-hook" ref="base" range="0s..2s" /></Storyline>`,
        `  <Clip ref="overlay" range="0s..1s" on="child-hook" />`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { base: { duration: "3s" }, overlay: { duration: "2s" } } };
    const layers = toRenderGraph(compile(graph, facts)).layers.filter((layer) => layer.kind === "video");
    const rootOverlay = layers.find((layer) => layer.sourceOperationId === "main:connected:0");
    const nestedSpine = layers.find((layer) => layer.sourceOperationId === "child:0");
    const nestedOverlay = layers.find((layer) => layer.sourceOperationId === "child:connected:0");
    const rootUpper = layers.find((layer) => layer.sourceOperationId === "main:connected:2");
    expect(nestedSpine?.timeline.zIndex).toBeGreaterThan(rootOverlay?.timeline.zIndex ?? 0);
    expect(nestedOverlay?.timeline.zIndex).toBeGreaterThan(nestedSpine?.timeline.zIndex ?? 0);
    expect(nestedOverlay?.timeline.zIndex).toBeLessThan(rootUpper?.timeline.zIndex ?? Number.MAX_SAFE_INTEGER);
  });

  test("keeps visual attrs out of component props", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: `<Sequence id="main"><Storyline><Component name="hud" uid="hud_1" layer="overlay" enabled={false} locked={true} tone="blue" region="pip-bottom-right" fit="contain" opacity={0.5} blend="screen" /></Storyline></Sequence>`
    });
    const operation = compile(graph).sequences[0]?.operations[0];

    expect(operation?.component?.props).toEqual({ tone: "blue" });
    expect(operation?.uid).toBe("hud_1");
    expect(operation?.layer).toBe("overlay");
    expect(operation?.enabled).toBe(false);
    expect(operation?.locked).toBe(true);
    expect(operation?.visual).toEqual({ region: "pip-bottom-right", fit: "contain", opacity: 0.5, blendMode: "screen" });
  });

  test("preserves disabled operations in the plan but keeps them out of render and exports", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="0s..1s" enabled={false} />`,
        `    <Title duration="1s">Shown</Title>`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });
    const plan = compile(graph, { assets: { a: { duration: "2s" } } });

    expect(plan.sequences[0]?.operations[0]?.enabled).toBe(false);
    expect(toRenderGraph(plan).layers.map((layer) => layer.kind)).not.toContain("video");
    expect(exportVideoJson(plan).layers.map((layer) => layer.type)).not.toContain("video");
    expect(exportFcpXml(plan, { mediaRoot: "/media" }).content).not.toContain("asset-clip");
  });

  test("rejects invalid visual attrs", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="0s..1s" region="center" />`,
        `    <Clip ref="a" range="1s..2s" region={{"x":0.8,"y":0,"width":0.4,"height":1}} />`,
        `    <Clip ref="a" range="2s..3s" opacity={1.5} fit="scale-down" blend="multiply" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });
    const codes = check(graph, { assets: { a: { duration: "4s" } } }).map((diagnostic) => diagnostic.code);

    expect(codes).toContain("VML_VISUAL_REGION");
    expect(codes).toContain("VML_VISUAL_RECT");
    expect(codes).toContain("VML_VISUAL_OPACITY");
    expect(codes).toContain("VML_VISUAL_FIT");
    expect(codes).toContain("VML_VISUAL_BLEND");
  });

  test("scopes imported sequence placement around child layers", async () => {
    const main = projectFile(root, "main.vml");
    const child = projectFile(root, "child.vml");
    const graph = await loadSource({
      [main]: [
        `import Child from "./child.vml"`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Child region="right" opacity={0.5} />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [child]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="child">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="0s..1s" region="pip-bottom-right" opacity={0.5} />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });
    const plan = compile(graph, { assets: { a: { duration: "2s" } } });
    const rendered = toRenderGraph(plan, { sequenceId: "main" });
    const layer = rendered.layers.find((candidate) => candidate.kind === "video");

    // The placement's opacity belongs to its group, drawn once over the whole picture; the
    // clip keeps its own. Region and fit still place the layers inside it.
    expect(layer?.visual?.opacity).toBe(0.5);
    expect(rendered.groups).toHaveLength(1);
    expect(rendered.groups[0]?.visual.opacity).toBe(0.5);
    expect(layer?.groupPath).toEqual([rendered.groups[0]?.id]);
    expectRect(layer?.visual?.placement?.rect, { x: 0.81, y: 0.66, width: 0.17, height: 0.3 });
  });

  test("does not treat inherited sequence placement as an explicit connected child region", async () => {
    const main = projectFile(root, "main.vml");
    const child = projectFile(root, "child.vml");
    const graph = await loadSource({
      [main]: [
        `import Child from "./child.vml"`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Child region="right" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [child]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Asset id="b" file="./b.mp4" />`,
        `<Sequence id="child">`,
        `  <Storyline>`,
        `    <Clip id="base" ref="a" range="0s..1s" />`,
        `  </Storyline>`,
        `  <Clip ref="b" range="0s..1s" on="base" />`,
        `</Sequence>`
      ].join("\n")
    });
    const plan = compile(graph, { assets: { a: { duration: "2s" }, b: { duration: "2s" } } });
    const layer = toRenderGraph(plan, { sequenceId: "main" }).layers.find((candidate) => candidate.kind === "video" && candidate.source?.assetId === "b");

    expect(layer?.visual?.blendMode).toBe("normal");
    expectRect(layer?.visual?.placement?.rect, { x: 0.5, y: 0, width: 0.5, height: 1 });
  });
});

describe("object position", () => {
  test("one parser reads where a position puts the picture, calc() included, and only warns about the rest", async () => {
    expect(parseObjectPosition(".5% 50%")).toEqual({ x: { percent: 0.5, px: 0 }, y: { percent: 50, px: 0 } });
    expect(parseObjectPosition("+10px 0px")).toEqual({ x: { percent: 0, px: 10 }, y: { percent: 0, px: 0 } });
    expect(parseObjectPosition("1e1% 0")).toEqual({ x: { percent: 10, px: 0 }, y: { percent: 0, px: 0 } });
    expect(parseObjectPosition("top left")).toEqual({ x: { percent: 0, px: 0 }, y: { percent: 0, px: 0 } });
    expect(parseObjectPosition("bottom")).toEqual({ x: { percent: 50, px: 0 }, y: { percent: 100, px: 0 } });
    expect(parseObjectPosition("right 10px bottom 20%")).toEqual({ x: { percent: 100, px: -10 }, y: { percent: 80, px: 0 } });
    expect(parseObjectPosition("calc(100% - 20px) 50%")).toEqual({ x: { percent: 100, px: -20 }, y: { percent: 50, px: 0 } });
    expect(parseObjectPosition("calc(50% + (10px - 5%)) calc(-4px)")).toEqual({ x: { percent: 45, px: 10 }, y: { percent: 0, px: -4 } });
    for (const refused of ["10", "10em", "left right", "top 10px", "calc(100%-20px)", "calc(2 * 10px)", "left 10px top", ""]) expect(parseObjectPosition(refused), refused).toBeUndefined();
    const entry = projectFile("/project", "main.vml");
    const diagnosticsFor = async (position: string) => check(await loadProject(entry, memoryHost({ [entry]: `<Asset id="a" file="./a.mp4" /><Sequence id="main"><Storyline><Clip ref="a" range="0s..1s"><Layout objectPosition="${position}" /></Clip></Storyline></Sequence>` })), { assets: { a: { duration: "2s" } } });
    expect(await diagnosticsFor("calc(100% - 20px) 50%")).toEqual([]);
    // What Phase 4 compiled still compiles: other units only warn.
    expect((await diagnosticsFor("10em 50%")).map((diagnostic) => [diagnostic.code, diagnostic.severity])).toEqual([["VML_LAYOUT_OBJECT_POSITION", "warning"]]);
  });
});
