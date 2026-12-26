import { expect, test } from "vitest";
import { check, compile, loadProject } from "../src/index.js";
import { memoryHost } from "./helpers.js";

const entry = "/project/main.vml";
async function project(sequence: string) {
  return loadProject(entry, memoryHost({ [entry]: `<Asset id="take" file="take.mov"/>${sequence}` }));
}

test("channel routing and decibel gains lower into one audio graph", async () => {
  const graph = await project(`<Sequence id="main" sampleRate={48000} audioChannels={2}><Bus id="dialogue" gain="-3dB"/><Bus id="master" limiter={0.95}/><Storyline><Clip ref="take" range="0s..2s" channels="2" bus="dialogue" gain="6dB" pan={-0.5}/></Storyline></Sequence>`);
  const plan = compile(graph, { assets: { take: { duration: "5s", audioStreams: [{ index: 0, channels: 2, sampleRate: 48000 }] } } });
  const sequence = plan.sequences[0];
  expect(sequence?.audioGraph?.master.limiter?.ceiling).toBe(0.95);
  expect(sequence?.audioGraph?.buses.find((bus) => bus.id === "dialogue")?.gain).toBeCloseTo(10 ** (-3 / 20));
  expect(sequence?.operations[0]?.mix?.volume).toBeCloseTo(10 ** (6 / 20));
  expect(sequence?.operations[0]?.mix).toMatchObject({ bus: "dialogue", channels: [1], pan: -0.5 });
});

test("invalid channels, nonexistent routes and bus cycles are source diagnostics", async () => {
  const graph = await project(`<Sequence id="main"><Bus id="a" route="b"/><Bus id="b" route="a"/><Storyline><Clip ref="take" range="0s..2s" channels="3" bus="missing"/></Storyline></Sequence>`);
  const diagnostics = check(graph, { assets: { take: { duration: "5s", audioStreams: [{ index: 0, channels: 2 }] } } });
  expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(expect.arrayContaining(["VML_AUDIO_BUS_CYCLE", "VML_AUDIO_BUS", "VML_AUDIO_CHANNEL"]));
});

test("master pan and named clip ducking survive compilation", async () => {
  const source = await project(`<Sequence id="main"><Bus id="speech"/><Bus id="master" pan={-1}/><Storyline><Clip ref="take" range="0s..2s" under="speech"/></Storyline></Sequence>`);
  const sequence = compile(source).sequences[0]!;
  expect(sequence.audioGraph?.master.pan).toBe(-1);
  expect(sequence.audioGraph?.buses.find((bus) => bus.id.startsWith("duck:"))?.duck?.under).toBe("speech");
  const invalid = await project(`<Sequence id="main"><Bus id="master" route="music"/><Storyline><Clip ref="take" range="0s..2s" under="missing"/></Storyline></Sequence>`);
  expect(check(invalid).filter((diagnostic) => diagnostic.code === "VML_AUDIO_BUS")).toHaveLength(2);
});
