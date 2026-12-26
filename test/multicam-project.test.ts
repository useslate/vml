import { expect, test } from "vitest";
import { check, compile, loadProject, lowerTimelinePatch, applySourcePatches, exportPremiereXml, layerAnimationContext, rational, toRenderGraph } from "../src/index.js";
import { memoryHost } from "./helpers.js";

const entry = "/project/main.vml";
const source = `<Asset id="camera-a" file="a.mov"/><Asset id="camera-b" file="b.mov"/><Asset id="recorder" file="recording.wav" transcript="./recording.vmlt"/>
<Multicam id="interview" sync="manual" audio="recorder"><Angle id="a" ref="camera-a" offset="0s"/><Angle id="b" ref="camera-b" offset="0.1s"/><Angle id="recorder" ref="recorder" offset="0.2s"/></Multicam>
<Sequence id="main" fps="24"><Storyline><Clip ref="interview" angle="b" range="1s..3s" uid="choice"/></Storyline></Sequence>`;
const facts = { assets: { "camera-a": { duration: "5s" }, "camera-b": { duration: "5s" }, recorder: { duration: "5s", audioStreams: [{ index: 0, channels: 1, sampleRate: 48000 }] } }, transcripts: { recording: { words: [{ text: "hello", start: rational(1), end: rational(3, 2) }] } } };

async function project(text = source) { return loadProject(entry, memoryHost({ [entry]: text, "/project/recording.vmlt": "hello" })); }

test("multicam keeps selected picture and independent speech linked on the shared clock", async () => {
  const graph = await project();
  expect(check(graph, facts)).toEqual([]);
  const operations = compile(graph, facts).sequences[0]?.operations ?? [];
  const picture = operations.find((operation) => operation.kind === "clip");
  const audio = operations.find((operation) => operation.kind === "audio");
  expect(picture?.source).toMatchObject({ assetId: "camera-b", range: { start: rational(9, 10), end: rational(29, 10) } });
  expect(audio?.source).toMatchObject({ assetId: "recorder", range: { start: rational(4, 5), end: rational(14, 5) } });
  expect(picture?.linkId).toBe(audio?.linkId);
  expect(picture?.captions?.[0]?.start).toEqual(rational(1, 5));
});

test("splitting a multicam writes shared-clock ranges and regenerates both linked streams", async () => {
  const graph = await project(), plan = compile(graph, facts);
  const picture = plan.sequences[0]?.operations.find((operation) => operation.kind === "clip");
  if (!picture) throw new Error("Missing multicam picture.");
  const patches = lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId: picture.id, frame: 24 });
  const text = applySourcePatches(graph, patches).files[entry];
  const updated = compile(await project(text), facts).sequences[0]?.operations ?? [];
  expect(updated.filter((operation) => operation.kind === "clip")).toHaveLength(2);
  expect(updated.filter((operation) => operation.kind === "audio")).toHaveLength(2);
  expect(text).toContain('range="1s..2s"');
  expect(text).toContain('range="2s..3s"');
});

test("missing angles and clock coverage fail before media processing", async () => {
  const graph = await project(source.replace('angle="b"', 'angle="missing"'));
  expect(check(graph, facts).map((diagnostic) => diagnostic.code)).toContain("VML_MULTICAM_ANGLE");
  const audioPicture = await project(source.replace('angle="b"', 'angle="recorder"'));
  expect(check(audioPicture, facts).map((diagnostic) => diagnostic.code)).toContain("VML_MULTICAM_ANGLE");
});

test("a multicam placement cannot play in reverse", async () => {
  const graph = await project(source.replace('uid="choice"', 'uid="choice" playback="reverse"'));
  expect(check(graph, facts).map((diagnostic) => diagnostic.message)).toContain("A multicam placement cannot play in reverse.");
});

test("a disabled multicam placement is silent", async () => {
  const heard = async (text: string) => toRenderGraph(compile(await project(text), facts)).layers.filter((layer) => layer.kind === "audio");
  expect(await heard(source)).toHaveLength(1);
  expect(await heard(source.replace('uid="choice"', 'uid="choice" enabled={false}'))).toEqual([]);
});

test("a multicam cut off at the start of the sequence joins its group's clock where its media does", async () => {
  const early = source.replace('<Clip ref="interview" angle="b" range="1s..3s" uid="choice"/></Storyline>', '<Clip ref="camera-a" range="0s..5s" id="base"/></Storyline><Clip ref="interview" angle="b" on="base" offset="-1s" range="1s..3s" audio="on"/>');
  const plan = compile(await project(early), facts);
  const layers = toRenderGraph(plan).layers.filter((layer) => layer.sourceOperationId.startsWith("main:connected"));
  expect(layers.map((layer) => layerAnimationContext(layer, rational(0), plan.profile).context.source)).toEqual([rational(2), rational(2)]);
});

test("multicam sound packs onto audio rows like any other sound", async () => {
  const graph = await project(source.replace("</Storyline>", '</Storyline><Audio ref="recorder" role="music" range="0s..2s"/>'));
  const audio = compile(graph, facts).sequences[0]?.operations.filter((operation) => operation.kind === "audio") ?? [];
  expect(audio.map((operation) => operation.lane).sort()).toEqual([1, 2]);
});

test("packing rows for the editor leaves multicam's Premiere tracks as they were", async () => {
  const graph = await project(source.replace('range="1s..3s" uid="choice"/>', 'range="1s..5s" id="take" uid="choice"/>').replace("</Storyline>", '</Storyline><Audio ref="recorder" role="music" on="take" offset="4s" range="0s..1s"/>'));
  const plan = compile(graph, facts);
  const audio = plan.sequences[0]?.operations.filter((operation) => operation.kind === "audio") ?? [];
  expect(audio.map((operation) => operation.lane)).toEqual([1, 1]);
  // The take's sound stays on the base track, the bed on the one above, one after the other as they play.
  const { content } = exportPremiereXml(plan, { assetFacts: facts.assets, mediaRoot: "/media" });
  const tracks = content.slice(content.indexOf("</video><audio>")).split("<track>").slice(1);
  expect(tracks.map((track) => [...track.matchAll(/;lane=(\d+)/g)].map((match) => match[1]))).toEqual([["0"], ["1"]]);
});
