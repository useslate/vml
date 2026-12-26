import { describe, expect, test } from "vitest";
import { applySourcePatches, compile, editorialDiagnostics, loadProject, parseDocument, type HostFacts, type ProjectGraph } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const facts: HostFacts = { assets: { a: { duration: "20s" }, b: { duration: "20s" }, c: { duration: "20s" } } };

// Storyline: two A-roll clips, so the cut sits at 4s. Connected B-roll is anchored on "one".
function source(broll: string[]): string {
  return [
    `<Asset id="a" file="./a.mp4" />`,
    `<Asset id="b" file="./b.mp4" />`,
    `<Asset id="c" file="./c.mp4" />`,
    `<Sequence id="main">`,
    `  <Storyline>`,
    `    <Clip id="one" ref="a" range="0s..4s" />`,
    `    <Clip id="two" ref="a" range="10s..16s" />`,
    `  </Storyline>`,
    ...broll.map((line) => `  ${line}`),
    `</Sequence>`
  ].join("\n");
}

async function diagnose(text: string) {
  const graph = await loadProject(entry, memoryHost({ [entry]: text }, root));
  return { graph, diagnostics: editorialDiagnostics(compile(graph, facts), facts) };
}

function reparse(text: string): ProjectGraph {
  const document = parseDocument(entry, text);
  return { entry, documents: new Map([[entry, document]]), diagnostics: document.diagnostics };
}

describe("editorial warnings", () => {
  test("B-roll that ends just before a cut is proposed to end on the cut", async () => {
    const { graph, diagnostics } = await diagnose(source([`<Clip ref="b" range="1s..3.8s" on="one" offset="1s" />`]));
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_OVERLAY_ENDS_BEFORE_CUT"]);
    const fixed = applySourcePatches(graph, diagnostics[0]!.fix!).files[entry]!;
    expect(fixed).toContain('range="1s..4s"');
    expect(editorialDiagnostics(compile(reparse(fixed), facts), facts)).toEqual([]);
  });

  test("a sped-up shot's tail is extended in source time, at its speed", async () => {
    const { graph, diagnostics } = await diagnose(source([`<Clip ref="b" range="2s..7.6s" speed="2" on="one" offset="1s" />`]));
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_OVERLAY_ENDS_BEFORE_CUT"]);
    const fixed = applySourcePatches(graph, diagnostics[0]!.fix!).files[entry]!;
    expect(fixed).toContain('range="2s..8s"');
    expect(editorialDiagnostics(compile(reparse(fixed), facts), facts)).toEqual([]);
  });

  test("offers no range fix for a padded shot, whose compiled range is not the authored one", async () => {
    const { diagnostics } = await diagnose(source([`<Clip ref="b" range="1s..3.2s" class="p-0.2" on="one" offset="1s" />`]));
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_OVERLAY_ENDS_BEFORE_CUT"]);
    expect(diagnostics[0]!.fix).toBeUndefined();
  });

  test("a sub-second gap between two B-roll shots is proposed closed", async () => {
    const { graph, diagnostics } = await diagnose(source([
      `<Clip ref="b" range="0s..1s" on="one" offset="0.5s" />`,
      `<Clip ref="c" range="0s..1s" on="one" offset="1.8s" />`
    ]));
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_OVERLAY_GAP"]);
    const fixed = applySourcePatches(graph, diagnostics[0]!.fix!).files[entry]!;
    expect(fixed).toContain('<Clip ref="b" range="0s..1.3s"');
  });

  test("B-roll that starts just after a cut is proposed to start on it, keeping its anchor", async () => {
    const { graph, diagnostics } = await diagnose(source([`<Clip ref="b" range="2s..4s" on="two" offset="0.3s" />`]));
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_OVERLAY_STARTS_AFTER_CUT"]);
    const fixed = applySourcePatches(graph, diagnostics[0]!.fix!).files[entry]!;
    expect(fixed).toContain('range="1.7s..4s"');
    expect(fixed).toContain('offset="0s"');
  });

  test("a component scene that starts just after a cut is stretched back onto it", async () => {
    const text = source([`<Component name="stat-grid" on="two" offset="0.9s" duration="4.8s" />`]);
    const { graph, diagnostics } = await diagnose(text);
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_OVERLAY_STARTS_AFTER_CUT"]);
    const fixed = applySourcePatches(graph, diagnostics[0]!.fix!).files[entry]!;
    expect(fixed).toContain('offset="0s" duration="5.7s"');
  });

  test("offers no fix when the source has no frames to extend into", async () => {
    const { diagnostics } = await diagnose(source([`<Clip ref="b" range="17.2s..19.9s" on="one" offset="1s" />`]));
    expect(diagnostics).toEqual([expect.objectContaining({ code: "VML_OVERLAY_ENDS_BEFORE_CUT", severity: "warning" })]);
    expect(diagnostics[0]!.fix).toBeUndefined();
  });

  test("covering the cut or clearing it by a breath is fine", async () => {
    const { diagnostics } = await diagnose(source([
      `<Clip ref="b" range="0s..2s" on="one" offset="3s" />`,
      `<Clip ref="c" range="0s..1s" on="one" offset="0.5s" />`
    ]));
    expect(diagnostics).toEqual([]);
  });
});

describe("the same warnings of a short", () => {
  const judge = async (broll: string[], about?: (name: string | undefined) => boolean) => {
    const text = source(broll);
    const graph = await loadProject(entry, memoryHost({ [entry]: text }, root));
    const judging = { short: true, ...(about ? { about: (operation: { semanticId?: string }) => about(operation.semanticId) } : {}) };
    return { graph, diagnostics: editorialDiagnostics(compile(graph, facts), facts, undefined, judging) };
  };

  test("a shot of two thirds of a second between two others is a shot, and a blink is not", async () => {
    const between = (offset: string) => [`<Clip ref="b" range="0s..1s" on="one" offset="0s" />`, `<Clip ref="c" range="0s..4s" on="one" offset="${offset}" />`];
    expect((await judge(between("1.6s"))).diagnostics).toEqual([]);
    expect((await judge(between("1.2s"))).diagnostics.map(({ code }) => code)).toEqual(["VML_OVERLAY_GAP"]);
    expect((await diagnose(source(between("1.6s")))).diagnostics.map(({ code }) => code)).toEqual(["VML_OVERLAY_GAP"]);
  });

  test("a photo is held to it like a clip, and a component isn't", async () => {
    const { graph, diagnostics } = await judge([`<Image ref="b" on="one" offset="2s" duration="1.8s" />`]);
    expect(diagnostics.map(({ code }) => code)).toEqual(["VML_OVERLAY_ENDS_BEFORE_CUT"]);
    expect(applySourcePatches(graph, diagnostics[0]!.fix!).files[entry]).toContain('offset="2s" duration="2s"');
    expect((await judge([`<Component name="stamp" on="one" offset="2s" duration="1.8s" />`])).diagnostics).toEqual([]);
  });

  test("says nothing of what it wasn't asked about", async () => {
    const lines = [`<Clip id="mine" ref="b" range="1s..3.8s" on="one" offset="1s" />`, `<Clip id="theirs" ref="c" range="0s..2s" on="two" offset="0.4s" />`];
    expect((await judge(lines)).diagnostics.map(({ code }) => code)).toEqual(["VML_OVERLAY_ENDS_BEFORE_CUT", "VML_OVERLAY_STARTS_AFTER_CUT"]);
    expect((await judge(lines, (name) => name === "mine")).diagnostics.map(({ code }) => code)).toEqual(["VML_OVERLAY_ENDS_BEFORE_CUT"]);
  });

  test("a blink after one of theirs is told of the shot that follows, which starts sooner", async () => {
    const lines = [`<Clip id="theirs" ref="b" range="0s..1s" on="one" offset="0s" />`, `<Clip id="mine" ref="c" range="1s..3s" on="one" offset="1.2s" />`];
    const { graph, diagnostics } = await judge(lines, (name) => name === "mine");
    expect(diagnostics.map(({ code, range }) => [code, range?.start.line])).toEqual([["VML_OVERLAY_GAP", 10]]);
    const fixed = applySourcePatches(graph, diagnostics[0]!.fix!).files[entry]!;
    expect(fixed).toContain(lines[0]);
    expect(fixed).toContain('range="0.8s..3s" on="one" offset="1s"');
    expect((await judge(lines, (name) => name === "theirs")).diagnostics.map(({ code, range }) => [code, range?.start.line])).toEqual([["VML_OVERLAY_GAP", 9]]);
    expect((await judge(lines, () => false)).diagnostics).toEqual([]);
  });

  test("a line over one of theirs is told of by itself, and theirs isn't shortened", async () => {
    const line = (id: string, offset: string) => `<Text id="${id}" on="one" offset="${offset}" duration="2s">hello there</Text>`;
    const { diagnostics } = await judge([line("theirs", "0s"), line("mine", "1s")], (name) => name === "mine");
    expect(diagnostics.map(({ code, fix, range }) => [code, fix, range?.start.line])).toEqual([["VML_TEXT_COLLISION", undefined, 10]]);
  });
});

// A montage over a <Gap>: two shots hung on the bed's first moment (the Gap's start), and the texts given.
function montage(lines: string[], { gap = "4s", first = "0s" } = {}): string {
  return [
    `<Output profile="vertical-1080p30" />`,
    `<Asset id="a" file="./a.m4a"><Moment id="m0" at="0s" /></Asset>`,
    `<Asset id="b" file="./b.mp4" />`,
    `<Asset id="c" file="./c.mp4" />`,
    `<Sequence id="main">`,
    `  <Storyline>`,
    `    <Gap duration="${gap}" />`,
    `  </Storyline>`,
    `  <Clip ref="b" range="0s..2s" on="bed.m0" offset="${first}" />`,
    `  <Clip ref="c" range="0s..2s" on="bed.m0" offset="2s" />`,
    ...lines.map((line) => `  ${line}`),
    `  <Audio id="bed" ref="a" role="bed" range="0s..${gap}" />`,
    `</Sequence>`
  ].join("\n");
}

const text = (words: string, at: string, duration: string, y: number, size = 46) =>
  `<Text on="bed.m0" offset="${at}" duration="${duration}">${words}<Typography fontSize={${size}} /><Transform x={0} y={${y}} /></Text>`;

describe("what the picture shows", () => {
  test("a label still up when the next one starts at the same height is proposed to end there", async () => {
    const { graph, diagnostics } = await diagnose(montage([text("stretching", "0s", "1.6s", 0.05), text("filling the kettle", "1s", "1.6s", 0.05)]));
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_TEXT_COLLISION"]);
    expect(diagnostics[0]!.message).toContain('"stretching" and "filling the kettle" are on screen together from 1.00s to 1.60s');
    const fixed = applySourcePatches(graph, diagnostics[0]!.fix!).files[entry]!;
    expect(fixed).toContain('offset="0s" duration="1s"');
    expect(editorialDiagnostics(compile(reparse(fixed), facts), facts)).toEqual([]);
  });

  test("a label inside a title's wrapped lines collides with it; one below them does not", async () => {
    const title = text("A day in a life of a software engineer", "0s", "2.6s", 0.07, 56);
    const inside = await diagnose(montage([title, text("stretching", "1s", "1s", 0.09)]));
    expect(inside.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_TEXT_COLLISION"]);
    const below = await diagnose(montage([title, text("stretching", "1s", "1s", 0.37)]));
    expect(below.diagnostics).toEqual([]);
  });

  test("labels that meet on a beat and share its frame do not collide", async () => {
    const { diagnostics } = await diagnose(montage([text("breakfast", "0s", "2.2s", 0.37), text("coffee break", "2.18s", "1.8s", 0.37)]));
    expect(diagnostics).toEqual([]);
  });

  test("labels side by side at one height, or one switched off, do not collide", async () => {
    const left = `<Text on="bed.m0" duration="2s">before<Typography fontSize={46} /><Transform x={-0.25} y={0.37} /></Text>`;
    const right = `<Text on="bed.m0" duration="2s">after<Typography fontSize={46} /><Transform x={0.25} y={0.37} /></Text>`;
    expect((await diagnose(montage([left, right]))).diagnostics).toEqual([]);
    const off = `<Text on="bed.m0" duration="2s" enabled={false}>after<Typography fontSize={46} /><Transform x={0} y={0.37} /></Text>`;
    expect((await diagnose(montage([text("before", "0s", "2s", 0.37), off]))).diagnostics).toEqual([]);
  });

  test("lines stacked a line apart, as a break is written, stand together", async () => {
    const { diagnostics } = await diagnose(montage([text("8:50 am", "0s", "2s", 0.3, 64), text("prep for standup", "0s", "2s", 0.3 + 64 / 1920, 64)]));
    expect(diagnostics).toEqual([]);
  });

  test("a montage that starts a beat into its Gap opens on black", async () => {
    const { diagnostics } = await diagnose(montage([], { first: "0.16s" }));
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_BLACK_FRAMES"]);
    expect(diagnostics[0]!.message).toContain("black from 0.00s to 0.16s");
  });

  test("a Gap with nothing laid over it yet is a cut still to come, not black frames", async () => {
    const { diagnostics } = await diagnose(montage([]).replace(/  <Clip ref="[bc]".*\n/g, ""));
    expect(diagnostics).toEqual([]);
  });

  test("an adjustment over the whole Gap does not cover its black", async () => {
    const { diagnostics } = await diagnose(montage([`<Adjustment on="bed.m0" duration="4s" />`], { first: "0.16s" }));
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_BLACK_FRAMES"]);
  });

  test("a Gap that outlasts its last shot ends on black", async () => {
    const { diagnostics } = await diagnose(montage([], { gap: "4.5s" }));
    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual([expect.stringContaining("black from 4.00s to 4.50s")]);
  });

  test("black a shot leaves under a Gap that isn't asked about is told of the shot beside it", async () => {
    const graph = await loadProject(entry, memoryHost({ [entry]: montage([], { gap: "4.5s" }) }, root));
    const plan = compile(graph, facts);
    const shots = plan.sequences.flatMap(({ operations }) => operations).filter(({ track, kind }) => track === "connected" && kind === "clip");
    const told = (about: (typeof shots)[number] | undefined) =>
      editorialDiagnostics(plan, facts, undefined, { short: true, about: (operation) => operation === about }).filter(({ code }) => code === "VML_BLACK_FRAMES");
    const [first, last] = [shots[0], shots.at(-1)];
    expect(told(last)).toMatchObject([{ message: expect.stringContaining("Fill it with a shot."), range: last?.sourceMap }]);
    expect([told(first), told(undefined)]).toEqual([[], []]);
  });
});
