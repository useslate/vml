import { describe, expect, test } from "vitest";
import { applySourcePatches, compile, loadProject, lowerTimelinePatch, renderVmlText, toNumber, toRenderGraph, type HostFacts, type PlanOperation } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const main = projectFile(root, "main.vml");

async function open(source: string, facts?: HostFacts) {
  const graph = await loadProject(main, memoryHost({ [main]: source }, root));
  return { graph, plan: compile(graph, facts) };
}

/** What `source` plays once the item `uid` is cut in two at `frame`. */
async function split(source: string, uid: string, frame: number, facts?: HostFacts) {
  const { graph, plan } = await open(source, facts);
  const operationId = plan.sequences[0]?.operations.find((operation) => operation.uid === uid)?.id ?? "";
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId, frame }));
  expect(result.diagnostics).toEqual([]);
  return (await open(result.files[main] ?? "", facts)).plan.sequences[0]?.operations ?? [];
}

const over = (item: string) => `<Sequence id="main" fps={30}><Storyline><Title id="base" duration="10s">Base</Title></Storyline>${item}</Sequence>`;

describe.each(["Title", "Text"] as const)("the words of a <%s>", (kind) => {
  test("are what was typed, and are written the same again", async () => {
    for (const typed of ["I <3 this", "a > b", "{x} & {y}", "&lt;", "&amp;", "&amp;lt;", "&nbsp;", "&#39;", "&#x27;", "&&lt;;", "Q&A", "R&D; more", "&", "&<b>", "</Text>", "{/* no */}", `"quoted" 'too'`, "é 🎉"]) {
      const written = renderVmlText(typed);
      const { plan } = await open(over(`<${kind} uid="words" on="base" duration="2s">${written}</${kind}>`));
      const text = plan.sequences[0]?.operations.find((operation) => operation.uid === "words")?.text;
      expect(text).toBe(typed);
      expect(toRenderGraph(plan).layers.map((layer) => layer.text)).toContain(typed);
      expect(renderVmlText(text ?? "")).toBe(written);
    }
    expect(["Q&A", "R&D; more", "é 🎉"].map(renderVmlText)).toEqual(["Q&A", "R&amp;D; more", "é 🎉"]);
  });

  test("keep their lines and their characters together", async () => {
    const typed = "a < b\n&lt; & {c}";
    const { plan } = await open(over(`<${kind} uid="words" on="base" duration="2s">${renderVmlText(typed)}<Typography wrap="pre-line" /></${kind}>`));
    expect(plan.sequences[0]?.operations.find((operation) => operation.uid === "words")?.text).toBe(typed);
  });

  test("are in both pieces of it cut in two, coming in once and leaving once", async () => {
    const { graph, plan } = await open(over(`<${kind} uid="words" on="base" offset="1s" duration="4s" class="enter-pop push-in exit-fade">I &lt;3 this<Typography fontSize={90} /><Animate property="opacity"><Keyframe at="0s" value={0} /><Keyframe at="4s" value={1} /></Animate></${kind}>`));
    const operationId = plan.sequences[0]?.operations.find((operation) => operation.uid === "words")?.id ?? "";
    const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId, frame: 60 }));
    expect(result.diagnostics).toEqual([]);
    const pieces = (await open(result.files[main] ?? "")).plan.sequences[0]?.operations.filter((operation) => operation.track === "connected") ?? [];
    expect(pieces.map((piece) => [toNumber(piece.start), toNumber(piece.duration), piece.text, piece.typography?.fontSize, piece.effects.map((effect) => effect.style), piece.animations?.[0]?.keys.map((key) => key.value)])).toEqual([
      [1, 1, "I <3 this", 90, ["pop", "push-in"], [0, 0.25]],
      [2, 3, "I <3 this", 90, ["push-in", "fade"], [0.25, 1]]
    ]);
    expect(new Set(pieces.map((piece) => piece.uid)).size).toBe(2);
  });

  test("cut in two leave what hangs on them where it was, as long as it was", async () => {
    const facts: HostFacts = { assets: { take: { duration: "10s" } } };
    const hung = `<Title uid="short" on="base" offset="1s" duration="1s">A</Title><Title uid="across" on="base" offset="3s" duration="4s">B</Title><Title uid="late" on="base" offset="6s" duration="1s">C</Title>
      <Title uid="whole" on="base">D</Title><Text uid="half" on="base" offset="5s">E</Text><Clip uid="footage" ref="take" on="base" offset="6s" class="p-1" />`;
    const source = `<Asset id="take" file="./take.mp4" /><Sequence id="main" fps={30}><Storyline><${kind} id="base" uid="base" duration="10s">Base</${kind}></Storyline>${hung}</Sequence>`;
    const places = (operations: readonly PlanOperation[]) => operations.filter((operation) => operation.track === "connected").map((operation) => [operation.uid, toNumber(operation.start), toNumber(operation.duration)]);
    const before = places((await open(source, facts)).plan.sequences[0]?.operations ?? []);
    expect(before).toEqual([["short", 1, 1], ["across", 3, 4], ["late", 6, 1], ["whole", 0, 10], ["half", 5, 10], ["footage", 6, 10]]);
    const after = await split(source, "base", 150, facts);
    expect(places(after)).toEqual(before);
    // Each hangs on the piece it starts over, so it goes along with that one.
    expect(after.filter((operation) => operation.track === "connected").map((operation) => operation.anchorHook)).toEqual(["base", "base", "base_2", "base", "base_2", "base_2"]);
  });

  test("are cut in two where their place is written in frames", async () => {
    for (const [duration, second] of [["", 8.5], [`duration="4s"`, 2.5]] as const) {
      const pieces = (await split(over(`<${kind} uid="words" on="base" offset="15f" ${duration}>Hi</${kind}>`), "words", 60)).filter((operation) => operation.track === "connected");
      expect(pieces.map((piece) => [toNumber(piece.start), toNumber(piece.duration)])).toEqual([[0.5, 1.5], [2, second]]);
    }
  });

  test("with a number no character has are as they were written", async () => {
    for (const code of ["&#1114112;", "&#x110000;", "&#99999999999999999999;", "&#xD800;", "&#0;"]) {
      const { plan } = await open(over(`<${kind} uid="words" on="base" duration="2s">a ${code} &#65;</${kind}>`));
      expect(plan.sequences[0]?.operations.find((operation) => operation.uid === "words")?.text).toBe(`a ${code} A`);
      const written = renderVmlText(code);
      const again = await open(over(`<${kind} uid="words" on="base" duration="2s">${written}</${kind}>`));
      expect(again.plan.sequences[0]?.operations.find((operation) => operation.uid === "words")?.text).toBe(code);
    }
  });
});

test("a piece left with no motion has no class", async () => {
  const { graph, plan } = await open(over(`<Text on="base" duration="4s" class="enter-fade">Hi</Text>`));
  const operationId = plan.sequences[0]?.operations.find((operation) => operation.kind === "text")?.id ?? "";
  const text = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId, frame: 60 })).files[main] ?? "";
  expect(text.match(/class="[^"]*"/g)).toEqual([`class="enter-fade"`]);
});

test("a transcript's words stay as they are written", async () => {
  const graph = await loadProject(main, memoryHost({
    [main]: `<Asset id="take" file="./take.mp4" transcript="./take.vmlt" /><Sequence id="main"><Storyline><Clip ref="take" segment="s1" /></Storyline></Sequence>`,
    [projectFile(root, "take.vmlt")]: `<Segment id="s1" range="0s..2s">fish &amp; chips</Segment>`
  }, root));
  const facts: HostFacts = { assets: { take: { duration: "2s" } }, transcripts: { take: { words: ["fish", "&amp;", "chips"].map((text, at) => ({ text, start: { num: at, den: 2 }, end: { num: at + 1, den: 2 } })) } } };
  expect(compile(graph, facts).sequences[0]?.hooks[0]?.text).toBe("fish &amp; chips");
});
