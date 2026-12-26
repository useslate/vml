import path from "node:path";
import { describe, expect, test } from "vitest";
import { applySourcePatches, buildContext, check, compile, loadProject, narrativeOf, narrativeOrderPatches, projectStory, StoryOrderRefusal, toNumber, type HostFacts, type ProjectGraph, type SourcePatch } from "../src/index.js";
import { resolveGraph } from "../src/model.js";
import { narrativeParagraphItems } from "../src/narrative.js";
import { keptTransitions, placeInParagraph, storyChunks, storylinePatches, type StoryPlace } from "../src/story.js";

// One word a second in the take; b-roll has no words.
const words = Array.from({ length: 40 }, (_, index) => `w${index}`);
const facts: HostFacts = {
  assets: { take: { duration: "40s" }, broll: { duration: "40s" } },
  transcripts: { "/project/take.vmlt": { words: words.map((text, index) => ({ text, start: { num: index, den: 1 }, end: { num: index + 1, den: 1 } })) } }
};

type Files = Record<string, string>;

function sequenceFile(id: string, storyline: string[], rest: string[] = [], imports: string[] = []): string {
  return [...imports, `<Sequence id="${id}">`, `  <Storyline>`, ...storyline.map((line) => `    ${line}`), `  </Storyline>`, ...rest.map((line) => `  ${line}`), `</Sequence>`].join("\n");
}

// A root that places the a-roll subcomp (and, when given, an inner one the a-roll places).
function project(main: string[], aRoll: string[], options: { mainRest?: string[]; aRollRest?: string[]; inner?: string[] } = {}): Files {
  return {
    "/project/main.vml": sequenceFile("main", main, options.mainRest, [`import ARoll from "./a-roll.vml"`, `<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`, `<Asset id="broll" file="./broll.mov" />`]),
    "/project/a-roll.vml": sequenceFile("a-roll", aRoll, options.aRollRest, options.inner ? [`import Inner from "./inner.vml"`] : []),
    ...(options.inner ? { "/project/inner.vml": sequenceFile("inner", options.inner) } : {}),
    "/project/take.vmlt": words.join(" ")
  };
}

async function load(files: Files): Promise<ProjectGraph> {
  return loadProject("/project/main.vml", {
    readFile: (file) => {
      const text = files[file];
      return text === undefined ? Promise.reject(new Error(`no ${file}`)) : Promise.resolve(text);
    },
    resolve: (from, specifier) => path.resolve(path.dirname(from), specifier)
  });
}

function storyIds(graph: ProjectGraph, sequenceId = "main"): string[] {
  expect(check(graph, facts).filter((diagnostic) => diagnostic.severity === "error").map((diagnostic) => diagnostic.message)).toEqual([]);
  return projectStory(narrativeOf(compile(graph, facts), sequenceId), buildContext(graph, facts).assets).blocks.map((block) => block.id);
}

/** The project after its story is given this order, through the narrative order patches. */
async function reorder(files: Files, ids: string[]): Promise<{ files: Files; story: string[]; main: string[]; aRoll: string[]; inner: string[]; duration: number }> {
  const graph = await load(files);
  const plan = compile(graph, facts);
  const story = projectStory(narrativeOf(plan, "main"), buildContext(graph, facts).assets);
  const order = ids.map((id) => {
    const block = story.blocks.find((candidate) => candidate.id === id);
    return { block: id, ...(block?.kind === "paragraph" ? { ranges: block.ranges } : {}) };
  });
  const written = applySourcePatches(graph, narrativeOrderPatches(graph, plan, "main", order, facts));
  expect(written.diagnostics).toEqual([]);
  const next = { ...files, ...written.files };
  const after = await load(next);
  const lines = (file: string) => (next[file] ?? "").split("\n").filter((line) => line.startsWith("    ")).map((line) => line.trim());
  return {
    files: next,
    story: storyIds(after),
    main: lines("/project/main.vml"),
    aRoll: lines("/project/a-roll.vml"),
    inner: lines("/project/inner.vml"),
    duration: toNumber(compile(after, facts).sequences.find((sequence) => sequence.id === "main")!.duration)
  };
}

async function refused(files: Files, ids: string[]): Promise<string> {
  const graph = await load(files);
  const plan = compile(graph, facts);
  const story = projectStory(narrativeOf(plan, "main"), buildContext(graph, facts).assets);
  const order = ids.map((id) => {
    const block = story.blocks.find((candidate) => candidate.id === id);
    return { block: id, ...(block?.kind === "paragraph" ? { ranges: block.ranges } : {}) };
  });
  try {
    narrativeOrderPatches(graph, plan, "main", order, facts);
  } catch (error) {
    expect(error).toBeInstanceOf(StoryOrderRefusal);
    return error instanceof Error ? error.message : "";
  }
  throw new Error("the order was not refused");
}

const P = [`<Clip ref="take" range="0s..2s" block="p1" />`, `<Clip ref="take" range="2s..4s" block="p2" />`, `<Clip ref="take" range="4s..6s" block="p3" />`];
const X = `<Clip ref="take" range="10s..11s" block="x" />`;

describe("a story order that interleaves a subcomp's paragraphs shows the subcomp in windows", () => {
  test("[p2, p1] reorders inside the subcomp and leaves its placement as it was", async () => {
    const result = await reorder(project([X, `<ARoll id="ar" />`], P), ["x", "p2", "p1", "p3"]);
    expect(result.story).toEqual(["x", "p2", "p1", "p3"]);
    expect(result.main).toEqual([X, `<ARoll id="ar" />`]);
    expect(result.aRoll).toEqual([P[1], P[0], P[2]]);
  });

  test("[p1, X, p2, p3] keeps the subcomp's order and shows it in two windows; the one holding the in point keeps the placement's identity", async () => {
    const result = await reorder(project([X, `<ARoll id="ar" uid="u1" />`], P), ["p1", "x", "p2", "p3"]);
    expect(result.story).toEqual(["p1", "x", "p2", "p3"]);
    expect(result.main).toEqual([`<ARoll id="ar" uid="u1" range="0s..2s" />`, X, `<ARoll range="2s..6s" id="ar_2" uid="u1_2" />`]);
    expect(result.aRoll).toEqual(P);
    expect(result.duration).toBe(7);
  });

  test("[p3, X, p1, p2] reorders inside the subcomp, then shows it in two windows", async () => {
    const result = await reorder(project([X, `<ARoll id="ar" />`], P), ["p3", "x", "p1", "p2"]);
    expect(result.story).toEqual(["p3", "x", "p1", "p2"]);
    expect(result.aRoll).toEqual([P[2], P[0], P[1]]);
    // p1 held the placement's in point: its window keeps "ar".
    expect(result.main).toEqual([`<ARoll range="0s..2s" id="ar_2" />`, X, `<ARoll id="ar" range="2s..6s" />`]);
  });

  test("windows are cut on the subcomp's clock at any speed, and the sequence keeps its length", async () => {
    const result = await reorder(project([X, `<ARoll id="ar" speed="2" />`], P), ["p1", "x", "p2", "p3"]);
    expect(result.story).toEqual(["p1", "x", "p2", "p3"]);
    expect(result.main).toEqual([`<ARoll id="ar" speed="2" range="0s..2s" />`, X, `<ARoll speed="2" range="2s..6s" id="ar_2" />`]);
    expect(result.duration).toBe(4);
  });

  test("a trimmed placement's hidden paragraphs keep their place inside the subcomp", async () => {
    const hidden = [`<Clip ref="take" range="20s..21s" block="h0" />`, ...P];
    const result = await reorder(project([X, `<ARoll range="1s..7s" />`], hidden), ["p3", "x", "p2", "p1"]);
    expect(result.story).toEqual(["p3", "x", "p2", "p1"]);
    expect(result.aRoll).toEqual([hidden[0], P[2], P[1], P[0]]);
    expect(result.main).toEqual([`<ARoll range="1s..3s" />`, X, `<ARoll range="3s..7s" />`]);
  });

  test("nested subcomps are ordered from the inside out, and an inner placement splits too", async () => {
    const inner = [`<Clip ref="take" range="0s..2s" block="q1" />`, `<Clip ref="take" range="2s..4s" block="q2" />`];
    const files = project([X, `<ARoll />`], [`<Inner />`, `<Clip ref="take" range="6s..7s" block="a1" />`], { inner });
    const kept = await reorder(files, ["q1", "x", "q2", "a1"]);
    expect(kept.story).toEqual(["q1", "x", "q2", "a1"]);
    expect(kept.main).toEqual([`<ARoll range="0s..2s" />`, X, `<ARoll range="2s..5s" />`]);
    expect(kept.inner).toEqual(inner);

    const apart = await reorder(files, ["q2", "a1", "x", "q1"]);
    expect(apart.story).toEqual(["q2", "a1", "x", "q1"]);
    expect(apart.inner).toEqual([inner[1], inner[0]]);
    expect(apart.aRoll).toEqual([`<Inner range="0s..2s" />`, `<Clip ref="take" range="6s..7s" block="a1" />`, `<Inner range="2s..4s" />`]);
    expect(apart.main).toEqual([`<ARoll range="0s..3s" />`, X, `<ARoll range="3s..5s" />`]);
  });

  test("what is not story travels by the storyline's own rule: a gap with the item before it, anything else with the item after it", async () => {
    const broll = `<Clip ref="broll" range="0s..1s" />`;
    const aRoll = [P[0], `<Gap duration="1s" />`, broll, P[1]];
    const result = await reorder(project([broll, X, `<ARoll />`, `<Gap duration="0.5s" />`], aRoll), ["p1", "x", "p2"]);
    expect(result.story).toEqual(["p1", "x", "p2"]);
    // The leading b-roll stays with the first item; the trailing gap with the window that plays the placement's out point.
    expect(result.main).toEqual([`<ARoll range="0s..3s" />`, broll, X, `<ARoll range="3s..6s" />`, `<Gap duration="0.5s" />`]);
  });

  test("a window's keyframes, its effects' and its masks' are sliced from the placement's, never restarted; sequence-clock ones stay", async () => {
    const animated = [
      `<ARoll id="ar">`,
      `<Animate property="opacity"><Keyframe at="0s" value={0} /><Keyframe at="6s" value={1} /></Animate>`,
      `<Animate property="transform.x" domain="sequence"><Keyframe at="0s" value={0} /><Keyframe at="7s" value={70} /></Animate>`,
      `<Effects><Color exposure={0}><Animate property="exposure"><Keyframe at="0s" value={0} /><Keyframe at="6s" value={3} /></Animate></Color></Effects>`,
      `<Mask shape="rectangle" x={0} y={0} width={100} height={100}><Animate property="x"><Keyframe at="0s" value={0} /><Keyframe at="6s" value={60} /></Animate></Mask>`,
      `</ARoll>`
    ].join("");
    const result = await reorder(project([X, animated], P), ["p1", "x", "p2", "p3"]);
    expect(result.story).toEqual(["p1", "x", "p2", "p3"]);
    const text = result.files["/project/main.vml"] ?? "";
    const [left, right] = text.split(X);
    // The first window plays the first two seconds of the fade; the second takes over a third of the way in.
    expect(left).toMatch(/property="opacity"[^]*at="0s" value=\{0\}[^]*at="2s" value=\{0\.333/);
    expect(right).toMatch(/property="opacity"[^]*at="0s" value=\{0\.333[^]*at="4s" value=\{1\}/);
    expect(left).toMatch(/property="exposure"[^]*at="2s" value=\{1\}/);
    expect(right).toMatch(/property="exposure"[^]*at="0s" value=\{1\}[^]*at="4s" value=\{3\}/);
    expect(left).toMatch(/property="x"[^]*at="2s" value=\{20\}/);
    expect(right).toMatch(/property="x"[^]*at="0s" value=\{20\}[^]*at="4s" value=\{60\}/);
    expect(left).toContain(`<Keyframe at="7s" value={70} />`);
    expect(right).toContain(`<Keyframe at="7s" value={70} />`);
  });

  test("what names a moment of the subcomp through the placement follows the window that shows it; something laid over the placement moves with the window that plays it", async () => {
    const result = await reorder(
      project([X, `<ARoll id="ar" />`], P, {
        mainRest: [`<Title on="ar.p3" duration="0.5s">Three</Title>`, `<Beat id="end" after="ar" />`, `<Title on="ar" offset="2.5s" duration="1s">Over two</Title>`]
      }),
      ["p1", "x", "p2", "p3"]
    );
    expect(result.story).toEqual(["p1", "x", "p2", "p3"]);
    const main = result.files["/project/main.vml"] ?? "";
    expect(main).toContain(`<Title on="ar_2.p3" duration="0.5s">Three</Title>`);
    expect(main).toContain(`<Beat id="end" after="ar_2" />`);
    expect(main).toContain(`<Title on="ar_2" offset="0.5s" duration="1s">Over two</Title>`);
  });

  test("something over the whole placement is refused when what it covered no longer plays back to back in one window, even where its first and last parts line up", async () => {
    const four = [...P, `<Clip ref="take" range="6s..8s" block="p4" />`];
    const files = project([X, `<ARoll id="ar" />`], four, { mainRest: [`<Title on="ar" duration="6s">First three</Title>`] });
    // The subcomp becomes p1, p4, p3 | p2: the first window still runs from p1 to p3 over six seconds, but p2 left it.
    expect(await refused(files, ["p1", "p4", "p3", "x", "p2"])).toMatch(/whole subcomp/);
  });

  test("a new window's id is none the parent's anchors already go by, so nothing hung on a paragraph is taken over", async () => {
    const own = `<Clip ref="take" range="12s..13s" block="ar_2" />`;
    const result = await reorder(project([own, `<ARoll id="ar" />`], P, { mainRest: [`<Title on="ar_2" duration="0.5s">Own paragraph</Title>`] }), ["p1", "ar_2", "p2", "p3"]);
    expect(result.story).toEqual(["p1", "ar_2", "p2", "p3"]);
    expect(result.main).toEqual([`<ARoll id="ar" range="0s..2s" />`, own, `<ARoll range="2s..6s" id="ar_3" />`]);
    const title = compile(await load(result.files), facts).sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.kind === "title")!;
    expect(toNumber(title.start)).toBe(2);
  });

  test("an exported moment that spans the cut may show in both windows, but nothing may hang on it", async () => {
    const aRollRest = [`<Title id="band" on="p1" offset="1s" duration="2s">Band</Title>`, `<Beat id="span" on="band" export={true} />`];
    const unreferenced = await reorder(project([X, `<ARoll id="ar" />`], P, { aRollRest }), ["p1", "x", "p2", "p3"]);
    expect(unreferenced.story).toEqual(["p1", "x", "p2", "p3"]);

    const message = await refused(project([X, `<ARoll id="ar" />`], P, { aRollRest, mainRest: [`<Title on="span" duration="0.5s">Hit</Title>`] }), ["p1", "x", "p2", "p3"]);
    expect(message).toMatch(/more than one place/);
    const whole = await refused(project([X, `<ARoll id="ar" />`], P, { mainRest: [`<Title on="ar" offset="1s" duration="2s">Across</Title>`] }), ["p1", "x", "p2", "p3"]);
    expect(whole).toMatch(/whole subcomp/);
  });

  test("a b-roll placement of a reordered subcomp follows what it showed, and is refused once that is taken apart", async () => {
    const broll = `<ARoll on="x" range="0s..2s" />`;
    const result = await reorder(project([X, `<ARoll />`], P, { mainRest: [broll] }), ["x", "p2", "p1", "p3"]);
    expect(result.story).toEqual(["x", "p2", "p1", "p3"]);
    expect(result.files["/project/main.vml"]).toContain(`<ARoll on="x" range="2s..4s" />`);
    expect(await refused(project([X, `<ARoll />`], P, { mainRest: [`<ARoll on="x" range="0s..4s" />`] }), ["x", "p2", "p3", "p1"])).toMatch(/take apart what the placement/);
  });

  test("windows are not merged back: two windows that meet again stay two placements, and the story still reads as asked", async () => {
    const split = await reorder(project([X, `<ARoll id="ar" />`], P), ["p1", "x", "p2", "p3"]);
    const back = await reorder(split.files, ["p1", "p2", "p3", "x"]);
    expect(back.story).toEqual(["p1", "p2", "p3", "x"]);
    expect(back.main).toEqual([`<ARoll id="ar" range="0s..2s" />`, `<ARoll range="2s..6s" id="ar_2" />`, X]);
  });

  test("headings stay with what they head, or the order is refused", async () => {
    const headed = [P[0], `<Heading block="h" level={1} text={"Part"} />`, P[1]];
    const shown = await reorder(project([X, `<ARoll />`], headed), ["p1", "x", "h", "p2"]);
    expect(shown.story).toEqual(["p1", "x", "h", "p2"]);
    expect(shown.main).toEqual([`<ARoll range="0s..2s" />`, X, `<ARoll range="2s..4s" />`]);

    expect(await refused(project([X, `<ARoll />`], headed), ["p1", "h", "x", "p2"])).toMatch(/cannot be separated/);
    expect(await refused(project([X, `<Clip ref="take" range="12s..13s" block="y" />`, `<ARoll />`], headed), ["p1", "x", "h", "y", "p2"])).toMatch(/stand on its own/);
  });

  test("a cut inside a transition the subcomp keeps is refused, and an order that repeats a paragraph", async () => {
    const crossfaded = [P[0], `<Transition kind="crossfade" duration="0.5s" />`, P[1], P[2]];
    expect(await refused(project([X, `<ARoll />`], crossfaded), ["p1", "x", "p2", "p3"])).toMatch(/inside a transition/);
    // Cutting where no transition plays is fine.
    expect((await reorder(project([X, `<ARoll />`], crossfaded), ["p1", "p2", "x", "p3"])).story).toEqual(["p1", "p2", "x", "p3"]);
    expect(await refused(project([X, `<ARoll />`], P), ["p1", "x", "p2", "p3", "p1"])).toMatch(/twice/);
  });
});

// The order a story is given, as Slate sends it: each paragraph with the stretches it plays now.
async function asked(files: Files, ids: string[]): Promise<{ graph: ProjectGraph; plan: ReturnType<typeof compile>; order: StoryPlace[] }> {
  const graph = await load(files);
  const plan = compile(graph, facts);
  const story = projectStory(narrativeOf(plan, "main"), buildContext(graph, facts).assets);
  const order = ids.map((id) => {
    const block = story.blocks.find((candidate) => candidate.id === id);
    return { block: id, ...(block?.kind === "paragraph" ? { ranges: block.ranges } : {}) };
  });
  return { graph, plan, order };
}

// An independent account of an order that splits nothing: every placement moves whole, as one item
// in the place of the first paragraph it tells, the way orders were written before windows.
function movedWhole(graph: ProjectGraph, plan: ReturnType<typeof compile>, order: StoryPlace[]): SourcePatch[] {
  const project = resolveGraph(graph);
  const sequence = project.sequences.get("main")!;
  const rank = new Map(order.map((place, index) => [place.block, index]));
  const told = narrativeParagraphItems(plan, "main");
  const blocksOf = (offset: number) => told.flatMap(({ block, placement }) => (placement?.sourceMap.start.offset === offset ? [rank.get(block) ?? 0] : []));
  const chunks = storyChunks(project, sequence, (item) => blocksOf(item.element.range.start.offset).length > 0);
  const key = (chunk: (typeof chunks)[number]) => (chunk.kind === "item" ? (rank.get(chunk.item.block ?? "") ?? 0) : Math.min(...blocksOf(chunk.placement.element.range.start.offset)));
  const within = (chunk: (typeof chunks)[number]) => (chunk.kind === "item" ? placeInParagraph(chunk.item, order.find((place) => place.block === chunk.item.block) ?? { block: "" }) : 0);
  const ordered = [...chunks].sort((left, right) => key(left) - key(right) || within(left) - within(right));
  return storylinePatches(graph, sequence, keptTransitions(sequence, ordered.flatMap((chunk) => chunk.lines.map((item) => ({ item })))));
}

describe("orders that need no window, and orders that change nothing", () => {
  test("a paragraph's clips that a trim hides keep their place inside the subcomp when the paragraph moves", async () => {
    const clips = [`<Clip ref="take" range="0s..1s" block="p" />`, `<Clip ref="take" range="2s..3s" block="p" />`, `<Clip ref="take" range="4s..5s" block="p" />`];
    const result = await reorder(project([X, `<ARoll range="1s..2s" />`], clips), ["p", "x"]);
    expect(result.story).toEqual(["p", "x"]);
    expect(result.aRoll).toEqual(clips);
    expect(result.main).toEqual([`<ARoll range="1s..2s" />`, X]);
  });

  test("the order a story already has writes nothing, whatever the project", async () => {
    const projects: Array<[Files, string[]]> = [
      [project([X, `<ARoll range="1s..2s" />`], [`<Clip ref="take" range="0s..1s" block="p" />`, `<Clip ref="take" range="2s..3s" block="p" />`, `<Clip ref="take" range="4s..5s" block="p" />`]), ["x", "p"]],
      [project([`<ARoll id="ar" range="0s..2s" />`, X, `<ARoll range="2s..6s" id="ar_2" />`], P), ["p1", "x", "p2", "p3"]],
      [project([X, `<ARoll />`], [`<Inner />`, `<Clip ref="take" range="6s..7s" block="a1" />`], { inner: [`<Clip ref="take" range="0s..2s" block="q1" />`, `<Clip ref="take" range="2s..4s" block="q2" />`] }), ["x", "q1", "q2", "a1"]],
      [project([X, `<ARoll />`], [`<Draft block="n" text={""} />`]), ["x", "n"]]
    ];
    for (const [files, ids] of projects) {
      const { graph, plan, order } = await asked(files, ids);
      expect(narrativeOrderPatches(graph, plan, "main", order, facts)).toEqual([]);
    }
  });

  test("an exported moment the subcomp places by its own clock is lent by the window that plays that moment", async () => {
    const result = await reorder(project([X, `<ARoll id="ar" />`], P, { aRollRest: [`<Beat id="hit" at="3s" export={true} />`], mainRest: [`<Title on="ar.hit" duration="0.5s">Hit</Title>`] }), ["p2", "x", "p1", "p3"]);
    expect(result.story).toEqual(["p2", "x", "p1", "p3"]);
    // The subcomp plays p2, p1, p3; "ar" (it holds p1, the old in point) plays 2s..6s from 3s on, so 3s in the subcomp is 4s here.
    expect(result.files["/project/main.vml"]).toContain(`<Title on="ar.hit" duration="0.5s">Hit</Title>`);
    const title = compile(await load(result.files), facts).sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.kind === "title")!;
    expect(toNumber(title.start)).toBe(4);
  });

  test("a placement of a subcomp that takes no time moves whole", async () => {
    const result = await reorder(project([X, `<ARoll />`], [`<Draft block="n" text={""} />`]), ["n", "x"]);
    expect(result.story).toEqual(["n", "x"]);
    expect(result.main).toEqual([`<ARoll />`, X]);
  });

  test("an order that splits nothing writes what moving every placement whole writes", async () => {
    const Y = `<Clip ref="take" range="12s..13s" block="y" />`;
    const cases: Array<[Files, string[]]> = [
      [project([X, `<ARoll />`], P), ["p1", "p2", "p3", "x"]],
      [project([X, `<ARoll range="2s..6s" />`], P), ["p2", "p3", "x"]],
      [project([`<ARoll id="ar" range="0s..2s" />`, X, `<ARoll range="2s..6s" id="ar_2" />`], P), ["x", "p1", "p2", "p3"]],
      [project([X, `<ARoll />`], [`<Draft block="n" text={""} />`]), ["n", "x"]],
      [project([X, `<Transition kind="crossfade" duration="0.5s" />`, Y, `<ARoll />`], P), ["p1", "p2", "p3", "x", "y"]],
      [project([X, `<Transition kind="crossfade" duration="0.5s" />`, Y, `<ARoll />`], P), ["y", "p1", "p2", "p3", "x"]],
      [project([X, `<Gap duration="1s" />`, `<ARoll />`, Y], P), ["y", "p1", "p2", "p3", "x"]]
    ];
    for (const [files, ids] of cases) {
      const { graph, plan, order } = await asked(files, ids);
      expect(narrativeOrderPatches(graph, plan, "main", order, facts)).toEqual(movedWhole(graph, plan, order));
    }
  });
});

describe("what a parent names inside a split subcomp is lent by the window that plays it once the subcomp is reordered", () => {
  // [p2, x, p1, p3]: the subcomp plays p2, p1, p3; "ar_2" plays p2 (subcomp 0s..2s) at 0s, x plays at
  // 2s, and "ar" (it held the old in point, p1) plays subcomp 2s..6s from 3s.
  const order = ["p2", "x", "p1", "p3"];
  async function placed(aRollRest: string[], files: (base: Files) => Files = (base) => base) {
    const base = project([X, `<ARoll id="ar" />`], P, { aRollRest, mainRest: [`<Title on="ar.hit" duration="0.5s">Hit</Title>`] });
    const result = await reorder(files(base), order);
    expect(result.story).toEqual(order);
    const title = compile(await load(result.files), facts).sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.kind === "title")!;
    return { on: /<Title on="([^"]+)"/.exec(result.files["/project/main.vml"] ?? "")?.[1], start: toNumber(title.start) };
  }

  test("a beat after a paragraph follows that paragraph's new out point", async () => {
    // p1 now ends 4s into the subcomp, inside "ar": the name stays "ar.hit", 5s into the parent.
    expect(await placed([`<Beat id="hit" after="p1" export={true} />`])).toEqual({ on: "ar.hit", start: 5 });
  });

  test.each([
    ["on a paragraph that stays", [`<Beat id="hit" on="p1" export={true} />`], { on: "ar.hit", start: 3 }],
    ["on a paragraph that moves to the other window", [`<Beat id="hit" on="p2" export={true} />`], { on: "ar_2.hit", start: 0 }],
    ["after a paragraph", [`<Beat id="hit" after="p2" export={true} />`], { on: "ar.hit", start: 3 }],
    ["at a time on the subcomp's clock", [`<Beat id="hit" at="3s" export={true} />`], { on: "ar.hit", start: 4 }],
    ["on a word", [`<Beat id="hit" on="p3" word="w5" export={true} />`], { on: "ar.hit", start: 6 }]
  ])("a beat %s", async (_name, aRollRest, expected) => {
    expect(await placed(aRollRest)).toEqual(expected);
  });

  test("a beat on a moment of the footage", async () => {
    // The take's moment at 3s plays inside p2's clip, now the first window's, 1s in.
    const result = await placed([`<Beat id="hit" on="c2.m" export={true} />`], (base) => ({
      ...base,
      "/project/main.vml": (base["/project/main.vml"] ?? "").replace(`<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`, `<Asset id="take" file="./take.mov" transcript="./take.vmlt"><Moment id="m" at="3s" /></Asset>`),
      "/project/a-roll.vml": (base["/project/a-roll.vml"] ?? "").replace(`<Clip ref="take" range="2s..4s" block="p2" />`, `<Clip ref="take" id="c2" range="2s..4s" block="p2" />`)
    }));
    expect(result).toEqual({ on: "ar_2.hit", start: 1 });
  });
});

describe("finding which window lends a name, from the reordered subcomp alone", () => {
  test("a trimmed placement splits while its parent still has the old trim: only the subcomp and what it places are compiled", async () => {
    const files = project([X, `<ARoll id="ar" range="0s..3s" />`], [`<Clip ref="take" range="0s..1s" block="p1" />`, `<Clip ref="take" range="1s..5s" block="p2" />`], { mainRest: [`<Title on="ar.p1" duration="0.5s">First</Title>`] });
    const result = await reorder(files, ["p2", "x", "p1"]);
    expect(result.story).toEqual(["p2", "x", "p1"]);
    expect(result.main).toEqual([`<ARoll range="0s..2s" id="ar_2" />`, X, `<ARoll id="ar" range="4s..5s" />`]);
    expect(result.files["/project/main.vml"]).toContain(`<Title on="ar.p1" duration="0.5s">First</Title>`);
  });

  test("a name the subcomp exports is lent by the one window that plays it, though a subcomp inside lends the same name where another window plays", async () => {
    const base = project([X, `<ARoll id="ar" />`], [`<Inner id="in" />`, `<Clip ref="take" range="4s..6s" block="p3" />`], {
      inner: [`<Clip ref="take" range="0s..2s" block="p1" />`, `<Clip ref="take" range="2s..4s" block="p2" />`],
      aRollRest: [`<Beat id="hit" on="in.hit" offset="3s" export={true} />`],
      mainRest: [`<Title on="ar.hit" duration="0.5s">Hit</Title>`]
    });
    const files = { ...base, "/project/inner.vml": sequenceFile("inner", [`<Clip ref="take" range="0s..2s" block="p1" />`, `<Clip ref="take" range="2s..4s" block="p2" />`], [`<Beat id="hit" at="1s" export={true} />`]) };
    const result = await reorder(files, ["p1", "x", "p2", "p3"]);
    expect(result.story).toEqual(["p1", "x", "p2", "p3"]);
    expect(result.files["/project/main.vml"]).toContain(`<Title on="ar_2.hit" duration="0.5s">Hit</Title>`);
    const title = compile(await load(result.files), facts).sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.kind === "title")!;
    expect(toNumber(title.start)).toBe(5);
  });
});

describe("a subcomp reordered from its own tab, three levels down", () => {
  // main places C trimmed; C places B whole; B places A (at the given speed); A says p1, p2, p3.
  function nested(trim: string, speed: string): Files {
    return {
      "/project/main.vml": sequenceFile("main", [`<C range="${trim}" />`], [], [`import C from "./c.vml"`, `<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`]),
      "/project/c.vml": sequenceFile("c", [`<B />`], [], [`import B from "./b.vml"`]),
      "/project/b.vml": sequenceFile("b", [`<A${speed} />`], [], [`import A from "./a.vml"`]),
      "/project/a.vml": sequenceFile("a", P),
      "/project/take.vmlt": words.join(" ")
    };
  }

  test.each([
    ["at speed 1", "2s..4s", "", `<C range="0s..2s" />`],
    ["through a placement at speed 2", "1s..2s", ` speed="2"`, `<C range="0s..1s" />`]
  ])("the root's trim keeps showing what it showed, %s", async (_name, trim, speed, expected) => {
    const files = nested(trim, speed);
    const graph = await load(files);
    const plan = compile(graph, facts);
    expect(storyIds(graph)).toEqual(["p2"]);
    const story = projectStory(narrativeOf(plan, "a"), buildContext(graph, facts).assets);
    const order = ["p2", "p1", "p3"].map((id) => {
      const block = story.blocks.find((candidate) => candidate.id === id);
      return { block: id, ...(block?.kind === "paragraph" ? { ranges: block.ranges } : {}) };
    });
    const written = applySourcePatches(graph, narrativeOrderPatches(graph, plan, "a", order, facts));
    expect(written.diagnostics).toEqual([]);
    const next = { ...files, ...written.files };
    expect(next["/project/main.vml"]).toContain(expected);
    expect(next["/project/c.vml"]).toContain(`<B />`);
    expect(storyIds(await load(next))).toEqual(["p2"]);
  });
});

describe("a beat on words of the whole placement", () => {
  test("moves to the window that plays the words", async () => {
    const result = await reorder(project([X, `<ARoll id="ar" />`], P, { mainRest: [`<Beat id="word" on="ar" word="w3" />`, `<Title on="word" duration="0.5s">W</Title>`] }), ["p1", "x", "p2", "p3"]);
    expect(result.story).toEqual(["p1", "x", "p2", "p3"]);
    expect(result.files["/project/main.vml"]).toContain(`<Beat id="word" on="ar_2" word="w3" />`);
    const title = compile(await load(result.files), facts).sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.kind === "title")!;
    // "ar_2" plays the subcomp from 2s, from 3s on here; w3 is said 3s into the subcomp.
    expect(toNumber(title.start)).toBe(4);
  });

  test("counts which saying it marks again, from that window's start", async () => {
    // The take's 2s..4s ("w2 w3") is said twice; the beat marks the second w3, in p3.
    const repeated = [`<Clip ref="take" range="2s..4s" block="p1" />`, `<Clip ref="take" range="0s..2s" block="p2" />`, `<Clip ref="take" range="2s..4s" block="p3" />`];
    const result = await reorder(project([X, `<ARoll id="ar" />`], repeated, { mainRest: [`<Beat id="word" on="ar" word="w3" occurrence={2} />`, `<Title on="word" duration="0.5s">W</Title>`] }), ["p1", "x", "p2", "p3"]);
    expect(result.story).toEqual(["p1", "x", "p2", "p3"]);
    expect(result.files["/project/main.vml"]).toContain(`<Beat id="word" on="ar_2" word="w3" />`);
    const title = compile(await load(result.files), facts).sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.kind === "title")!;
    expect(toNumber(title.start)).toBe(6);
  });
});

describe("an anchor moved onto a window lands where it did", () => {
  async function titleStart(files: Files): Promise<number> {
    const title = compile(await load(files), facts).sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.kind === "title")!;
    return toNumber(title.start);
  }

  test("a beat on words placed a little after them keeps its delay and its saying", async () => {
    const result = await reorder(project([X, `<ARoll id="ar" />`], P, { mainRest: [`<Beat id="word" on="ar" word="w2" offset="0.2s" />`, `<Title on="word" duration="0.5s">W</Title>`] }), ["p1", "x", "p2", "p3"]);
    expect(result.story).toEqual(["p1", "x", "p2", "p3"]);
    expect(result.files["/project/main.vml"]).toContain(`<Beat id="word" on="ar_2" word="w2" offset="0.2s" />`);
    // "ar_2" plays the subcomp from 2s, from 3s on here; w2 is said right at its start.
    expect(await titleStart(result.files)).toBe(3.2);
  });

  test("what comes after the placement comes after what played last in it, inside its window", async () => {
    const result = await reorder(project([X, `<ARoll id="ar" />`], P, { mainRest: [`<Beat id="end" after="ar" />`, `<Title on="end" duration="0.5s">End</Title>`] }), ["p3", "p1", "x", "p2"]);
    expect(result.story).toEqual(["p3", "p1", "x", "p2"]);
    // p3 played last; it now plays first, in "ar" (which holds p1, the old in point), and ends at 2s.
    expect(result.files["/project/main.vml"]).toContain(`<Beat id="end" after="ar.p3" />`);
    expect(await titleStart(result.files)).toBe(2);
  });

  test("an order is refused when a rewritten reference would land anywhere else, whatever form it is written in", async () => {
    // The placement's out point is the end of the gap after p3; after the order nothing names that instant.
    const message = await refused(project([X, `<ARoll id="ar" />`], [...P, `<Gap duration="1s" />`], { mainRest: [`<Beat id="end" after="ar" />`, `<Title on="end" duration="0.5s">End</Title>`] }), ["p3", "p1", "x", "p2"]);
    expect(message).toMatch(/no longer land where it did/);
  });
});

describe("what a placement shows besides story", () => {
  test("a trim that starts in the gap after a paragraph it hides moves whole with the paragraphs it shows", async () => {
    const aRoll = [P[0], `<Gap duration="1s" />`, `<Clip ref="take" range="2s..4s" block="p2" />`, `<Clip ref="take" range="4s..6s" block="p3" />`];
    const result = await reorder(project([X, `<ARoll range="2s..6s" />`], aRoll), ["p2", "p3", "x"]);
    expect(result.story).toEqual(["p2", "p3", "x"]);
    expect(result.main).toEqual([`<ARoll range="2s..6s" />`, X]);
    expect(result.aRoll).toEqual(aRoll);
  });

  test("a placement that shows only a gap is moved inside the storyline written again, as one patch", async () => {
    const aRoll = [`<Clip ref="take" range="0s..1s" block="p1" />`, `<Gap duration="1s" />`, `<Clip ref="take" range="1s..2s" block="p2" />`];
    const result = await reorder(project([`<ARoll range="0s..1s" />`, X, `<ARoll range="1s..2s" />`, `<ARoll range="2s..3s" />`], aRoll), ["p2", "x", "p1"]);
    expect(result.story).toEqual(["p2", "x", "p1"]);
    // The subcomp now plays p2, then p1 and its gap: the gap's placement follows the gap to 2s..3s.
    expect(result.aRoll).toEqual([aRoll[2], aRoll[0], aRoll[1]]);
    expect(result.main).toEqual([`<ARoll range="2s..3s" />`, `<ARoll range="0s..1s" />`, X, `<ARoll range="1s..2s" />`]);
  });
});
