import { describe, expect, test } from "vitest";
import { compile, defaultSubcompName, loadProject, nestFiles, projectStory, narrativeOf, rational, toNumber, type HostFacts, type ProjectGraph } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "take.vmlt");
const words = ["so", "alpha", "so", "beta", "so", "gamma", "so", "delta"];
const facts: HostFacts = {
  assets: { take: { duration: "8s" } },
  transcripts: { [transcript]: { words: words.map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) })) } }
};

async function project(main: string[], imports: string[] = [], said = words.join(" ")) {
  return loadProject(
    entry,
    memoryHost({ [entry]: [...imports, `<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`, `<Sequence id="main">`, ...main, `</Sequence>`].join("\n"), [transcript]: said }, root)
  );
}

async function nested(graph: ProjectGraph, files: Array<{ file: string; text: string }>) {
  const texts = Object.fromEntries([...graph.documents.entries()].map(([path, document]) => [path, document.text]));
  for (const { file, text } of files) texts[file] = text;
  return loadProject(entry, memoryHost(texts, root));
}

const storyline = (...items: string[]) => [`  <Storyline>`, ...items.map((item) => `    ${item}`), `  </Storyline>`];
const MAIN = [
  ...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="a" range="2s..4s" block="p1" />`, `<Clip ref="take" id="b" range="4s..6s" block="p2" />`, `<Clip ref="take" range="6s..8s" block="p3" />`),
  `  <Title on="b" offset="0.5s" duration="1s">Card</Title>`,
  `  <Title on="p0" duration="1s">Open</Title>`
];

const ids = (graph: ProjectGraph, plan: ReturnType<typeof compile>, ...marks: string[]) =>
  marks.map((mark) => {
    const at = graph.documents.get(entry)?.text.indexOf(mark) ?? -1;
    const operation = plan.sequences.find((sequence) => sequence.id === "main")?.operations.find((candidate) => candidate.sourceMap.start.offset <= at && at < candidate.sourceMap.end.offset);
    if (!operation) throw new Error(`missing ${mark}`);
    return operation.id;
  });

describe("nesting a run into a subcomp", () => {
  test("the run and what hangs on it move into a new subcomp placed where it was; the story and timing read the same", async () => {
    const graph = await project(MAIN);
    const plan = compile(graph, facts);
    const result = nestFiles(graph, plan, "main", ids(graph, plan, `id="a"`, `id="b"`), "Middle");
    expect(result.sequenceId).toBe("middle");
    const child = result.created.text;
    expect(child).toContain(`<Sequence id="middle" name="Middle">`);
    expect(child).toContain(`id="a"`);
    expect(child).toContain("Card");
    const parent = result.parent.text;
    expect(parent).toContain(`import Middle from "./sequences/middle.vml"`);
    expect(parent).toContain("<Middle />");
    expect(parent).not.toContain("Card");
    expect(parent).toContain("Open");
    // What moved leaves no empty line behind.
    expect(parent).not.toMatch(/\n[ \t]*\n[ \t]*<Title on="p0"/);
    expect(parent.split("\n").filter((line) => line.trim() === "")).toHaveLength(0);

    const after = compile(await nested(graph, [result.created, result.parent]), facts);
    const story = (compiledPlan: ReturnType<typeof compile>) => projectStory(narrativeOf(compiledPlan, "main"), [{ id: "take" }]).blocks.map((block) => block.id);
    expect(story(after)).toEqual(story(plan));
    const card = after.sequences.find((sequence) => sequence.id === "middle")?.operations.find((operation) => operation.kind === "title");
    const placement = after.sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.kind === "sequence");
    expect(card && placement ? toNumber(card.start) + toNumber(placement.start) : undefined).toBe(4.5);
  });

  test("a selection that leaves something out, splits a paragraph, ends on a transition or picks a free-standing item is refused in a line", async () => {
    const graph = await project([...storyline(`<Clip ref="take" id="a" range="0s..2s" block="p" />`, `<Clip ref="take" id="b" range="2s..4s" block="p" />`, `<Transition kind="crossfade" duration="0.5s" />`, `<Clip ref="take" id="c" range="4s..6s" block="q" />`, `<Clip ref="take" id="d" range="6s..8s" block="r" />`), `  <Title id="free" on="d" duration="1s">Free</Title>`]);
    const plan = compile(graph, facts);
    expect(() => nestFiles(graph, plan, "main", ids(graph, plan, `id="a"`), "X")).toThrow(/inside a paragraph/);
    expect(() => nestFiles(graph, plan, "main", ids(graph, plan, `id="c"`), "X")).toThrow(/transition/);
    expect(() => nestFiles(graph, plan, "main", ids(graph, plan, `id="a"`, `id="d"`), "X")).toThrow(/nothing left out/);
    expect(() => nestFiles(graph, plan, "main", ids(graph, plan, `id="c"`, `>Free<`), "X")).toThrow();
  });

  test("a moved transcript shorthand takes its import, rewritten from the subcomp's folder", async () => {
    const graph = await project([...storyline(`<Clip ref="take" range="0s..1s" block="p0" />`, `<Transcript ref={T} />`)], [`import T from "./take.vmlt"`], `so alpha <Segment id="said">so beta</Segment> so gamma so delta`);
    const plan = compile(graph, facts);
    const shorthand = plan.sequences[0]!.operations.filter((operation) => operation.track === "storyline" && operation.kind === "clip").slice(1).map((operation) => operation.id);
    const result = nestFiles(graph, plan, "main", shorthand, "Talk");
    const child = result.created.text;
    expect(child).toContain(`import T from "../take.vmlt"`);
    compile(await nested(graph, [result.created, result.parent]), facts);
  });

  test("some lines of a transcript shorthand nest just those lines: the shorthand is spelled out first", async () => {
    const said = `<Segment id="one">so alpha</Segment> <Segment id="two">so beta</Segment> <Segment id="three">so gamma</Segment> <Segment id="four">so delta</Segment>`;
    const graph = await project([...storyline(`<Transcript ref={T} />`), `  <Title on="two" duration="0.5s">Card</Title>`], [`import T from "./take.vmlt"`], said);
    const plan = compile(graph, facts);
    const lines = plan.sequences[0]!.operations.filter((operation) => operation.track === "storyline" && operation.kind === "clip");
    expect(lines.map((operation) => operation.transcript?.segment)).toEqual(["one", "two", "three", "four"]);
    const result = nestFiles(graph, plan, "main", lines.slice(1, 3).map((operation) => operation.id), "Middle", new Set(), facts);
    expect(result.created.text).toContain(`segment="two"`);
    expect(result.created.text).toContain(`segment="three"`);
    expect(result.created.text).toContain(`>Card</Title>`);
    expect(result.created.text).not.toContain(`segment="one"`);
    expect(result.parent.text).not.toContain(`<Transcript`);
    expect(result.parent.text).toMatch(/segment="one"[\s\S]*<Middle \/>[\s\S]*segment="four"/);
    const after = compile(await nested(graph, [result.created, result.parent]), facts);
    const story = (compiled: ReturnType<typeof compile>) => narrativeOf(compiled, "main").operations.filter((operation) => operation.track === "storyline").map((operation) => operation.transcript?.segment);
    expect(story(after)).toEqual(story(plan));
    expect(toNumber(after.sequences.find((sequence) => sequence.id === "main")!.duration)).toBe(toNumber(plan.sequences[0]!.duration));
  });

  test("what hangs past the run, a paragraph name a beat outside also has, the parent's buses and sequence-clock animation are handled", async () => {
    const past = await project([...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`, `<Clip ref="take" range="4s..8s" block="p2" />`), `  <Title on="shot" duration="4s">Card</Title>`]);
    const pastPlan = compile(past, facts);
    expect(() => nestFiles(past, pastPlan, "main", ids(past, pastPlan, `id="shot"`), "X")).toThrow(/past its edges/);

    const shadowed = await project([...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`, `<Clip ref="take" range="4s..8s" block="p2" />`), `  <Beat id="p1" at="5s" />`, `  <Title on="p1" duration="1s">Card</Title>`]);
    const shadowedPlan = compile(shadowed, facts);
    expect(() => nestFiles(shadowed, shadowedPlan, "main", ids(shadowed, shadowedPlan, `id="shot"`), "X")).toThrow(/named like one of its paragraphs/);

    const bused = await project([`  <Bus id="dialogue" gain={0.25} />`, ...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`)]);
    const busedPlan = compile(bused, facts);
    expect(() => nestFiles(bused, busedPlan, "main", ids(bused, busedPlan, `id="shot"`), "X")).toThrow(/buses/);
  });

  test("the subcomp takes the parent's frame rate and canvas, and exported beats that move are exported on", async () => {
    const graph = await project([...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `  <Beat id="hit" on="shot" export={true} />`]);
    const plan = compile(graph, facts);
    const result = nestFiles(graph, plan, "main", ids(graph, plan, `id="shot"`), "Inner");
    expect(result.parent.text).toContain(`<Inner id="inner" />`);
    expect(result.parent.text).toContain(`<Beat id="hit" on="inner.hit" export={true} />`);
    expect(result.created.text).toContain(`<Beat id="hit" on="shot" export={true} />`);
    compile(await nested(graph, [result.created, result.parent]), facts);

    const fast = await loadProject(entry, memoryHost({ [entry]: [`<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`, `<Sequence id="main" fps="60" size="640x360">`, ...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `</Sequence>`].join("\n"), [transcript]: words.join(" ") }, root));
    const fastPlan = compile(fast, facts);
    const fastResult = nestFiles(fast, fastPlan, "main", ids(fast, fastPlan, `id="shot"`), "Quick");
    expect(fastResult.created.text).toContain(`<Sequence id="quick" name="Quick" fps="60" size="640x360">`);
    compile(await nested(fast, [fastResult.created, fastResult.parent]), facts);
  });

  test("nesting inside a subcomp keeps what its parent hangs on its exports, and refuses sequence-clock animation", async () => {
    const child = projectFile(root, "child.vml");
    const files = {
      [entry]: [`import Child from "./child.vml"`, `<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`, `<Sequence id="main">`, ...storyline(`<Child />`), `  <Title on="hit" duration="1s">HIT</Title>`, `</Sequence>`].join("\n"),
      [child]: [`<Sequence id="child">`, ...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `  <Beat id="hit" on="shot" export={true} />`, `</Sequence>`].join("\n"),
      [transcript]: words.join(" ")
    };
    const graph = await loadProject(entry, memoryHost(files, root));
    const plan = compile(graph, facts);
    const at = files[child]!.indexOf(`id="shot"`);
    const shot = plan.sequences.find((sequence) => sequence.id === "child")!.operations.find((operation) => operation.sourceMap.file === child && operation.sourceMap.start.offset <= at && at < operation.sourceMap.end.offset)!;
    const result = nestFiles(graph, plan, "child", [shot.id], "Deeper");
    const after = compile(await nested(graph, [result.created, result.parent]), facts);
    const title = after.sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.kind === "title")!;
    expect(toNumber(title.start)).toBe(2);

    const animated = await project(storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1"><Animate property="opacity" domain="sequence"><Keyframe at="0s" value={0} /><Keyframe at="8s" value={1} /></Animate></Clip>`));
    const animatedPlan = compile(animated, facts);
    expect(() => nestFiles(animated, animatedPlan, "main", ids(animated, animatedPlan, `id="shot"`), "X")).toThrow(/sequence's clock/);
  });

  test("J and L cuts at the edge, and an overlay that would sink under one that stays, are refused", async () => {
    const cut = await project(storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" class="jcut-0.5" />`, `<Clip ref="take" range="4s..8s" block="p2" />`));
    const cutPlan = compile(cut, facts);
    expect(() => nestFiles(cut, cutPlan, "main", ids(cut, cutPlan, `id="shot"`), "X")).toThrow(/J or L cut/);

    const stacked = await project([...storyline(`<Clip ref="take" id="first" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `  <Title on="first" duration="4s">Below</Title>`, `  <Title on="shot" duration="2s">Above</Title>`]);
    const stackedPlan = compile(stacked, facts);
    expect(() => nestFiles(stacked, stackedPlan, "main", ids(stacked, stackedPlan, `id="shot"`), "X")).toThrow(/end up under/);
    // Written first, but stacked above by its lane: still refused.
    const laned = await project([...storyline(`<Clip ref="take" id="first" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `  <Title on="shot" duration="2s">Moved</Title>`, `  <Title on="first" duration="4s">Stays</Title>`]);
    const lanedPlan = compile(laned, facts);
    expect(() => nestFiles(laned, lanedPlan, "main", ids(laned, lanedPlan, `id="shot"`), "X")).toThrow(/end up under/);

    // A bed ducked under dialogue hears the subcomp's, so ducking no longer keeps a run in place.
    const ducked = await project([...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `  <Beat id="top" at="0s" />`, `  <Audio ref="take" role="music" on="top" range="0s..4s" under="dialogue" />`]);
    const duckedPlan = compile(ducked, facts);
    expect(() => nestFiles(ducked, duckedPlan, "main", ids(ducked, duckedPlan, `id="shot"`), "X")).not.toThrow();
  });

  test("a recorded paragraph takes its written draft along, overlays keep their order, the audio format carries, and an exported end beat is forwarded as the placement's end", async () => {
    const drafted = await project(storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Draft block="p1" text={"so beta"} />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`));
    const draftedPlan = compile(drafted, facts);
    const withDraft = nestFiles(drafted, draftedPlan, "main", ids(drafted, draftedPlan, `id="shot"`), "X");
    expect(withDraft.created.text).toContain(`<Draft block="p1"`);

    const ordered = await project([...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `  <Title id="top" on="base" duration="1s">First</Title>`, `  <Title id="base" on="shot" duration="2s">Second</Title>`]);
    const orderedPlan = compile(ordered, facts);
    const inOrder = nestFiles(ordered, orderedPlan, "main", ids(ordered, orderedPlan, `id="shot"`), "X").created.text;
    expect(inOrder.indexOf("First")).toBeLessThan(inOrder.indexOf("Second"));

    const ended = await project([...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`, `<Clip ref="take" range="4s..8s" block="p2" />`), `  <Beat id="hit" after="shot" export={true} />`]);
    const endedPlan = compile(ended, facts);
    const forwarded = nestFiles(ended, endedPlan, "main", ids(ended, endedPlan, `id="shot"`), "Inner");
    expect(forwarded.parent.text).toContain(`<Beat id="hit" after="inner" export={true} />`);
    compile(await nested(ended, [forwarded.created, forwarded.parent]), facts);

    const mono = await loadProject(entry, memoryHost({ [entry]: [`<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`, `<Sequence id="main" audioChannels={1}>`, ...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `</Sequence>`].join("\n"), [transcript]: words.join(" ") }, root));
    const monoPlan = compile(mono, facts);
    expect(nestFiles(mono, monoPlan, "main", ids(mono, monoPlan, `id="shot"`), "X").created.text).toContain(`audioChannels={1}`);
  });

  test("the placement's id never takes a name the parent already uses", async () => {
    const graph = await project([...storyline(`<Clip ref="take" range="0s..2s" block="subcomp" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `  <Title on="subcomp" duration="1s">Card</Title>`, `  <Beat id="hit" on="shot" export={true} />`]);
    const plan = compile(graph, facts);
    const result = nestFiles(graph, plan, "main", ids(graph, plan, `id="shot"`), "Subcomp");
    expect(result.parent.text).toContain(`<Subcomp id="subcomp-2" />`);
    const after = compile(await nested(graph, [result.created, result.parent]), facts);
    expect(toNumber(after.sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.kind === "title")!.start)).toBe(0);
  });

  test("a segment said both inside and outside the run is refused", async () => {
    const graph = await project(storyline(`<Clip ref="take" segment="s" block="p0" />`, `<Clip ref="take" id="shot" segment="s" block="p1" />`), [], `<Segment id="s">so alpha</Segment> so beta so gamma so delta`);
    const plan = compile(graph, facts);
    expect(() => nestFiles(graph, plan, "main", ids(graph, plan, `id="shot"`), "X")).toThrow(/also said outside/);
  });

  test("sound a hung clip plays past the run, and animation a segment gives on the sequence's clock, are refused", async () => {
    const hungCut = await project([...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`, `<Clip ref="take" range="4s..8s" block="p2" />`), `  <Clip ref="take" on="shot" range="1s..3s" audio="on" class="jcut-0.5" />`]);
    const hungCutPlan = compile(hungCut, facts);
    expect(() => nestFiles(hungCut, hungCutPlan, "main", ids(hungCut, hungCutPlan, `id="shot"`), "X")).toThrow(/past its edges/);

    const segmentAnimated = await project(storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" segment="s" block="p1" />`), [], `so alpha <Segment id="s">so beta<Animate property="opacity" domain="sequence"><Keyframe at="0s" value={0} /><Keyframe at="4s" value={1} /></Animate></Segment> so gamma so delta`);
    const segmentPlan = compile(segmentAnimated, facts);
    // The animation is written on the segment, not the clip: the clip still plays it on the sequence's clock.
    expect(() => nestFiles(segmentAnimated, segmentPlan, "main", ids(segmentAnimated, segmentPlan, `id="shot"`), "X")).toThrow(/sequence's clock/);
  });

  test("a cut's lead counts at the clip's speed, and a captioned run nests beneath an overlay that stays (captions draw on top of everything)", async () => {
    const slowed = await project(storyline(`<Gap duration="2s" />`, `<Clip ref="take" id="slow" range="1s..2s" speed="50%" class="lcut-0.5" block="p1" />`, `<Gap duration="0.5s" />`, `<Gap id="tail" duration="2s" />`));
    const slowedPlan = compile(slowed, facts);
    expect(() => nestFiles(slowed, slowedPlan, "main", ids(slowed, slowedPlan, `id="slow"`, `<Gap duration="0.5s"`), "X")).toThrow(/past its edges/);

    const captioned = await project([`  <Captions component="captions" />`, ...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `  <Beat id="top" at="0s" />`, `  <Title on="top" duration="4s">Overlay</Title>`]);
    const captionedPlan = compile(captioned, facts);
    expect(nestFiles(captioned, captionedPlan, "main", ids(captioned, captionedPlan, `id="shot"`), "X").created.text).toContain(`id="shot"`);
  });

  test("a reversed clip's J cut counts after its picture, and overlays that stay must keep their stacking once the run's leave", async () => {
    const reversed = await project(storyline(`<Gap duration="2s" />`, `<Clip ref="take" id="back" range="2s..4s" playback="reverse" class="jcut-0.5" block="p" />`, `<Gap duration="2s" />`));
    const reversedPlan = compile(reversed, facts);
    expect(() => nestFiles(reversed, reversedPlan, "main", ids(reversed, reversedPlan, `<Gap duration="2s" />`, `id="back"`), "X")).toThrow(/past its edges/);

    const repacked = await project([...storyline(`<Clip ref="take" id="shot" range="0s..1s" block="p0" />`, `<Clip ref="take" range="1s..8s" block="p1" />`), `  <Title on="shot" duration="1s">Moves</Title>`, `  <Beat id="b" at="0s" />`, `  <Beat id="c" at="1s" />`, `  <Title on="b" duration="4s">B</Title>`, `  <Title on="c" duration="4s">C</Title>`]);
    const repackedPlan = compile(repacked, facts);
    // B sits above C only because "Moves" holds the lowest row; without it they would trade places.
    expect(repackedPlan.sequences[0]!.operations.filter((operation) => operation.kind === "title").map((operation) => [operation.text, operation.lane])).toEqual([["Moves", 1], ["B", 2], ["C", 1]]);
    expect(() => nestFiles(repacked, repackedPlan, "main", ids(repacked, repackedPlan, `id="shot"`), "X")).toThrow(/ones that stay stack/);
  });

  test("a graphic on the storyline that would sink under footage that stays is refused", async () => {
    const graph = await project([...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Text id="card" duration="4s">TITLE</Text>`), `  <Beat id="abs" at="2s" />`, `  <Clip ref="take" on="abs" range="0s..4s" />`]);
    const plan = compile(graph, facts);
    expect(() => nestFiles(graph, plan, "main", ids(graph, plan, `id="card"`), "X")).toThrow(/end up under/);
  });

  test("a captioned run nests beside music that stays", async () => {
    const graph = await project([`  <Captions component="captions" />`, ...storyline(`<Clip ref="take" id="first" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `  <Clip ref="music" on="first" range="0s..4s" />`], [`<Asset id="music" file="./music.wav" />`]);
    const plan = compile(graph, facts);
    expect(nestFiles(graph, plan, "main", ids(graph, plan, `id="shot"`), "X").created.text).toContain(`id="shot"`);
  });

  test("a subcomp named like a built-in tag is imported under a name of its own", async () => {
    const graph = await project(storyline(`<Clip ref="take" id="shot" range="0s..3s" block="p" />`));
    const plan = compile(graph, facts);
    const result = nestFiles(graph, plan, "main", ids(graph, plan, `id="shot"`), "Text");
    expect(result.parent.text).toContain(`<Text2 />`);
    expect(result.parent.text).toContain(`import Text2 from`);
  });

  test("overlays that move together but would stack differently on the subcomp's clock are refused", async () => {
    const graph = await project([...storyline(`<Gap duration="0.01s" />`, `<Clip ref="take" id="shot" range="1s..2s" block="p" />`), `  <Title on="shot" offset="0.012s" duration="0.5s">A</Title>`, `  <Title on="shot" offset="0.001s" duration="0.5s">B</Title>`]);
    const plan = compile(graph, facts);
    expect(() => nestFiles(graph, plan, "main", ids(graph, plan, `id="shot"`), "X")).toThrow(/stack differently inside a subcomp/);
  });

  test("sound automated on the sequence's clock that would move is refused", async () => {
    const graph = await project([...storyline(`<Clip ref="take" range="0s..2s" block="p0" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p1" />`), `  <Audio ref="take" role="sfx" on="shot" range="0s..1s"><Animate property="gain" domain="sequence"><Keyframe at="0s" value={0} /><Keyframe at="4s" value={1} /></Animate></Audio>`]);
    const plan = compile(graph, facts);
    expect(() => nestFiles(graph, plan, "main", ids(graph, plan, `id="shot"`), "X")).toThrow(/sequence's clock/);
  });

  test("a title on the storyline that already draws beneath footage that stays nests", async () => {
    const graph = await project([...storyline(`<Title id="card" duration="2s">CARD</Title>`), `  <Beat id="abs" at="0s" />`, `  <Clip ref="take" on="abs" range="0s..2s" />`]);
    const plan = compile(graph, facts);
    expect(nestFiles(graph, plan, "main", ids(graph, plan, `id="card"`), "X").created.text).toContain(`<Title id="card"`);
  });

  describe("inside a subcomp", () => {
    const childFile = projectFile(root, "child.vml");
    const inside = async (main: string[], child: string[]) => {
      const graph = await loadProject(entry, memoryHost({
        [entry]: [`import Child from "./child.vml"`, `<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`, `<Sequence id="main">`, ...main, `</Sequence>`].join("\n"),
        [childFile]: [`<Sequence id="child">`, ...child, `</Sequence>`].join("\n"),
        [transcript]: words.join(" ")
      }, root));
      const plan = compile(graph, facts);
      const at = graph.documents.get(childFile)?.text.indexOf(`id="shot"`) ?? -1;
      const shot = plan.sequences.find((sequence) => sequence.id === "child")?.operations.find((operation) => operation.sourceMap.start.offset <= at && at < operation.sourceMap.end.offset);
      return () => nestFiles(graph, plan, "child", [shot?.id ?? "missing"], "X");
    };
    const child = (...extra: string[]) => [...storyline(`<Gap duration="2s" />`, `<Clip ref="take" id="shot" range="2s..4s" block="p" />`, `<Gap duration="2s" />`), ...extra];

    test("a run under captions a parent declares nests beneath an overlay that stays", async () => {
      const nest = await inside([`  <Captions component="captions" />`, ...storyline(`<Child />`)], child(`  <Beat id="abs" at="0s" />`, `  <Title on="abs" duration="6s">Overlay</Title>`));
      expect(nest().created.text).toContain(`id="shot"`);
    });

    test("an exported beat that spans past the run is refused rather than cut short", async () => {
      const nest = await inside([...storyline(`<Child />`), `  <Title on="hit">Card</Title>`], child(`  <Beat id="hit" on="shot" offset="0.5s" export={true} />`));
      expect(nest).toThrow(/marked moment on the run spans past/);
    });
  });

  test("a multicam clip nests selected with its linked sound", async () => {
    const graph = await project(storyline(`<Clip ref="m" range="2s..4s" block="p" />`), [`<Asset id="cam" file="./cam.mp4" />`, `<Multicam id="m" audio="take">`, `  <Angle id="cam" ref="cam" />`, `  <Angle id="take" ref="take" />`, `</Multicam>`]);
    const plan = compile(graph, facts);
    const operations = plan.sequences.find((sequence) => sequence.id === "main")?.operations.map((operation) => operation.id) ?? [];
    expect(operations.some((id) => id.endsWith(":sound"))).toBe(true);
    const result = nestFiles(graph, plan, "main", operations, "X");
    expect(result.created.text).toContain(`<Clip ref="m" range="2s..4s" block="p" />`);
  });

  test("a new subcomp is named after the first words said in it, else its first item, else Subcomp, and a second of a name is numbered", async () => {
    const graph = await project(MAIN);
    const plan = compile(graph, facts);
    // The run's first paragraph says "so beta"; the next paragraph's words are not part of the name.
    expect(defaultSubcompName(graph, plan, "main", ids(graph, plan, `id="a"`, `id="b"`), facts)).toBe("So beta");

    const silent = await loadProject(entry, memoryHost({ [entry]: [`<Asset id="city_night-wide" file="./city.mov" />`, `<Sequence id="main">`, ...storyline(`<Title id="card" duration="1s">the big reveal, right here</Title>`, `<Clip ref="city_night-wide" id="shot" range="0s..1s" />`), `</Sequence>`].join("\n") }, root));
    const silentPlan = compile(silent, { assets: { "city_night-wide": { duration: "2s" } } });
    expect(defaultSubcompName(silent, silentPlan, "main", ids(silent, silentPlan, `id="card"`), {})).toBe("The big reveal right");
    expect(defaultSubcompName(silent, silentPlan, "main", ids(silent, silentPlan, `id="shot"`), {})).toBe("City night wide");
    expect(defaultSubcompName(silent, silentPlan, "main", [], {})).toBe("Subcomp");

    const first = nestFiles(graph, plan, "main", ids(graph, plan, `id="a"`), "So beta");
    const after = await nested(graph, [first.created, first.parent]);
    const afterPlan = compile(after, facts);
    const second = nestFiles(after, afterPlan, "main", ids(after, afterPlan, `id="b"`), "So beta");
    expect(second.sequenceId).toBe("so-beta-2");
    expect(second.created.text).toContain(`<Sequence id="so-beta-2" name="So beta 2">`);
  });
});

describe("naming a subcomp made of a run that holds a subcomp", () => {
  const said = ["first", "paragraph", "goes", "here", "later", "paragraph", "says", "this"];
  const spoken: HostFacts = { assets: { take: { duration: "8s" } }, transcripts: { [transcript]: { words: said.map((text, index) => ({ text, start: rational(index), end: rational(index + 1) })) } } };
  async function withChild(child: string) {
    const graph = await loadProject(
      entry,
      memoryHost(
        {
          [entry]: [`import Child from "./child.vml"`, `<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`, `<Sequence id="main">`, ...storyline(child, `<Clip ref="take" id="later" range="4s..8s" block="l" />`), `</Sequence>`].join("\n"),
          [projectFile(root, "child.vml")]: [`<Sequence id="child">`, ...storyline(`<Clip ref="take" range="0s..4s" block="c" />`), `</Sequence>`].join("\n"),
          [transcript]: said.join(" ")
        },
        root
      )
    );
    return { graph, plan: compile(graph, spoken) };
  }

  test("what a subcomp at the start of the run says comes first, ahead of a clip after it", async () => {
    const { graph, plan } = await withChild(`<Child id="kid" />`);
    expect(defaultSubcompName(graph, plan, "main", ids(graph, plan, `id="kid"`, `id="later"`), spoken)).toBe("First paragraph goes here");
  });

  test("a subcomp alone is named after what it says, as far as its placement plays it", async () => {
    const whole = await withChild(`<Child id="kid" />`);
    expect(defaultSubcompName(whole.graph, whole.plan, "main", ids(whole.graph, whole.plan, `id="kid"`), spoken)).toBe("First paragraph goes here");
    const trimmed = await withChild(`<Child id="kid" range="1s..4s" />`);
    expect(defaultSubcompName(trimmed.graph, trimmed.plan, "main", ids(trimmed.graph, trimmed.plan, `id="kid"`), spoken)).toBe("Paragraph goes here");
  });
});
