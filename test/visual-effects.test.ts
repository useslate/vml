import { expect, test } from "vitest";
import { check, compile, loadProject, toRenderGraph } from "../src/index.js";
import { resolveVisualStyle } from "../src/browser.js";
import { memoryHost } from "./helpers.js";

async function project(clip: string) {
  const entry = "/project/main.vml";
  return loadProject(entry, memoryHost({ [entry]: `<Asset id="a" file="a.mov"/><Sequence id="main" size="320x180"><Storyline>${clip}</Storyline></Sequence>` }));
}

test("ordered effects and authored pixel masks survive compilation", async () => {
  const graph = await project(`<Clip ref="a" range="0s..2s"><Effects><Color exposure={1} saturation={0.5}/><Blur radius={2}/><Lut file="./warm.cube" intensity={0.7}/><Sharpen amount={0.2}/></Effects><Mask shape="ellipse" x={10} y={20} width={100} height={80} feather={4} invert={true}/></Clip>`);
  expect(check(graph)).toEqual([]);
  const operation = compile(graph).sequences[0]?.operations[0];
  expect(operation?.visualEffects?.map((effect) => effect.kind)).toEqual(["color", "blur", "lut", "sharpen"]);
  expect(operation?.masks?.[0]).toMatchObject({ shape: "ellipse", rect: { x: 10, y: 20, width: 100, height: 80 }, feather: 4, invert: true });
});

test("legacy look and filter aliases precede explicit effects without losing zero brightness", async () => {
  const graph = await project(`<Clip ref="a" range="0s..2s" lut="./old.cube"><Style filterBlur={1} filterBrightness={0} filterContrast={1.2}/><Effects><Color exposure={1}/></Effects></Clip>`);
  const effects = compile(graph).sequences[0]?.operations[0]?.visualEffects ?? [];
  expect(effects.map((effect) => effect.kind)).toEqual(["lut", "blur", "color", "color", "color"]);
  expect(effects[2]).toMatchObject({ workingSpace: "display", brightness: 0 });
  const plan = compile(graph), rendered = toRenderGraph(plan);
  const layer = rendered.layers.find((layer) => layer.kind === "video")!;
  expect(resolveVisualStyle(layer, 0, plan.sequences[0]!.profile!).filter).toBeUndefined();
});

test("legacy filter keyframes lower into the typed chain and do not also apply CSS", async () => {
  const graph = await project(`<Clip ref="a" range="0s..2s"><Animate property="style.filterBrightness"><Keyframe at="start" value={0.5}/><Keyframe at="end" value={1}/></Animate></Clip>`);
  const plan = compile(graph), rendered = toRenderGraph(plan);
  const effect = plan.sequences[0]!.operations[0]!.visualEffects![0]!;
  expect(effect.animations?.[0]?.property).toBe("brightness");
  expect(resolveVisualStyle(rendered.layers.find((layer) => layer.kind === "video")!, 15, plan.sequences[0]!.profile!).filter).toBeUndefined();
});

test("effects and polygons are checked at the source boundary, and HDR footage compiles as it is", async () => {
  const graph = await project(`<Clip ref="a" range="0s..2s"><Effects><Blur radius={-1}/><Lut file="../outside.cube" intensity={2}/></Effects><Mask shape="polygon" points={[[0,0],[1,1]]}/></Clip>`);
  expect(check(graph).map((diagnostic) => diagnostic.code)).toEqual(expect.arrayContaining(["VML_VISUAL_EFFECT", "VML_LUT_PATH", "VML_MASK"]));
  const hdr = await project(`<Clip ref="a" range="0s..2s"/>`);
  const facts = { assets: { a: { duration: "4s", videoStreams: [{ index: 0, color: { transfer: "smpte2084", primaries: "bt2020" } }] } } };
  expect(check(hdr, facts)).toEqual([]);
});

test("effects and masks are refused on layers that are not footage or stills", async () => {
  for (const item of ['<Text duration="1s">Red<Effects><Blur radius={2}/></Effects></Text>', '<Title duration="1s">Red<Mask shape="ellipse" x={0} y={0} width={10} height={10}/></Title>']) {
    expect(check(await project(item)).map((diagnostic) => diagnostic.message)).toContain("Effects and masks apply to clips, images, subcomps and adjustments.");
  }
});

test.each(["push-in", "push-out", "emphasis-punch", "enter-fade", "exit-fade"])("fractional trimmed clips render motion preset %s", async (motion) => {
  const graph = await project(`<Clip ref="a" range="40.18s..3151/75s" class="${motion}"/>`);
  const rendered = toRenderGraph(compile(graph));
  const layer = rendered.layers.find((candidate) => candidate.kind === "video")!;
  const profile = rendered.profile!;
  for (let frame = 0; frame < layer.timeline.durationInFrames; frame++) {
    expect(() => resolveVisualStyle(layer, frame, profile)).not.toThrow();
  }
});
