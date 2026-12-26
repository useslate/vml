import { expect, test } from "vitest";
import { compile, loadProject, rational, sourceAt, sub, toNumber, toRenderGraph, VmlCompileError, type HostFacts } from "../src/index.js";
import { packLanes } from "../src/lanes.js";
import { memoryHost, projectFile } from "./helpers.js";

test("a transition inside a subcomp plays where its layers play in the parent", async () => {
  const root = "/project";
  const entry = projectFile(root, "main.vml");
  const child = projectFile(root, "child.vml");
  const transitionChild = [`<Sequence id="child">`, `  <Storyline>`, `    <Clip ref="a" range="0s..2s" />`, `    <Transition kind="crossfade" duration="0.5s" />`, `    <Clip ref="a" range="2s..4s" />`, `  </Storyline>`, `</Sequence>`].join("\n");
  const facts: HostFacts = { assets: { a: { duration: "10s" } } };
  const standalone = await loadProject(child, memoryHost({ [child]: `<Asset id="a" file="./a.mp4" />\n${transitionChild}` }, root));
  const placed = await loadProject(entry, memoryHost({ [entry]: [`import Child from "./child.vml"`, `<Asset id="a" file="./a.mp4" />`, `<Sequence id="main">`, `  <Storyline>`, `    <Clip ref="a" range="0s..2s" />`, `    <Child />`, `  </Storyline>`, `</Sequence>`].join("\n"), [child]: transitionChild }, root));
  const window = (graph: Awaited<ReturnType<typeof loadProject>>) =>
    toRenderGraph(compile(graph, facts)).layers.flatMap((layer) => (layer.transitionIn ? [layer.transitionIn.windowStartFrame] : []));
  const [alone] = window(standalone);
  const [nested] = window(placed);
  // The subcomp starts 2s (60 frames) into the parent: its crossfade does too.
  expect(alone).toBeDefined();
  expect(nested).toBe((alone ?? 0) + 60);
});

test("a trimmed placement keeps both halves of a transition inside it together", async () => {
  const root = "/project";
  const entry = projectFile(root, "main.vml");
  const child = projectFile(root, "child.vml");
  const transitionChild = [`<Sequence id="child">`, `  <Storyline>`, `    <Clip ref="a" range="0s..2s" />`, `    <Transition kind="crossfade" duration="0.5s" />`, `    <Clip ref="a" range="2s..4s" />`, `  </Storyline>`, `</Sequence>`].join("\n");
  const graph = await loadProject(entry, memoryHost({ [entry]: [`import Child from "./child.vml"`, `<Asset id="a" file="./a.mp4" />`, `<Sequence id="main">`, `  <Storyline>`, `    <Gap duration="1s" />`, `    <Child range="1s..4s" />`, `  </Storyline>`, `</Sequence>`].join("\n"), [child]: transitionChild }, root));
  const layers = toRenderGraph(compile(graph, { assets: { a: { duration: "10s" } } })).layers;
  const starts = layers.flatMap((layer) => [layer.transitionIn?.windowStartFrame, layer.transitionOut?.windowStartFrame].filter((frame) => frame !== undefined));
  expect(starts.length).toBe(2);
  expect(new Set(starts).size).toBe(1);
});

test.each([
  [[`<Clip ref="a" range="1s..3s" />`, `<Transition kind="crossfade" duration="0.5s" />`, `<Clip ref="a" range="5s..7s" />`]],
  [[`<Clip ref="a" range="1s..3.01s" />`, `<Transition kind="crossfade" duration="0.5s" />`, `<Clip ref="a" range="5.01s..7.01s" />`, `<Gap duration="1s" />`]]
])("a subcomp placed a fraction of a frame in plays its transition on the frames the same cut plays flat (%#)", async (cut) => {
  const root = "/project";
  const entry = projectFile(root, "main.vml");
  const child = projectFile(root, "child.vml");
  const main = (items: string[], imports: string[] = []) => [...imports, `<Asset id="a" file="./a.mp4" />`, `<Sequence id="main">`, `  <Storyline>`, `    <Gap duration="0.01s" />`, ...items.map((item) => `    ${item}`), `  </Storyline>`, `</Sequence>`].join("\n");
  const facts: HostFacts = { assets: { a: { duration: "10s" } } };
  const flat = await loadProject(entry, memoryHost({ [entry]: main(cut) }, root));
  const placed = await loadProject(entry, memoryHost({ [entry]: main([`<Child />`], [`import Child from "./child.vml"`]), [child]: [`<Sequence id="child">`, `  <Storyline>`, ...cut.map((item) => `    ${item}`), `  </Storyline>`, `</Sequence>`].join("\n") }, root));
  const frameTime = (frame: number) => rational(frame, 30);
  const frames = (graph: Awaited<ReturnType<typeof loadProject>>) =>
    toRenderGraph(compile(graph, facts)).layers.flatMap((layer) =>
      layer.transitionIn || layer.transitionOut ? [[layer.timeline.startFrame, layer.timeline.durationInFrames, layer.transitionIn?.windowStartFrame, layer.transitionOut?.windowStartFrame, layer.media?.timeMap && toNumber(sourceAt(layer.media.timeMap, sub(frameTime(61), layer.timeline.startTime ?? frameTime(0))))]] : []
    );
  expect(frames(flat)).toHaveLength(2);
  expect(frames(placed)).toEqual(frames(flat));
});

test.each([
  ["200%", [[0, 34, undefined, 26, 8], [26, 34, 26, undefined, 8]]],
  ["50%", [[0, 136, undefined, 104, 32], [104, 136, 104, undefined, 32]]]
])("a subcomp played at %s plays its transition and the layers it extends at that speed", async (speed, expected) => {
  const root = "/project";
  const entry = projectFile(root, "main.vml");
  const child = projectFile(root, "child.vml");
  const transitionChild = [`<Sequence id="child">`, `  <Storyline>`, `    <Clip ref="a" range="1s..3s" />`, `    <Transition kind="crossfade" duration="0.5s" />`, `    <Clip ref="a" range="5s..7s" />`, `  </Storyline>`, `</Sequence>`].join("\n");
  const graph = await loadProject(entry, memoryHost({ [entry]: [`import Child from "./child.vml"`, `<Asset id="a" file="./a.mp4" />`, `<Sequence id="main">`, `  <Storyline>`, `    <Child speed="${speed}" />`, `    <Gap duration="1s" />`, `  </Storyline>`, `</Sequence>`].join("\n"), [child]: transitionChild }, root));
  const layers = toRenderGraph(compile(graph, { assets: { a: { duration: "10s" } } })).layers.flatMap((layer) => {
    const transition = layer.transitionIn ?? layer.transitionOut;
    return transition ? [[layer.timeline.startFrame, layer.timeline.durationInFrames, layer.transitionIn?.windowStartFrame, layer.transitionOut?.windowStartFrame, transition.windowDurationInFrames]] : [];
  });
  expect(layers).toEqual(expected);
});

test.each([
  ["400%", "25%", "0.05s", "100%"],
  ["300%", "10%", "0.5s", "30%"]
])("a subcomp at %s inside one at %s plays a %s transition as one placed at %s does", async (inner, outer, duration, net) => {
  const root = "/project";
  const entry = projectFile(root, "main.vml");
  const child = projectFile(root, "child.vml");
  const middle = projectFile(root, "middle.vml");
  const transitionChild = [`<Sequence id="child">`, `  <Storyline>`, `    <Clip ref="a" range="1s..3s" />`, `    <Transition kind="crossfade" duration="${duration}" />`, `    <Clip ref="a" range="5s..7s" />`, `  </Storyline>`, `</Sequence>`].join("\n");
  const main = (placed: string) => [`import Middle from "./middle.vml"`, `import Child from "./child.vml"`, `<Asset id="a" file="./a.mp4" />`, `<Sequence id="main">`, `  <Storyline>`, `    ${placed}`, `  </Storyline>`, `</Sequence>`].join("\n");
  const files = (placed: string) => ({ [entry]: main(placed), [middle]: [`import Child from "./child.vml"`, `<Sequence id="middle">`, `  <Storyline>`, `    <Child speed="${inner}" />`, `  </Storyline>`, `</Sequence>`].join("\n"), [child]: transitionChild });
  const windows = async (placed: string) =>
    toRenderGraph(compile(await loadProject(entry, memoryHost(files(placed), root)), { assets: { a: { duration: "10s" } } })).layers.flatMap((layer) => {
      const transition = layer.transitionIn ?? layer.transitionOut;
      return transition ? [[transition.windowStartFrame, transition.windowDurationInFrames]] : [];
    });
  const nested = await windows(`<Middle speed="${outer}" />`);
  expect(nested).toEqual(await windows(`<Child speed="${net}" />`));
  expect(nested.every(([, frames]) => (frames ?? 0) > 0)).toBe(true);
});

test("a shot too short for a frame of its own subcomp still plays where a slower parent stretches it", async () => {
  const root = "/project";
  const entry = projectFile(root, "main.vml");
  const scene = projectFile(root, "scene.vml");
  const sub = projectFile(root, "sub.vml");
  const files = (storyline: string[]) => ({
    [entry]: [`import Scene from "./scene.vml"`, `<Asset id="a" file="./a.mp4" />`, `<Sequence id="main">`, `  <Storyline>`, `    <Scene speed="10%" />`, `  </Storyline>`, `</Sequence>`].join("\n"),
    [scene]: [`import Sub from "./sub.vml"`, `<Sequence id="scene">`, `  <Storyline>`, ...storyline.map((item) => `    ${item}`), `  </Storyline>`, `</Sequence>`].join("\n"),
    [sub]: [`<Sequence id="sub">`, `  <Storyline>`, `    <Gap duration="0.01s" />`, `    <Clip ref="a" range="0s..0.01s" />`, `  </Storyline>`, `</Sequence>`].join("\n")
  });
  const shots = async (storyline: string[]) =>
    toRenderGraph(compile(await loadProject(entry, memoryHost(files(storyline), root)), { assets: { a: { duration: "10s" } } })).layers.flatMap((layer) => (layer.media ? [[layer.kind, layer.timeline.startFrame, layer.timeline.durationInFrames]] : []));
  const flat = await shots([`<Gap duration="0.02s" />`, `<Gap duration="0.01s" />`, `<Clip ref="a" range="0s..0.01s" />`, `<Gap duration="1s" />`]);
  expect(flat).toEqual([["audio", 9, 3], ["video", 9, 3]]);
  expect(await shots([`<Gap duration="0.02s" />`, `<Sub />`, `<Gap duration="1s" />`])).toEqual(flat);
});

test("a transition's layers stay inside the trimmed, slowed placement that plays them", async () => {
  const root = "/project";
  const entry = projectFile(root, "main.vml");
  const child = projectFile(root, "child.vml");
  const transitionChild = [`<Sequence id="child">`, `  <Storyline>`, `    <Clip ref="a" range="1s..3.01s" />`, `    <Transition kind="crossfade" duration="0.05s" />`, `    <Clip ref="a" range="5s..7s" />`, `  </Storyline>`, `</Sequence>`].join("\n");
  const graph = await loadProject(entry, memoryHost({ [entry]: [`import Child from "./child.vml"`, `<Asset id="a" file="./a.mp4" />`, `<Asset id="b" file="./b.mp4" />`, `<Sequence id="main">`, `  <Storyline>`, `    <Child range="0s..2.034s" speed="10%" />`, `    <Clip ref="b" range="0s..1s" />`, `  </Storyline>`, `</Sequence>`].join("\n"), [child]: transitionChild }, root));
  const layers = toRenderGraph(compile(graph, { assets: { a: { duration: "10s" }, b: { duration: "10s" } } })).layers;
  const next = layers.find((layer) => layer.media?.assetId === "b");
  expect(next).toBeDefined();
  const nested = layers.filter((layer) => layer.media?.assetId === "a");
  expect(nested.length).toBeGreaterThan(0);
  for (const layer of nested) expect(layer.timeline.startFrame + layer.timeline.durationInFrames).toBeLessThanOrEqual(next?.timeline.startFrame ?? 0);
});

test("items that tie on priority and start stack in the order they are written, past the ninth", () => {
  const span = (id: string) => ({ id, startFrame: 0, endFrame: 30, priority: 1, stackOrder: 0 });
  const packed = packLanes([span("main:connected:10"), span("main:connected:9")]);
  const lane = (id: string) => packed.find((entry) => entry.span.id === id)?.lane ?? -1;
  expect(lane("main:connected:9")).toBeLessThan(lane("main:connected:10"));
});

const arollChild = [`<Sequence id="aroll">`, `  <Storyline>`, `    <Clip ref="cam" range="20s..28s" />`, `    <Clip ref="cam" range="94s..98s" />`, `  </Storyline>`, `</Sequence>`].join("\n");
const arollMain = (items: string[]) => [`import ARoll from "./aroll.vml"`, `<Asset id="cam" file="./cam.mp4" />`, `<Sequence id="main">`, `  <Storyline>`, ...items.map((item) => `    ${item}`), `  </Storyline>`, `</Sequence>`].join("\n");
const arollFacts: HostFacts = { assets: { cam: { duration: "120s" } } };
async function arollProject(items: string[], child = arollChild) {
  const root = "/project";
  return loadProject(projectFile(root, "main.vml"), memoryHost({ [projectFile(root, "main.vml")]: arollMain(items), [projectFile(root, "aroll.vml")]: child }, root));
}

test("a transition between two graded placements of one subcomp plays the subcomp's frames just outside each placed range", async () => {
  const graph = await arollProject([
    `<ARoll id="ar1" range="0s..8s"><Effects><Color saturation={0} /></Effects></ARoll>`,
    `<Transition kind="push-through" duration="0.4s" />`,
    `<ARoll id="ar2" range="8s..12s"><Effects><Color saturation={0} /></Effects></ARoll>`
  ]);
  const plan = compile(graph, arollFacts);
  const [first, second] = plan.sequences.find((sequence) => sequence.id === "main")?.operations ?? [];
  expect(first?.transitionOut?.id).toBeDefined();
  expect(second?.transitionIn?.id).toBe(first?.transitionOut?.id);

  const pictures = toRenderGraph(plan).layers.filter((layer) => layer.kind === "video");
  const exiting = pictures.filter((layer) => layer.transitionOut);
  const entering = pictures.filter((layer) => layer.transitionIn);
  // ar1 plays on into the subcomp's second clip; ar2 starts early on the end of its first.
  expect(exiting.map((layer) => [layer.timeline.startFrame, layer.timeline.durationInFrames])).toEqual([[0, 240], [240, 6]]);
  expect(entering.map((layer) => [layer.timeline.startFrame, layer.timeline.durationInFrames])).toEqual([[234, 6], [240, 120]]);
  for (const layer of [...exiting, ...entering]) {
    expect([layer.transitionIn, layer.transitionOut].find(Boolean)).toMatchObject({ windowStartFrame: 234, windowDurationInFrames: 12 });
  }
  const handle = exiting.find((layer) => layer.timeline.startFrame === 240);
  if (!handle?.media?.timeMap) throw new Error("Expected ar1's outgoing handle");
  expect(toNumber(sourceAt(handle.media.timeMap, rational(0)))).toBe(94);
  // The grade covers the handles too: each placement's stage runs from its window's edge.
  const gradeWindows = [...exiting, ...entering].map((layer) => {
    const window = layer.stages?.at(-1)?.window;
    return window ? [toNumber(window.start), toNumber(window.end)] : undefined;
  });
  expect(gradeWindows).toEqual([[0, 8.2], [0, 8.2], [-0.2, 4], [-0.2, 4]]);
  // The A-roll's sound keeps the placed ranges.
  const sound = toRenderGraph(plan).layers.filter((layer) => layer.kind === "audio").map((layer) => [layer.timeline.startFrame, layer.timeline.durationInFrames]);
  expect(sound).toEqual([[0, 240], [240, 120]]);
});

test("a transition on a placement needs the subcomp's frames outside the range, clear of its own transitions", async () => {
  const codes = async (items: string[], child?: string) => {
    try {
      compile(await arollProject(items, child), arollFacts);
      return [];
    } catch (cause) {
      if (cause instanceof VmlCompileError) return cause.diagnostics.map((diagnostic) => diagnostic.message);
      throw cause;
    }
  };
  expect(await codes([`<Clip ref="cam" range="1s..3s" />`, `<Transition kind="crossfade" duration="0.4s" />`, `<ARoll range="0s..4s" />`])).toEqual([expect.stringMatching(/incoming handle frames of the subcomp/)]);
  expect(await codes([`<ARoll range="8s..12s" />`, `<Transition kind="crossfade" duration="0.4s" />`, `<Clip ref="cam" range="1s..3s" />`])).toEqual([expect.stringMatching(/outgoing handle frames of the subcomp/)]);

  const inner = [`<Sequence id="aroll">`, `  <Storyline>`, `    <Clip ref="cam" range="20s..28s" />`, `    <Transition kind="crossfade" duration="0.4s" />`, `    <Clip ref="cam" range="94s..98s" />`, `  </Storyline>`, `</Sequence>`].join("\n");
  expect(await codes([`<ARoll range="0s..8.1s" />`, `<Transition kind="crossfade" duration="0.4s" />`, `<Clip ref="cam" range="1s..3s" />`], inner)).toEqual([expect.stringMatching(/overlaps a transition inside the subcomp/)]);
  expect(await codes([`<ARoll range="0s..9s" />`, `<Transition kind="crossfade" duration="0.4s" />`, `<Clip ref="cam" range="1s..3s" />`], inner)).toEqual([]);
});
