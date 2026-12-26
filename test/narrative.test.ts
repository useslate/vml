import { describe, expect, test } from "vitest";
import { compile, loadProject, narrativeHost, narrativeOf, projectStory, speechSourceOperation, spokenDuring, storyConflict, storylineWords, toNumber, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const child = projectFile(root, "a-roll.vml");
const transcript = projectFile(root, "take.vmlt");
const words = ["zero", "one", "two", "three", "four", "five", "six", "seven"];

// One word a second: the word said at source second n is words[n].
const facts: HostFacts = {
  assets: { take: { duration: "8s" } },
  transcripts: {
    [transcript]: { words: words.map((text, index) => ({ text, start: { num: index, den: 1 }, end: { num: index * 2 + 1, den: 2 } })) }
  }
};

async function project(main: string[], aRoll: string[]) {
  const graph = await loadProject(
    entry,
    memoryHost(
      {
        [entry]: [`import ARoll from "./a-roll.vml"`, `<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`, `<Sequence id="main">`, `  <Storyline>`, ...main, `  </Storyline>`, `</Sequence>`].join("\n"),
        [child]: [`<Sequence id="a-roll">`, `  <Storyline>`, ...aRoll, `  </Storyline>`, `</Sequence>`].join("\n"),
        [transcript]: words.join(" ")
      },
      root
    )
  );
  return graph;
}

const A_ROLL = [`    <Clip ref="take" range="2s..4s" block="p1" />`, `    <Clip ref="take" range="4s..6s" block="p2" />`];

describe("the narrative passes through a subcomp", () => {
  test("a trimmed subcomp tells the stretch it plays, in source seconds, between the parent's own paragraphs", async () => {
    const graph = await project([`    <Clip ref="take" range="0s..1s" block="intro" />`, `    <ARoll range="1s..3s" />`, `    <Draft block="outro" text={"The end."} />`], A_ROLL);
    const plan = compile(graph, facts);
    const story = projectStory(narrativeOf(plan, "main"), [{ id: "take" }]);
    expect(story.blocks.map((block) => (block.kind === "paragraph" ? [block.id, block.ranges.map((range) => [range.start, range.end])] : block.id))).toEqual([
      ["intro", [[0, 1000]]],
      ["p1", [[3000, 4000]]],
      ["p2", [[4000, 5000]]],
      ["outro", []]
    ]);
    // A trimmed clip says only what plays.
    expect(narrativeOf(plan, "main").operations.filter((operation) => operation.block === "p1").map((operation) => operation.text)).toEqual(["three"]);
    // The subcomp's own story is untouched: it still tells both paragraphs whole.
    expect(projectStory(narrativeOf(plan, "a-roll"), [{ id: "take" }]).blocks.map((block) => block.kind === "paragraph" && block.ranges)).toEqual([
      [{ asset: "take", start: 2000, end: 4000 }],
      [{ asset: "take", start: 4000, end: 6000 }]
    ]);
  });

  test("a scene over a subcomp hears its words at the time they play in the parent", async () => {
    const graph = await project([`    <Clip ref="take" range="0s..1s" block="intro" />`, `    <ARoll range="1s..3s" />`], A_ROLL);
    const plan = compile(graph, facts);
    const main = narrativeOf(plan, "main");
    const heard = spokenDuring(storylineWords(main), { start: { num: 1, den: 1 }, duration: { num: 2, den: 1 } });
    expect(heard.map((word) => [word.text, toNumber(word.start)])).toEqual([["three", 1], ["four", 2]]);
  });

  test("a scene over a subcomp hears every storyline item with words the subcomp hears, not only its story clips", async () => {
    const graph = await project([`    <ARoll />`], [`    <Clip ref="take" range="2s..4s" audio="off" />`]);
    const plan = compile(graph, facts);
    const span = { start: { num: 0, den: 1 }, duration: { num: 2, den: 1 } };
    const inChild = spokenDuring(storylineWords(narrativeOf(plan, "a-roll")), span).map((word) => word.text);
    expect(inChild).toEqual(["two", "three"]);
    expect(spokenDuring(storylineWords(narrativeOf(plan, "main")), span).map((word) => word.text)).toEqual(inChild);
  });

  test("a subcomp that says nothing stays one item", async () => {
    const graph = await project([`    <Clip ref="take" range="0s..1s" block="intro" />`, `    <ARoll />`], [`    <Gap duration="2s" />`]);
    const plan = compile(graph, facts);
    expect(narrativeOf(plan, "main")).toBe(plan.sequences.find((sequence) => sequence.id === "main"));
  });

  test("a paragraph told twice still plays, but its story can't sync: by a subcomp placed again, or by one id written in two files", async () => {
    // Compiles as before subcomps told their story; the story waits.
    const conflict = (graph: Awaited<ReturnType<typeof project>>) => storyConflict(compile(graph, facts))?.message;
    const twice = await project([`    <ARoll />`, `    <ARoll />`], A_ROLL);
    expect(conflict(twice)).toMatch(/plays twice/);
    expect(compile(twice, facts).sequences.find((sequence) => sequence.id === "main")?.operations.filter((operation) => operation.kind === "sequence")).toHaveLength(2);
    const shared = await project([`    <Clip ref="take" range="0s..1s" block="p1" />`, `    <ARoll />`], A_ROLL);
    expect(conflict(shared)).toMatch(/written in both/);
    const apart = await project(
      [`    <ARoll range="0s..2s" />`, `    <Clip ref="take" range="0s..1s" block="q" />`, `    <ARoll range="2s..4s" />`],
      [`    <Clip ref="take" range="2s..4s" block="p" />`, `    <Clip ref="take" range="4s..6s" block="p" />`]
    );
    expect(conflict(apart)).toMatch(/brings it back/);
    const headings = await project([`    <ARoll />`, `    <ARoll />`], [`    <Heading block="h" level={1} text={"Part one"} />`, `    <Gap duration="1s" />`]);
    expect(conflict(headings)).toMatch(/plays twice/);
    expect(storyConflict(compile(await project([`    <ARoll />`], A_ROLL), facts))).toBeUndefined();
  });

  test("two trims of one subcomp that only meet tell its paragraph once", async () => {
    const graph = await project([`    <ARoll range="0s..1s" />`, `    <ARoll range="1s..2s" />`], [`    <Clip ref="take" range="2s..4s" block="p" />`]);
    const plan = compile(graph, facts);
    expect(projectStory(narrativeOf(plan, "main"), [{ id: "take" }]).blocks).toEqual([{ id: "p", kind: "paragraph", text: "", ranges: [{ asset: "take", start: 2000, end: 4000 }] }]);
    // Each placement is its own item, named by the instance that plays it.
    const ids = narrativeOf(plan, "main").operations.map((operation) => operation.id);
    expect(new Set(ids).size).toBe(2);
  });

  test("a subcomp that takes no time still tells its heading in place", async () => {
    const graph = await project([`    <Clip ref="take" range="0s..1s" block="intro" />`, `    <ARoll />`], [`    <Heading block="h" level={1} text={"Part one"} />`]);
    const plan = compile(graph, facts);
    expect(projectStory(narrativeOf(plan, "main"), [{ id: "take" }]).blocks.map((block) => block.id)).toEqual(["intro", "h"]);
  });

  test("a heading-only subcomp keeps its place among headings at the same instant, and through a subcomp around it", async () => {
    const ordered = await project([`    <ARoll />`, `    <Heading block="root-h" level={1} text={"After"} />`], [`    <Heading block="h" level={1} text={"Part one"} />`]);
    expect(projectStory(narrativeOf(compile(ordered, facts), "main"), []).blocks.map((block) => block.id)).toEqual(["h", "root-h"]);

    const wrapper = projectFile(root, "wrapper.vml");
    const graph = await loadProject(
      entry,
      memoryHost(
        {
          [entry]: [`import Wrapper from "./wrapper.vml"`, `<Sequence id="main">`, `  <Storyline>`, `    <Wrapper />`, `  </Storyline>`, `</Sequence>`].join("\n"),
          [wrapper]: [`import ARoll from "./a-roll.vml"`, `<Sequence id="wrapper">`, `  <Storyline>`, `    <Draft block="d" text={"Said first."} />`, `    <ARoll />`, `  </Storyline>`, `</Sequence>`].join("\n"),
          [child]: [`<Sequence id="a-roll">`, `  <Storyline>`, `    <Heading block="h" level={1} text={"Part one"} />`, `  </Storyline>`, `</Sequence>`].join("\n")
        },
        root
      )
    );
    expect(projectStory(narrativeOf(compile(graph, {}), "main"), []).blocks.map((block) => block.id)).toEqual(["d", "h"]);
  });

  test("a recorded paragraph's written text plays only where its recording does", async () => {
    const graph = await project([`    <ARoll range="1s..2s" />`], [`    <Clip ref="take" range="2s..3s" block="p" />`, `    <Gap duration="1s" />`, `    <Draft block="p" text={"Written."} />`]);
    expect(projectStory(narrativeOf(compile(graph, facts), "main"), [{ id: "take" }]).blocks).toEqual([]);
  });

  test("a recorded paragraph's written text after another paragraph is not a second placement", async () => {
    const graph = await project(
      [`    <ARoll range="1s..4s" />`],
      [`    <Clip ref="take" range="0s..2s" block="p" />`, `    <Clip ref="take" range="2s..3s" block="q" />`, `    <Draft block="p" text={"Written."} />`, `    <Gap duration="1s" />`]
    );
    expect(projectStory(narrativeOf(compile(graph, facts), "main"), [{ id: "take" }]).blocks.map((block) => block.id)).toEqual(["p", "q"]);
  });

  test("a subcomp's item on the page stands in for the subcomp that plays it", async () => {
    const graph = await project([`    <Clip ref="take" range="0s..1s" block="intro" />`, `    <ARoll />`], A_ROLL);
    const plan = compile(graph, facts);
    const nested = narrativeOf(plan, "main").operations.find((operation) => operation.block === "p2");
    expect(narrativeHost(plan, "main", nested!.id)?.refSequenceId).toBe("a-roll");
    const own = narrativeOf(plan, "main").operations.find((operation) => operation.block === "intro");
    expect(narrativeHost(plan, "main", own!.id)?.id).toBe(own!.id);
  });

  test("a draft that takes no time is said in place, at the subcomp's end too", async () => {
    const graph = await project([`    <ARoll />`, `    <Draft block="after" text={"After."} />`], [`    <Clip ref="take" range="2s..3s" block="p" />`, `    <Draft block="w" text={"Written."} duration="0s" />`]);
    expect(projectStory(narrativeOf(compile(graph, facts), "main"), [{ id: "take" }]).blocks.map((block) => block.id)).toEqual(["p", "w", "after"]);
  });

  test("items from different files at one instant keep the order they are written in", async () => {
    const first = await project([`    <ARoll />`, `    <Clip ref="take" range="0s..1s" block="p" />`], [`    <Heading block="h" level={1} text={"Part one"} />`]);
    expect(projectStory(narrativeOf(compile(first, facts), "main"), [{ id: "take" }]).blocks.map((block) => block.id)).toEqual(["h", "p"]);
    const second = await project([`    <ARoll />`, `    <Heading block="h" level={1} text={"Next"} />`], [`    <Draft block="d" text={"Written."} duration="0s" />`]);
    expect(projectStory(narrativeOf(compile(second, facts), "main"), [{ id: "take" }]).blocks.map((block) => block.id)).toEqual(["d", "h"]);
  });

  test("an empty draft placed twice is said twice", async () => {
    const graph = await project([`    <ARoll />`, `    <ARoll />`], [`    <Draft block="p" text={""} />`]);
    expect(storyConflict(compile(graph, facts))?.message).toMatch(/plays twice/);
  });
});

test("a multicam take in a subcomp keeps its words linked to their recording when read through the parent", async () => {
  const main = "/project/main.vml";
  const graph = await loadProject(main, memoryHost({
    [main]: [
      `import Interview from "./interview.vml"`,
      `<Asset id="camera-a" file="a.mov"/><Asset id="camera-b" file="b.mov"/><Asset id="recorder" file="recording.wav" transcript="./recording.vmlt"/>`,
      `<Multicam id="interview" sync="manual" audio="recorder"><Angle id="a" ref="camera-a" offset="0s"/><Angle id="b" ref="camera-b" offset="0.1s"/><Angle id="recorder" ref="recorder" offset="0.2s"/></Multicam>`,
      `<Sequence id="main" fps="24"><Storyline><Interview /></Storyline></Sequence>`
    ].join("\n"),
    "/project/interview.vml": `<Sequence id="interview-cut" fps="24"><Storyline><Clip ref="interview" angle="b" range="1s..3s" uid="choice"/></Storyline></Sequence>`,
    "/project/recording.vmlt": "hello"
  }));
  const plan = compile(graph, { assets: { "camera-a": { duration: "5s" }, "camera-b": { duration: "5s" }, recorder: { duration: "5s", audioStreams: [{ index: 0, channels: 1, sampleRate: 48000 }] } }, transcripts: { recording: { words: [{ text: "hello", start: { num: 1, den: 1 }, end: { num: 3, den: 2 } }] } } });
  const told = narrativeOf(plan, "main");
  const picture = told.operations.find((operation) => operation.kind === "clip");
  expect(picture?.captions?.map((word) => word.text)).toEqual(["hello"]);
  expect(speechSourceOperation(told, picture!).source?.assetId).toBe("recorder");
});
