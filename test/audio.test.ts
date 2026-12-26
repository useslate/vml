import { describe, expect, test } from "vitest";
import { check, compile, exportFcpXml, loadProject, toNumber, toRenderGraph, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

async function loadSource(files: Record<string, string>, entryName = "main.vml") {
  return loadProject(projectFile(root, entryName), memoryHost(files, root));
}

const facts: HostFacts = { assets: { music: { duration: "30s" }, click: { duration: "1s" } } };
const clipFacts: HostFacts = { assets: { a: { duration: "3s" } } };

describe("audio as intent", () => {
  test("a switched-off audio item keeps its place and plays nothing", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Asset id="music" file="./music.mp3" />`,
        `<Sequence id="main">`,
        `  <Storyline><Clip ref="a" range="0s..3s" /></Storyline>`,
        `  <Audio ref="music" role="bed" enabled={false} />`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { a: { duration: "3s" }, music: { duration: "30s" } } };

    expect(check(graph, facts)).toEqual([]);
    const plan = compile(graph, facts);
    expect(plan.sequences[0]?.operations.find((operation) => operation.kind === "audio")).toMatchObject({ enabled: false, duration: { num: 3, den: 1 } });
    expect(toRenderGraph(plan, { sequenceId: "main" }).layers.filter((layer) => layer.media?.file === "./music.mp3")).toEqual([]);
  });

  test("a clip's gain reaches its audio layer and a bed keeps its authored gain", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Asset id="music" file="./music.mp3" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="0s..3s" gain={0.5} />`,
        `  </Storyline>`,
        `  <Audio ref="music" role="bed" gain={0.2} autoLevel={0.7} />`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { a: { duration: "3s" }, music: { duration: "30s" } } };

    expect(check(graph, facts)).toEqual([]);
    const plan = compile(graph, facts);
    expect(plan.sequences[0]?.operations.find((operation) => operation.kind === "audio")?.mix).toMatchObject({ volume: 0.2, autoLevel: 0.7 });
    const clipAudio = toRenderGraph(plan, { sequenceId: "main" }).layers.find((layer) => layer.kind === "audio" && layer.media?.file === "./a.mp4");
    expect(clipAudio?.mix).toMatchObject({ role: "clip", volume: 0.5 });
  });

  test("connected footage is silent unless audio=on; storyline clips and sound files play unless audio=off", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Asset id="b" file="./b.mp4" />`,
        `<Asset id="whoosh" file="./whoosh.wav" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip id="spoken" ref="a" range="0s..3s" />`,
        `    <Clip ref="a" range="0s..3s" audio="off" />`,
        `  </Storyline>`,
        `  <Clip ref="b" range="0s..1s" on="spoken" />`,
        `  <Clip ref="b" range="1s..2s" on="spoken" offset="1s" audio="on" />`,
        `  <Clip ref="whoosh" range="0s..0.5s" on="spoken" offset="2s" />`,
        `  <Clip ref="whoosh" range="0s..0.5s" on="spoken" offset="2.5s" audio="off" />`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { a: { duration: "3s" }, b: { duration: "3s" }, whoosh: { duration: "1s" } } };

    expect(check(graph, facts)).toEqual([]);
    const audio = toRenderGraph(compile(graph, facts), { sequenceId: "main" }).layers.filter((layer) => layer.kind === "audio");
    expect(audio.map((layer) => [layer.media?.file, layer.timeline.startFrame])).toEqual([
      ["./a.mp4", 0],
      ["./b.mp4", 30],
      ["./whoosh.wav", 60]
    ]);
  });

  test("a music bed spans the sequence with a derived low-volume mix and fades", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="music" file="./music.mp3" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="10s" />`,
        `  </Storyline>`,
        `  <Audio ref="music" role="bed" fadeIn="1s" fadeOut="2s" />`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph, facts)).toEqual([]);
    const op = compile(graph, facts).sequences[0]?.operations.find((candidate) => candidate.kind === "audio");
    expect(op).toBeTruthy();
    expect(toNumber(op!.start)).toBeCloseTo(0);
    expect(toNumber(op!.duration)).toBeCloseTo(10);
    expect(op!.mix?.role).toBe("bed");
    expect(op!.mix!.volume).toBeLessThan(1);
    expect(toNumber(op!.mix!.fadeIn!)).toBeCloseTo(1);
    expect(toNumber(op!.mix!.fadeOut!)).toBeCloseTo(2);
  });

  test("an sfx anchors on a beat with its source range", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="click" file="./click.wav" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="10s" />`,
        `  </Storyline>`,
        `  <Beat id="payoff" at="5s" />`,
        `  <Audio ref="click" role="sfx" on="payoff" offset="0.2s" range="0s..1s" />`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph, facts)).toEqual([]);
    const op = compile(graph, facts).sequences[0]?.operations.find((candidate) => candidate.kind === "audio");
    expect(toNumber(op!.start)).toBeCloseTo(5.2);
    expect(toNumber(op!.duration)).toBeCloseTo(1);
    expect(op!.anchorId).toBe("main:payoff");
    expect(op!.mix?.role).toBe("sfx");
  });

  test("allocates overlapping audio rows independently from visual lanes", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="music" file="./music.mp3" />`,
        `<Sequence id="main">`,
        `  <Storyline><Gap duration="5s" /></Storyline>`,
        `  <Audio ref="music" role="sfx" range="0s..3s" />`,
        `  <Audio ref="music" role="sfx" range="0s..3s" />`,
        `</Sequence>`
      ].join("\n")
    });

    const audio = compile(graph, facts).sequences[0]?.operations.filter((operation) => operation.kind === "audio") ?? [];
    expect(audio.map((operation) => operation.lane)).toEqual([1, 2]);
  });

  test("under=dialogue marks the mix to duck", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="music" file="./music.mp3" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="5s" />`,
        `  </Storyline>`,
        `  <Audio ref="music" role="bed" under="dialogue" />`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph, facts)).toEqual([]);
    const op = compile(graph, facts).sequences[0]?.operations.find((candidate) => candidate.kind === "audio");
    expect(op!.mix?.duck).toBe(true);
  });

  test("sits sound effects ~14 dB under speech unless a gain is authored", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="whoosh" file="./whoosh.wav" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="5s" />`,
        `  </Storyline>`,
        `  <Audio ref="whoosh" role="sfx" />`,
        `  <Audio ref="whoosh" role="sfx" gain={0.5} />`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph, facts)).toEqual([]);
    const volumes = compile(graph, facts).sequences[0]?.operations.filter((candidate) => candidate.kind === "audio").map((op) => op.mix?.volume);
    expect(volumes).toEqual([0.2, 0.5]);
  });

  test("compiles per-clip gain to a clip audio mix", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="0s..2s" gain={0.4} />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph, clipFacts)).toEqual([]);
    const op = compile(graph, clipFacts).sequences[0]?.operations[0];
    expect(op?.mix).toMatchObject({ role: "clip", volume: 0.4, bus: "dialogue" });
  });

  test("rejects negative per-clip gain", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="0s..2s" gain={-0.2} />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph, clipFacts).map((diagnostic) => diagnostic.code)).toContain("VML_CLIP_GAIN");
  });

  test("normalizes unstyled clip audio into the dialogue bus", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="0s..2s" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph, clipFacts)).toEqual([]);
    const op = compile(graph, clipFacts).sequences[0]?.operations[0];
    expect(op?.mix).toEqual({ role: "dialogue", volume: 1, bus: "dialogue" });
  });

  test("rejects an unknown audio role", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="music" file="./music.mp3" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="5s" />`,
        `  </Storyline>`,
        `  <Audio ref="music" role="dialogue" />`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph, facts).map((d) => d.code)).toContain("VML_AUDIO_ROLE");
  });

  test("renders an audio layer carrying the mix", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="music" file="./music.mp3" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="8s" />`,
        `  </Storyline>`,
        `  <Audio ref="music" role="bed" />`,
        `</Sequence>`
      ].join("\n")
    });

    const layer = toRenderGraph(compile(graph, facts)).layers.find((candidate) => candidate.kind === "audio");
    expect(layer?.mix?.role).toBe("bed");
    expect(layer?.timeline.trackId).toBe("audio");
  });

  test("Final Cut keeps the music bed and its default gain over a gap", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Asset id="music" file="./music.mp3" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="8s" />`,
        `  </Storyline>`,
        `  <Audio ref="music" role="bed" />`,
        `</Sequence>`
      ].join("\n")
    });

    const result = exportFcpXml(compile(graph, facts));
    expect(result.content).toMatch(/<gap [^>]*>[\s\S]*audioRole="music"[\s\S]*<adjust-volume amount="-20dB"\/>[\s\S]*<\/gap>/);
    expect(result.unsupported.some((message) => /audio/i.test(message))).toBe(false);
  });
});
