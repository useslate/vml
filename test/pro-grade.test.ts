import { expect, test } from "vitest";
import { applySourcePatches, compile, format, HUE_RED_DEGREES, loadProject, lowerTimelinePatch, parseDocument, rational, toRenderGraph, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const main = projectFile(root, "main.vml");
const facts: HostFacts = { assets: { cam: { duration: "20s", hasAudio: true, hasVideo: true }, inner: { duration: "20s", hasAudio: true, hasVideo: true } } };

async function build(source: string, files: Record<string, string> = {}) {
  const project = await loadProject(main, memoryHost({ [main]: source, ...files }, root));
  const plan = compile(project, facts);
  return { project, plan, graph: toRenderGraph(plan) };
}
const cut = (effects: string, { asset = "", after = "", clip = "" } = {}) => `<Asset id="cam" file="./cam.mp4" ${asset} />
<Sequence id="main" size="1920x1080" fps="30"><Storyline><Clip id="a" ref="cam" range="0s..4s">${effects ? `<Effects>${effects}</Effects>` : ""}${clip}</Clip></Storyline>${after}</Sequence>`;
const messages = async (source: string) => {
  try {
    await build(source);
    return [];
  } catch (cause) {
    return [cause instanceof Error ? cause.message : String(cause)];
  }
};
const video = (graph: Awaited<ReturnType<typeof build>>["graph"]) => graph.layers.find((layer) => layer.kind === "video")!;

test("log travels from the asset to the picture it encodes, and not to its sound", async () => {
  const { graph } = await build(cut("", { asset: 'log="s-log3-cine"' }));
  expect(video(graph).media?.log).toBe("s-log3-cine");
  expect(graph.layers.filter((layer) => layer.kind === "audio").map((layer) => layer.media?.log)).toEqual([undefined]);
});

test.each([
  ['log="slog3"', /log must be s-log3-cine or s-log3/],
  ["log={true}", /log must be/]
])("%s is refused", async (asset, message) => {
  expect((await messages(cut("", { asset }))).join("\n")).toMatch(message);
});

test("log is for video", async () => {
  expect((await messages('<Asset id="cam" file="./cam.wav" log="s-log3" /><Sequence id="main" size="1920x1080" fps="30"><Storyline><Clip ref="cam" range="0s..1s" /></Storyline></Sequence>')).join("\n")).toMatch(/log belongs on video footage/);
});

test("wheels and hue curves compile where they are written, with their neutral values filled in", async () => {
  const { graph } = await build(cut('<Color exposure={0.1} /><Wheels shadows={[-0.08,0.07,-0.2]} highlights={[0.09,-0.07,0]} amount={0.5}><Animate property="shadows"><Keyframe at="start" value={[0,0,0]} /><Keyframe at="end" value={[1,0,0]} /></Animate></Wheels><HueCurve changes="saturation" points={[[0.2,0],[0.33,-0.4],[0.5,0]]} />'));
  expect(video(graph).visualEffects).toMatchObject([
    { kind: "color", exposure: 0.1 },
    { kind: "wheels", shadows: [-0.08, 0.07, -0.2], midtones: [0, 0, 0], highlights: [0.09, -0.07, 0], overall: [0, 0, 0], amount: 0.5, animations: [{ property: "shadows" }] },
    { kind: "hueCurve", changes: "saturation", points: [[0.2, 0], [0.33, -0.4], [0.5, 0]], amount: 1 }
  ]);
  expect(video(graph).stages).toBeUndefined();
});

test("a correction becomes a stage, and the effects after it another", async () => {
  const { graph } = await build(cut('<Color exposure={0.1} /><Correction name="Skin" amount={0.8}><Key hue={[350,20]} saturation={[0.08,0.6]} softness={0.12} invert={true} /><Mask shape="ellipse" x={1} y={2} width={3} height={4} rotation={30} feather={5} /><Color temperature={0.03} /><Animate property="amount"><Keyframe at="start" value={0} /><Keyframe at="1s" value={0.8} /></Animate></Correction><Lut file="./look.cube" /><Sharpen amount={0.2} />'));
  const layer = video(graph);
  expect(layer.visualEffects).toMatchObject([{ kind: "color", exposure: 0.1 }]);
  expect(layer.stages).toMatchObject([
    { entry: 1, mix: 0.8, chain: [{ kind: "color", temperature: 0.03 }], key: { hue: [350, 20], saturation: [0.08, 0.6], softness: 0.12, invert: true }, effectMask: [{ shape: "ellipse", rotation: 30, feather: 5 }], mixAnimations: [{ property: "mix" }] },
    { entry: 2, mix: 1, chain: [{ kind: "lut" }, { kind: "sharpen" }] }
  ]);
  for (const stage of layer.stages!) expect(stage).not.toHaveProperty("clock");
  expect(layer.masks).toBeUndefined();
});

test("a correction that is off or empty leaves one chain, and the plan still names it", async () => {
  for (const correction of ['<Correction name="Sky" enabled={false}><Key brightness={[0.8,1]} /><Color exposure={-1} /></Correction>', '<Correction name="Sky"><Key brightness={[0.8,1]} /></Correction>']) {
    const { graph, plan } = await build(cut(`<Color exposure={0.1} />${correction}<Sharpen amount={0.2} />`));
    expect(video(graph).stages).toBeUndefined();
    expect(video(graph).visualEffects!.map(({ kind }) => kind)).toEqual(["color", "sharpen"]);
    expect(plan.sequences[0]!.operations.find(({ kind }) => kind === "clip")!.visualEffects!.map(({ kind }) => kind)).toEqual(["color", "correction", "sharpen"]);
  }
});

test("a correction over the whole cut runs after each clip's own, on the adjustment's clock", async () => {
  const { graph } = await build(cut('<Correction name="Skin"><Key hue={[4,37]} /><Color tint={0.1} /></Correction>', { after: '<Adjustment id="look" on="a" offset="1s" duration="2s"><Effects><Wheels overall={[0,0,0.2]} /><Correction name="Windows"><Key brightness={[0.8,1]} /><Color exposure={-0.4} /></Correction></Effects></Adjustment>' }));
  const stages = video(graph).stages!;
  expect(stages.map(({ entry, chain }) => [entry, chain[0]!.kind])).toEqual([[0, "color"], [0, "wheels"], [1, "color"]]);
  expect(stages.map((stage) => [Boolean(stage.clock), Boolean(stage.window)])).toEqual([[false, false], [true, true], [true, true]]);
});

test("a subcomp placement's correction reaches the clips inside it", async () => {
  const child = projectFile(root, "child.vml");
  const { graph } = await build(`import Child from "./child.vml"
<Sequence id="main" size="1920x1080" fps="30"><Storyline><Child speed="2x"><Effects><Color exposure={0.2} /><Correction name="Skin"><Key hue={[4,37]} /><Color tint={0.1} /></Correction></Effects></Child></Storyline></Sequence>`, { [child]: '<Asset id="inner" file="./inner.mp4" log="s-log3" /><Sequence id="child" size="1920x1080" fps="30"><Storyline><Clip ref="inner" range="0s..4s"><Effects><Correction name="Sky"><Key hue={[200,220]} /><Color exposure={-0.1} /></Correction></Effects></Clip></Storyline></Sequence>' });
  const layer = video(graph);
  expect(layer.media?.log).toBe("s-log3");
  expect(layer.stages!.map(({ key, chain }) => [key?.hue, chain[0]!.kind])).toEqual([[[200, 220], "color"], [undefined, "color"], [[4, 37], "color"]]);
});

test.each([
  ["<Wheels shadow={[0,0,0]} />", /Wheels takes shadows, midtones, highlights, overall, amount, not shadow/],
  ["<Wheels shadows={[0,0]} />", /Wheels shadows must be \[red, blue, brightness\]/],
  ["<Wheels shadows={[0,0,2.5]} />", /within -2\.\.2/],
  ["<Wheels amount={1.5} />", /Wheels amount must be within 0\.\.1/],
  ['<Wheels><Animate property="lift"><Keyframe at="start" value={0} /></Animate></Wheels>', /keyframes shadows, midtones, highlights, overall, amount, not lift/],
  ['<Wheels><Animate property="shadows"><Keyframe at="start" value={0} /></Animate></Wheels>', /shadows keyframes must hold/],
  ['<HueCurve changes="chroma" points={[[0,0]]} />', /hue, saturation or brightness/],
  ['<HueCurve changes="hue" points={[[0.5,0],[0.2,0]]} />', /must increase/],
  ['<HueCurve changes="hue" points={[[0,0.1],[1,0.2]]} />', /same red/],
  ['<HueCurve changes="hue" points={[[0,0.7]]} />', /within -0\.5\.\.0\.5/],
  ['<HueCurve changes="hue" />', /list of \[hue, change\]/],
  ["<Correction><Color exposure={1} /></Correction>", /needs a Key, a Mask or both/],
  ['<Correction><Mask shape="polygon" points={[[0,0],[9,0],[0,9]]} rotation={10} /><Color exposure={1} /></Correction>', /turns by its points/],
  ["<Correction><Key /><Color exposure={1} /></Correction>", /Key needs a hue, saturation or brightness range/],
  ["<Correction><Key hue={[0,400]} /></Correction>", /0\.\.360/],
  ["<Correction><Key saturation={[0.6,0.1]} /></Correction>", /from below to/],
  ["<Correction><Key hue={[0,20]} soft={0.1} /></Correction>", /Key takes hue, saturation, brightness, softness, invert, not soft/],
  ["<Correction><Key hue={[0,20]} /><Key hue={[0,20]} /></Correction>", /at most one Key/],
  ["<Correction><Key hue={[0,20]} /><Correction><Key hue={[0,20]} /></Correction></Correction>", /not Correction/],
  ["<Correction label=\"Skin\"><Key hue={[0,20]} /></Correction>", /Correction takes name, enabled, amount, not label/],
  [Array.from({ length: 17 }, () => "<Correction><Key hue={[0,20]} /><Color exposure={0.1} /></Correction>").join(""), /at most 32 effects and 16 steps/]
])("%s is refused with a reason", async (effects, message) => {
  expect((await messages(cut(effects))).join("\n")).toMatch(message);
});

test("limits count what an adjustment adds, and leave edits without the new tags alone", async () => {
  const corrections = (count: number) => Array.from({ length: count }, () => "<Correction><Key hue={[0,20]} /><Color exposure={0.1} /></Correction>").join("");
  expect(await messages(cut(corrections(10), { after: `<Adjustment><Effects>${corrections(6)}</Effects></Adjustment>` }))).toEqual([]);
  expect((await messages(cut(corrections(10), { after: `<Adjustment><Effects>${corrections(7)}</Effects></Adjustment>` }))).join("\n")).toMatch(/at most 32 effects/);
  expect(await messages(cut("<Color exposure={0.1} />".repeat(40)))).toEqual([]);
});

test("keyframes inside a correction, and a mask's rotation, hold what their property takes", async () => {
  const keys = (property: string, value: string) => `<Animate property="${property}"><Keyframe at="start" value={${value}} /></Animate>`;
  const spot = (mask: string, effect = "<Color exposure={0.1} />") => `<Correction><Mask shape="ellipse" x={0} y={0} width={9} height={9}>${mask}</Mask>${effect}</Correction>`;
  expect((await messages(cut(spot(keys("rotation", "[1,2]"))))).join()).toMatch(/Mask rotation keyframes must hold a number/);
  expect((await messages(cut(spot(keys("width", "0"))))).join()).toMatch(/must be above 0/);
  expect((await messages(cut(spot("", `<Color>${keys("exposure", '"1"')}</Color>`)))).join()).toMatch(/Color exposure keyframes must hold a number/);
  expect((await messages(cut(spot("", `<Blur radius={1}>${keys("radius", "-1")}</Blur>`)))).join()).toMatch(/must not be negative/);
  expect(await messages(cut(spot(keys("rotation", "12") + keys("points", "[[0,0],[1,0],[0,1]]"), `<Color>${keys("exposure", "1")}</Color>`)))).toEqual([]);
  expect((await messages(cut("", { clip: `<Mask shape="ellipse" x={0} y={0} width={9} height={9}>${keys("rotation", "[1,2]")}</Mask>` }))).join()).toMatch(/Mask rotation keyframes/);
  // Tags older than corrections were not held to this, and keep compiling.
  expect(await messages(cut(`<Color>${keys("exposure", "40")}</Color>`))).toEqual([]);
});

const colors = (count: number) => "<Color exposure={0.01} />".repeat(count);
const spots = (count: number) => '<Correction><Mask shape="ellipse" x={0} y={0} width={9} height={9} /><Color exposure={0.1} /></Correction>'.repeat(count);

test("too long a grade is an error on log footage and a warning on an older edit", async () => {
  expect((await messages(cut(colors(33), { asset: 'log="s-log3"' }))).join("\n")).toMatch(/at most 32 effects/);
  expect(await messages(cut(colors(32), { asset: 'log="s-log3"' }))).toEqual([]);
  const { plan } = await build(cut(colors(33)));
  expect(plan.diagnostics).toMatchObject([{ severity: "warning", code: "VML_GRADE_LIMIT" }]);
});

test("limits count what plays over the footage, and nothing else", async () => {
  const child = projectFile(root, "child.vml");
  // Ten seconds, with corrections over the clip from 4s; the placement plays part of it.
  const inner = (over: string) => `<Asset id="inner" file="./inner.mp4" /><Sequence id="child" size="1920x1080" fps="30"><Storyline><Clip ref="inner" range="0s..10s"><Effects>${spots(9)}</Effects></Clip></Storyline>${over}</Sequence>`;
  const late = `<Adjustment offset="4s" duration="2s"><Effects>${spots(8)}</Effects></Adjustment>`;
  const placed = (range: string, over = late) => build(`import Child from "./child.vml"
<Sequence id="main" size="1920x1080" fps="30"><Storyline><Child range="${range}" /></Storyline></Sequence>`, { [child]: inner(over) }).then(({ plan }) => plan.diagnostics ?? [], String);
  // The cut trims it away; the subcomp opened on its own plays it, and says so.
  expect(await placed("0s..3s")).toMatchObject([{ severity: "warning", code: "VML_GRADE_LIMIT", message: expect.stringMatching(/at most 32 effects.*Opened on its own, "child"/) }]);
  expect(await placed("0s..5s")).toMatch(/at most 32 effects/);
  // Two adjustments one after the other never run together.
  const apart = `<Adjustment offset="0s" duration="2s"><Effects>${spots(5)}</Effects></Adjustment><Adjustment offset="2s" duration="2s"><Effects>${spots(5)}</Effects></Adjustment>`;
  expect(await placed("0s..10s", apart)).toEqual([]);
  // However fine the time a clip ends at is written.
  const together = `<Adjustment><Effects>${spots(9)}</Effects></Adjustment>`.repeat(2);
  expect(await messages(cut("", { after: together }).replace("0s..4s", "0s..20000000000001/10000000000000s"))).toMatchObject([expect.stringMatching(/at most 32 effects/)]);
});

test("a long cut with many adjustments that never meet is read where they change, however the subcomp's clock runs", async () => {
  const child = projectFile(root, "child.vml");
  const hour: HostFacts = { assets: { inner: { duration: "3600s", hasAudio: true, hasVideo: true } } };
  const placed = async (over: string, clip = 'range="0s..3600s"') => {
    const source = `import Child from "./child.vml"
<Sequence id="main" size="1920x1080" fps="30"><Storyline><Child ${clip} /></Storyline></Sequence>`;
    const inner = `<Asset id="inner" file="./inner.mp4" /><Sequence id="child" size="1920x1080" fps="30"><Storyline><Clip ref="inner" range="0s..3600s" /></Storyline>${over}</Sequence>`;
    const project = await loadProject(main, memoryHost({ [main]: source, [child]: inner }, root));
    try {
      return compile(project, hour).diagnostics?.map(({ severity }) => severity) ?? [];
    } catch {
      return ["error"];
    }
  };
  const over = (offset: number, duration: number, count: number, more = "") => `<Adjustment offset="${offset}s" duration="${duration}s"><Effects>${spots(count)}${more}</Effects></Adjustment>`;
  const apart = Array.from({ length: 17 }, (_, index) => over(index * 200, 200, 3)).join("");
  expect(await placed(apart)).toEqual([]);
  // Two that share a tenth of a second, near the end of an hour.
  const meet = apart + over(3400, 100, 9) + over(3499.9, 100, 9);
  expect(await placed(meet)).toEqual(["error"]);
  expect(await placed(meet, 'range="0s..3499.9s"')).toEqual(["warning"]);
  expect(await placed(meet, 'range="3000s..3600s" speed={2}')).toEqual(["error"]);
  expect(await placed(meet, 'range="0s..3499.9s" speed={2}')).toEqual(["warning"]);
}, 5_000);

test("a subcomp opened on its own says what it leaves out, once, as the cut does", async () => {
  const child = projectFile(root, "child.vml");
  const inner = `<Asset id="inner" file="./inner.mp4" /><Sequence id="child" size="1920x1080" fps="30"><Storyline><Clip ref="inner" range="0s..4s" /><Clip ref="inner" range="4s..8s"><Effects>${colors(33)}</Effects></Clip></Storyline></Sequence>`;
  const said = async (range: string) => (await build(`import Child from "./child.vml"
<Sequence id="main" size="1920x1080" fps="30"><Storyline><Child range="${range}" /></Storyline></Sequence>`, { [child]: inner })).plan.diagnostics?.map(({ severity, message }) => [severity, message.includes("Opened on its own")]);
  expect(await said("0s..3s")).toEqual([["warning", true]]);
  expect(await said("0s..8s")).toEqual([["warning", false]]);
});

test("an adjustment with a correction takes no mask or opacity of its own", async () => {
  const effects = "<Effects><Correction><Key hue={[0,20]} /><Color exposure={0.1} /></Correction></Effects>";
  expect((await messages(cut("", { after: `<Adjustment opacity={0.5}>${effects}</Adjustment>` }))).join("\n")).toMatch(/takes no Mask or opacity of its own/);
  expect((await messages(cut("", { after: `<Adjustment>${effects}<Mask shape="rectangle" x={0} y={0} width={1} height={1} /></Adjustment>` }))).join("\n")).toMatch(/takes no Mask or opacity of its own/);
});

test("the formatter keeps every new tag, and formatting twice changes nothing", async () => {
  const source = cut('<Wheels shadows={[-0.08,0.07,-0.2]} /><HueCurve changes="saturation" points={[[0.2,0],[0.33,-0.4],[0.5,0]]} /><Correction name="Skin" enabled={true} amount={0.8}><Key hue={[4,37]} softness={0.12} invert={false} /><Mask shape="ellipse" x={1} y={2} width={3} height={4} rotation={-12.5} feather={5} /><Color temperature={0.03} /></Correction>', { asset: 'log="s-log3-cine"', after: '<Bus id="music" under="dialogue" duck={{ by: 9, follow: "speech", attack: "120ms", release: "650ms" }} /><Bus id="master" loudness={-14} ceiling={-1} />' })
    .replace(' />\n<Seq', '><EQ lowCut={78} bands={[["lowShelf",190,-2.5],["bell",420,-3,1.4]]} /><DeEsser frequency={6500} max={6} /><Compressor threshold={-18} ratio={3} attack="12ms" release="120ms" makeup={5} /></Asset>\n<Seq');
  const once = format(parseDocument(main, source));
  expect(format(parseDocument(main, once))).toBe(once);
  const withoutOrigins = (graph: object) => JSON.parse(JSON.stringify(graph, (key, value: unknown) => (key === "sourceMap" || key === "origin" || key.endsWith("Hash") ? undefined : value))) as unknown;
  expect(withoutOrigins((await build(once)).graph)).toEqual(withoutOrigins((await build(source)).graph));
});

test("splitting a clip keeps a correction's keyframes playing where they were", async () => {
  const track = (property: string, from: string, to: string) => `<Animate property="${property}"><Keyframe at="0s" value={${from}} /><Keyframe at="4s" value={${to}} /></Animate>`;
  const { project, plan } = await build(cut(`<Correction name="Skin"><Key hue={[4,37]} /><Mask shape="ellipse" x={0} y={0} width={10} height={10}>${track("x", "0", "400")}</Mask><Wheels>${track("shadows", "[0,0,0]", "[1,-1,0]")}</Wheels>${track("amount", "0", "1")}</Correction>`));
  const { id } = plan.sequences[0]!.operations.find(({ kind }) => kind === "clip")!;
  const result = applySourcePatches(project, lowerTimelinePatch(project, plan, { kind: "splitItem", sequenceId: "main", operationId: id, frame: 60 }, facts));
  expect(result.diagnostics).toEqual([]);
  const halves = (await build(result.files[main]!)).plan.sequences[0]!.operations.filter(({ kind }) => kind === "clip").map(({ visualEffects }) => {
    const [effect] = visualEffects ?? [];
    if (effect?.kind !== "correction") throw new Error("the correction was lost");
    return [effect, effect.masks![0]!, effect.effects[0]!].map(({ animations }) => animations![0]!.keys.map(({ at, value }) => [at, value]));
  });
  const two = rational(2), zero = rational(0);
  expect(halves).toEqual([
    [[[zero, 0], [two, 0.5]], [[zero, 0], [two, 200]], [[zero, [0, 0, 0]], [two, [0.5, -0.5, 0]]]],
    [[[zero, 0.5], [two, 1]], [[zero, 200], [two, 400]], [[zero, [0.5, -0.5, 0]], [two, [1, -1, 0]]]]
  ]);
});

test("hues are written with red at 0", () => {
  expect(HUE_RED_DEGREES).toBeCloseTo(102.906, 3);
});
