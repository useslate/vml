import { describe, expect, test } from "vitest";
import { applySourcePatches, check, compile, loadProject, lowerTimelinePatch, relabelStoryPatches, storyEditPatches, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const facts: HostFacts = { assets: { take: { duration: "60s" }, broll: { duration: "20s" } } };

function project(storyline: string[], connected: string[]): string {
  return [
    `<Asset id="take" file="./take.mov" />`,
    `<Asset id="broll" file="./broll.mov" />`,
    `<Sequence id="main">`,
    `  <Storyline>`,
    ...storyline.map((line) => `    ${line}`),
    `  </Storyline>`,
    ...connected.map((line) => `  ${line}`),
    `</Sequence>`
  ].join("\n");
}

async function load(storyline: string[], connected: string[]) {
  const graph = await loadProject(entry, memoryHost({ [entry]: project(storyline, connected) }, root));
  expect(check(graph, facts).filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
  return graph;
}

/** The lines of the sequence after the patches, and that the project still compiles. */
async function after(graph: Awaited<ReturnType<typeof load>>, patches: Parameters<typeof applySourcePatches>[1]): Promise<string[]> {
  const result = applySourcePatches(graph, patches);
  expect(result.diagnostics).toEqual([]);
  const source = result.files[entry]!;
  const next = await loadProject(entry, memoryHost({ [entry]: source }, root));
  expect(check(next, facts).filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
  const lines = source.split("\n").map((line) => line.trim());
  return lines.slice(lines.indexOf(`<Sequence id="main">`) + 1, lines.indexOf("</Sequence>")).filter((line) => line !== "<Storyline>" && line !== "</Storyline>" && line !== "");
}

const overA = `<Clip ref="broll" range="0s..2s" on="a" assignment="v1" />`;
const overFirst = `<Clip ref="broll" range="2s..4s" on="first" />`;

describe("what hangs on a paragraph", () => {
  test("goes with the paragraph when the paragraph is removed", async () => {
    const graph = await load([`<Draft block="a" text={"One."} />`, `<Draft block="b" text={"Two."} />`], [overA]);

    expect(await after(graph, storyEditPatches(graph, "main", [{ kind: "remove", block: "a" }]))).toEqual([`<Draft block="b" text={"Two."} />`]);
  });

  test("follows the paragraph to its new id", async () => {
    const graph = await load([`<Draft block="a" text={"One."} />`], [overA]);

    expect(await after(graph, relabelStoryPatches(graph, "main", (block) => `${block}-2`))).toEqual([
      `<Draft block="a-2" text={"One."} />`,
      `<Clip ref="broll" range="0s..2s" on="a-2" assignment="v1" />`
    ]);
  });

  test("stays when one of the paragraph's clips is deleted, and goes with the last of them", async () => {
    const storyline = [`<Clip ref="take" id="first" range="0s..2s" block="a" />`, `<Clip ref="take" range="4s..6s" block="a" />`];
    const graph = await load(storyline, [overA, overFirst]);
    const plan = compile(graph, facts);
    const [first, second] = plan.sequences[0]!.operations.filter((operation) => operation.track === "storyline");

    // The first clip goes with what hung on its own hook; what hung on the paragraph stays on it.
    const withoutFirst = await after(graph, lowerTimelinePatch(graph, plan, { kind: "deleteItem", sequenceId: "main", operationId: first!.id }));
    expect(withoutFirst).toEqual([storyline[1], overA]);

    const onlySecond = await load([storyline[1]!], [overA]);
    const last = compile(onlySecond, facts);
    expect(await after(onlySecond, lowerTimelinePatch(onlySecond, last, { kind: "deleteItem", sequenceId: "main", operationId: second!.id.replace(/\d+$/, "0") }))).toEqual([]);
  });

  test("goes with the paragraph whatever it is: anchored sound, a beat that follows it, and what hangs on that beat", async () => {
    const sound = `<Audio ref="broll" role="sfx" on="a" />`;
    const beat = `<Beat id="then" after="a" />`;
    const onBeat = `<Clip ref="broll" range="4s..5s" on="then" />`;
    const graph = await load([`<Draft block="a" text={"One."} />`, `<Draft block="b" text={"Two."} />`], [overA, sound, beat, onBeat]);

    expect(await after(graph, storyEditPatches(graph, "main", [{ kind: "remove", block: "a" }]))).toEqual([`<Draft block="b" text={"Two."} />`]);
    expect(await after(graph, relabelStoryPatches(graph, "main", (block) => (block === "a" ? "a-2" : block)))).toEqual([
      `<Draft block="a-2" text={"One."} />`,
      `<Draft block="b" text={"Two."} />`,
      `<Clip ref="broll" range="0s..2s" on="a-2" assignment="v1" />`,
      `<Audio ref="broll" role="sfx" on="a-2" />`,
      `<Beat id="then" after="a-2" />`,
      onBeat
    ]);
  });

  test("deleting the final paragraph clip removes beats and their transitive visuals", async () => {
    const graph = await load([`<Clip ref="take" id="first" range="0s..2s" block="a" />`], [
      `<Beat id="then" after="a" />`,
      `<Beat id="later" after="then" />`,
      `<Clip ref="broll" range="0s..1s" on="later" />`,
      `<Audio ref="broll" role="sfx" on="then" />`
    ]);
    const plan = compile(graph, facts);
    const clip = plan.sequences[0]!.operations.find((operation) => operation.track === "storyline")!;

    expect(await after(graph, lowerTimelinePatch(graph, plan, { kind: "deleteItem", sequenceId: "main", operationId: clip.id }))).toEqual([]);
  });

  test("leaves an authored hook its name when a paragraph has the same id", async () => {
    const graph = await load([`<Draft block="intro" duration="4s" text={"One."} />`], [`<Beat id="intro" at="1s" />`, `<Clip ref="broll" range="0s..1s" on="intro" />`]);

    const sequence = compile(graph, facts).sequences[0]!;
    expect(sequence.hooks.filter((hook) => hook.id === "intro")).toHaveLength(1);
    // The clip hangs on the beat, as it did before paragraphs were hooks.
    expect(sequence.operations.find((operation) => operation.track === "connected")?.start).toEqual({ num: 1, den: 1 });
  });

  test("is not what a paragraph's only clip hangs on when that clip is taken off the storyline", async () => {
    const graph = await load([`<Clip ref="take" id="first" range="0s..2s" block="a" />`, `<Clip ref="take" range="4s..6s" block="b" />`], []);
    const plan = compile(graph, facts);
    const second = plan.sequences[0]!.operations[1]!;

    const lines = await after(graph, lowerTimelinePatch(graph, plan, { kind: "moveItem", sequenceId: "main", operationId: second.id, frame: 75, toTrack: "connected" }));
    expect(lines.at(-1)).toContain(`on="first"`);
  });

  test("stays hung on its paragraph when it is moved within it", async () => {
    const graph = await load([`<Clip ref="take" id="first" range="0s..4s" block="a" />`], [overA]);
    const plan = compile(graph, facts);
    const visual = plan.sequences[0]!.operations.find((operation) => operation.track === "connected")!;

    const lines = await after(graph, lowerTimelinePatch(graph, plan, { kind: "moveItem", sequenceId: "main", operationId: visual.id, frame: 30 }));
    expect(lines.at(-1)).toContain(`on="a"`);
  });

  test("stays over what was written when the paragraph's only clip is deleted", async () => {
    const graph = await load([`<Draft block="a" text={"One."} />`, `<Clip ref="take" range="0s..2s" block="a" />`], [overA]);
    const plan = compile(graph, facts);
    const clip = plan.sequences[0]!.operations.find((operation) => operation.kind === "clip" && operation.track === "storyline")!;

    expect(await after(graph, lowerTimelinePatch(graph, plan, { kind: "deleteItem", sequenceId: "main", operationId: clip.id }))).toEqual([`<Draft block="a" text={"One."} />`, overA]);
  });
});
