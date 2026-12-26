import { describe, expect, test } from "vitest";
import { buildContext, compile, editorialDiagnostics, loadProject, toRenderGraph, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const facts: HostFacts = { assets: { a: { duration: "20s" }, library: { duration: "20s" } } };

function source(extra: string[], broll: string[]): string {
  return [
    `<Asset id="a" file="./a.mp4" />`,
    `<Asset id="library" slate="clip-1" file="./media/clip-1.mp4" />`,
    ...extra,
    `<Sequence id="main">`,
    `  <Storyline>`,
    `    <Clip id="one" ref="a" range="0s..6s" />`,
    `    <Clip id="two" ref="a" range="10s..16s" />`,
    `  </Storyline>`,
    ...broll.map((line) => `  ${line}`),
    `</Sequence>`
  ].join("\n");
}

const planned = `<Asset id="visual-desk" file="./media/generated/desk.mp4" prompt="a wide shot of the desk at night" duration="3s" />`;

// `missing` is what a host found absent from the folder.
async function shotWarnings(text: string, missing: string[]) {
  const graph = await loadProject(entry, memoryHost({ [entry]: text }, root));
  const plan = compile(graph, facts);
  const { assets } = buildContext(graph, facts);
  return editorialDiagnostics(plan, facts, { assets, missing: new Set(missing) }).filter((diagnostic) => diagnostic.code === "VML_SHOT_NOT_FILMED");
}

describe("planned shots nobody has filmed", () => {
  test("one placed with no file is warned about, with its description and when it plays", async () => {
    const warnings = await shotWarnings(source([planned], [`<Clip ref="visual-desk" on="one" offset="1s" />`]), ["visual-desk"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ severity: "warning" });
    expect(warnings[0]!.fix).toBeUndefined();
    expect(warnings[0]!.message).toContain(`"visual-desk" (a wide shot of the desk at night)`);
    expect(warnings[0]!.message).toContain("plays at 1.00s");
    expect(warnings[0]!.message).toContain("dark card with this description");
    expect(warnings[0]!.range?.file).toBe(entry);
  });

  test("several placements of one shot are one warning naming each time", async () => {
    const warnings = await shotWarnings(
      source([planned], [`<Clip ref="visual-desk" on="one" offset="1s" />`, `<Clip ref="visual-desk" on="two" offset="2s" />`]),
      ["visual-desk"]
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toMatch(/plays at 1\.00s, \d+\.\d\ds/);
  });

  test("a subcomp's shot is warned about when it plays, at the video's time, and not when the parent trims it out", async () => {
    const child = projectFile(root, "child.vml");
    const nested = async (range: string) => {
      const graph = await loadProject(entry, memoryHost({
        [child]: [
          `<Asset id="a" file="./a.mp4" />`,
          planned,
          `<Sequence id="child">`,
          `  <Storyline><Clip id="inner" ref="a" range="0s..8s" /></Storyline>`,
          `  <Clip ref="visual-desk" on="inner" offset="5s" />`,
          `</Sequence>`
        ].join("\n"),
        [entry]: [
          `import Child from "./child.vml"`,
          `<Asset id="b" file="./b.mp4" />`,
          `<Sequence id="main"><Storyline><Clip ref="b" range="0s..2s" /><Child range="${range}" /></Storyline></Sequence>`
        ].join("\n")
      }, root));
      const both: HostFacts = { assets: { a: { duration: "20s" }, b: { duration: "20s" } } };
      const { assets } = buildContext(graph, both);
      return editorialDiagnostics(compile(graph, both), both, { assets, missing: new Set(["visual-desk"]) })
        .filter((diagnostic) => diagnostic.code === "VML_SHOT_NOT_FILMED");
    };
    const shown = await nested("0s..8s");
    expect(shown).toHaveLength(1);
    expect(shown[0]!.message).toContain("plays at 7.00s");
    expect(await nested("0s..4s")).toEqual([]);
  });

  test("a shot whose file is there says nothing", async () => {
    expect(await shotWarnings(source([planned], [`<Clip ref="visual-desk" on="one" offset="1s" />`]), [])).toEqual([]);
  });

  test("a shot declared and never placed says nothing", async () => {
    expect(await shotWarnings(source([planned], []), ["visual-desk"])).toEqual([]);
  });

  test("a shot placed after the video ends says nothing", async () => {
    expect(await shotWarnings(source([planned], [`<Clip ref="visual-desk" on="two" offset="8s" />`]), ["visual-desk"])).toEqual([]);
  });

  test("an edit the render refuses to draw still validates", async () => {
    const refused = [`<Beat id="cue" at="2s" />`, `<Clip ref="a" on="cue" audio="on" class="lcut-0.5" />`, `<Clip ref="visual-desk" on="one" offset="1s" />`];
    const graph = await loadProject(entry, memoryHost({ [entry]: source([planned], refused) }, root));
    expect(() => toRenderGraph(compile(graph, facts))).toThrow();
    expect(await shotWarnings(source([planned], refused), ["visual-desk"])).toEqual([]);
  });

  test("a library clip says nothing, whether or not its file is in the folder yet", async () => {
    expect(await shotWarnings(source([], [`<Clip ref="library" range="0s..2s" on="one" offset="1s" />`]), ["library"])).toEqual([]);
  });

  test("without the host's list of missing files the check stays silent", async () => {
    const graph = await loadProject(entry, memoryHost({ [entry]: source([planned], [`<Clip ref="visual-desk" on="one" offset="1s" />`]) }, root));
    expect(editorialDiagnostics(compile(graph, facts), facts).filter((diagnostic) => diagnostic.code === "VML_SHOT_NOT_FILMED")).toEqual([]);
  });
});
