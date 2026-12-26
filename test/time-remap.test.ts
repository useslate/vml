import { describe, expect, test } from "vitest";
import { check, compile, exportFcpXml, loadProject, toNumber, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

async function loadSource(files: Record<string, string>, entryName = "main.vml") {
  return loadProject(projectFile(root, entryName), memoryHost(files, root));
}

function clipWith(attrs: string) {
  return [
    `<Asset id="a" file="./a.mp4" />`,
    `<Sequence id="main">`,
    `  <Storyline>`,
    `    <Clip ref="a" range="0s..2s" ${attrs} />`,
    `  </Storyline>`,
    `</Sequence>`
  ].join("\n");
}

const facts: HostFacts = { assets: { a: { duration: "10s" } } };

describe("time remap", () => {
  test("numeric speed slows the clip and records a speed effect", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: clipWith(`speed="50%"`) });
    expect(check(graph, facts)).toEqual([]);
    const clip = compile(graph, facts).sequences[0]?.operations[0];
    expect(toNumber(clip!.duration)).toBeCloseTo(4); // 2s of source at half speed
    const speed = clip!.effects.find((effect) => effect.kind === "speed");
    expect(speed && toNumber(speed.value!)).toBeCloseTo(0.5);
  });

  test("playback=slow matches speed=50%", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: clipWith(`playback="slow"`) });
    expect(check(graph, facts)).toEqual([]);
    const clip = compile(graph, facts).sequences[0]?.operations[0];
    expect(toNumber(clip!.duration)).toBeCloseTo(4);
  });

  test("playback=fast shortens the clip", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: clipWith(`playback="fast"`) });
    expect(check(graph, facts)).toEqual([]);
    const clip = compile(graph, facts).sequences[0]?.operations[0];
    expect(toNumber(clip!.duration)).toBeCloseTo(1); // 2s at 2x
  });

  test("playback=reverse keeps duration and records a reverse effect", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: clipWith(`playback="reverse"`) });
    expect(check(graph, facts)).toEqual([]);
    const clip = compile(graph, facts).sequences[0]?.operations[0];
    expect(toNumber(clip!.duration)).toBeCloseTo(2);
    expect(clip!.effects.some((effect) => effect.kind === "reverse")).toBe(true);
  });

  test("rejects both speed and playback", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: clipWith(`speed="50%" playback="slow"`) });
    expect(check(graph, facts).map((d) => d.code)).toContain("VML_SPEED_CONFLICT");
  });

  test("rejects an invalid speed value", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: clipWith(`speed="quick"`) });
    expect(check(graph, facts).map((d) => d.code)).toContain("VML_SPEED");
  });

  test("native export reports time remap as unsupported", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: clipWith(`playback="slow"`) });
    const result = exportFcpXml(compile(graph, facts));
    expect(result.unsupported.some((message) => /speed|remap|retime/i.test(message))).toBe(true);
  });
});
