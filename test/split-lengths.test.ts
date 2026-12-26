import { describe, expect, test } from "vitest";
import { applySourcePatches, compile, loadProject, lowerTimelinePatch, rational, toNumber, type HostFacts, type TimelinePatch } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const main = projectFile(root, "main.vml");
const facts: HostFacts = {
  assets: { take: { duration: "10s", hasVideo: true, hasAudio: true }, said: { duration: "10s", hasVideo: true, hasAudio: true }, shot: { duration: "10s", hasVideo: true, hasAudio: true }, song: { duration: "10s", hasAudio: true } },
  transcripts: { [projectFile(root, "said.vmlt")]: { words: Array.from({ length: 10 }, (_, at) => ({ text: `word${at}`, start: rational(at), end: rational(at + 1) })) } }
};
const said = `<Segment id="base">${Array.from({ length: 10 }, (_, at) => `word${at}`).join(" ")}</Segment>`;
const child = `<Sequence id="child"><Storyline><Clip ref="shot" range="0s..3s" /><Clip id="shot" ref="shot" range="3s..8s" /><Clip ref="shot" range="8s..10s" /></Storyline><Beat id="goal" on="shot" export={true} /></Sequence>`;

/** What hangs on `item` before and after a cut in it: `uid: [start, duration, source start]`. */
async function cut(item: string, hung: string, patch: { split: number; all?: boolean } | { from: number; to: number }) {
  const open = async (text: string) => {
    const graph = await loadProject(main, memoryHost({ [main]: text, [projectFile(root, "said.vmlt")]: said, [projectFile(root, "child.vml")]: `<Asset id="shot" file="./shot.mp4" />${child}` }, root));
    return { graph, plan: compile(graph, facts) };
  };
  const source = `import Child from "./child.vml"
import Said from "./said.vmlt"
<Asset id="take" file="./take.mp4"><Moment id="goal" range="3s..8s">goal</Moment></Asset><Asset id="said" file="./said.mp4" transcript="./said.vmlt" /><Asset id="song" file="./song.mp3" /><Asset id="pic" file="./pic.png" />
<Sequence id="main" fps={30}>${/^<(Audio|Image)/.test(item) ? `<Storyline><Title id="floor" duration="12s">F</Title></Storyline>${item}` : `<Storyline>${item}</Storyline>`}${hung}</Sequence>`;
  const { graph, plan } = await open(source);
  const places = (at: typeof plan) => Object.fromEntries(at.sequences.find((sequence) => sequence.id === "main")!.operations
    .filter((operation) => operation.uid?.startsWith("on-")).map((operation) => [operation.uid, [toNumber(operation.start), toNumber(operation.duration), ...(operation.source?.range ? [toNumber(operation.source.range.start)] : [])]]));
  const operation = plan.sequences.find((sequence) => sequence.id === "main")!.operations.find((candidate) => candidate.uid === "base" || candidate.transcript?.segment === "base")!;
  const target = { sequenceId: "main", operationId: operation.id };
  const lowered: TimelinePatch = "split" in patch ? patch.all ? { kind: "splitItems", sequenceId: "main", operationIds: plan.sequences.find((sequence) => sequence.id === "main")!.operations.map((candidate) => candidate.id), frame: patch.split * 30 } : { kind: "splitItem", ...target, frame: patch.split * 30 } : { kind: "cutRangeInItem", ...target, range: { start: rational(patch.from), end: rational(patch.to) } };
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, lowered, facts));
  expect(result.diagnostics).toEqual([]);
  const after = await open(result.files[main]!);
  return { before: places(plan), after: places(after.plan), text: result.files[main]! };
}

const HUNG = `<Title uid="on-whole" on="base">A</Title><Text uid="on-late" on="base" offset="6s">B</Text><Clip uid="on-footage" ref="take" on="base" offset="1s" class="p-1" /><Title uid="on-own" on="base" offset="1s" duration="2s">C</Title>`;

describe.each([
  ["a clip", `<Clip id="base" uid="base" ref="take" range="0s..10s" />`],
  ["a clip that says a segment", `<Clip uid="base" ref="said" segment="base" />`],
  ["the transcript's own line", `<Transcript ref={Said} />`],
  ["a sound", `<Audio id="base" uid="base" ref="song" role="sfx" on="floor" range="0s..10s" />`],
  ["a placed sequence", `<Child id="base" uid="base" />`],
  ["a title", `<Title id="base" uid="base" duration="10s">T</Title>`],
  ["a photo", `<Image id="base" uid="base" ref="pic" on="floor" duration="10s" />`]
])("what hangs on %s and takes its length from it", (name, item) => {
  test("lasts as long once it is split", async () => {
    const { before, after } = await cut(item, HUNG, { split: 5 });
    expect(before["on-whole"]).toEqual([0, 10]);
    expect(Object.fromEntries(Object.entries(after).map(([uid, place]) => [uid, place.slice(0, 2)]))).toEqual(Object.fromEntries(Object.entries(before).map(([uid, place]) => [uid, place.slice(0, 2)])));
    expect(after["on-footage"]).toEqual([1, 10, 0]);
  });

  test("is cut in two with it when both are split", async () => {
    const { after } = await cut(item, `<Title uid="on-whole" on="base" offset="1s">A</Title><Clip uid="on-footage" ref="take" on="base" /><Text uid="on-late" on="base" offset="6s">B</Text>`, { split: 5, all: true });
    expect(after).toEqual({ "on-whole": [1, 4], "on-whole_2": [5, 6], "on-footage": [0, 5, 0], "on-footage_2": [5, 5, 5], "on-late": [6, 10] });
  });

  // A range is cut out of what plays, not out of words.
  if (name !== "a title" && name !== "a photo") test("loses only the stretch cut away under it", async () => {
    const { after } = await cut(item, HUNG, { from: 4, to: 6 });
    expect(after).toEqual({ "on-whole": [0, 8], "on-late": [4, 10], "on-footage": [1, 8, 0], "on-own": [1, 2] });
  });
});

// Both the clip and the placed sequence have a stretch from 3s to 8s named `goal`.
describe.each([
  ["a moment of a clip", `<Clip id="base" uid="base" ref="take" range="0s..10s" />`, "base.goal"],
  ["what a placed sequence lends", `<Child id="base" uid="base" />`, "base.goal"]
])("what hangs on %s", (_, item, anchor) => {
  const hung = `<Title uid="on-it" on="${anchor}">A</Title>`;
  test("lasts as long once a split goes through it", async () => {
    expect((await cut(item, hung, { split: 5 })).after).toEqual({ "on-it": [3, 5] });
  });
  test("loses only what is cut away under it", async () => {
    expect((await cut(item, hung, { from: 4, to: 6 })).after).toEqual({ "on-it": [3, 3] });
  });
  test("still takes its length from it when the split is elsewhere", async () => {
    const { after, text } = await cut(item, hung, { split: 9 });
    expect(after).toEqual({ "on-it": [3, 5] });
    expect(text).not.toContain("duration=");
  });
});

test("footage hung on a clip keeps the part it played, at any speed and backwards", async () => {
  const item = `<Clip id="base" uid="base" ref="take" range="0s..5s" />`;
  const hung = `<Clip uid="on-fast" ref="take" on="base" speed="200%" /><Clip uid="on-back" ref="take" on="base" playback="reverse" />`;
  const { before, after } = await cut(item, hung, { split: 2 });
  expect(after).toEqual({ "on-fast": [...before["on-fast"]!, 0], "on-back": [...before["on-back"]!, 0] });
  // Backwards, the end of the footage plays first.
  expect((await cut(item, hung, { from: 2, to: 4 })).after).toEqual({ "on-fast": [0, 2, 0], "on-back": [0, 3, 2] });
});

test("a cut off one end takes from what lasts as long as the clip, as a trim does", async () => {
  const { after, text } = await cut(`<Clip id="base" uid="base" ref="take" range="0s..10s" />`, `<Title uid="on-whole" on="base">A</Title>`, { from: 7, to: 10 });
  expect(after).toEqual({ "on-whole": [0, 7] });
  expect(text).not.toContain("duration=");
});
