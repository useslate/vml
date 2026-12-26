import { describe, expect, test } from "vitest";
import { applySourcePatches, check, compile, loadProject, lowerTimelinePatch, movedWordBeats, relabelStoryPatches, storyEditPatches, toNumber, type CompiledPlan, type HostFacts, type ProjectGraph, type SourcePatch } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "take.vmlt");
const words = ["so", "alpha", "so", "beta", "so", "gamma", "so", "delta"];

// One word a second: the word said at source second n is words[n].
const facts: HostFacts = {
  assets: { take: { duration: "8s" } },
  transcripts: {
    [transcript]: { words: words.map((text, index) => ({ text, start: { num: index, den: 1 }, end: { num: index * 2 + 1, den: 2 } })) }
  }
};

const ASSET = [`<Asset id="take" file="./take.mov" transcript="./take.vmlt">`, `  <Moment id="snap" at="3s" />`, `  <Moment id="swing" range="1s..2s" />`, `</Asset>`];

// main.vml imports each child as a tag named after its file; children[name] is the body of its sequence.
async function project(main: string[], children: Record<string, string[]> = {}) {
  // The take's first two words are the segment "open".
  const files: Record<string, string> = { [transcript]: `<Segment id="open">${words.slice(0, 2).join(" ")}</Segment> ${words.slice(2).join(" ")}` };
  const imports: string[] = [];
  for (const [name, body] of Object.entries(children)) {
    const tag = name.replace(/(^|-)(\w)/g, (_, __, letter: string) => letter.toUpperCase());
    imports.push(`import ${tag} from "./${name}.vml"`);
    // A child's own imports lead its body.
    const own = body.filter((line) => line.startsWith("import "));
    files[projectFile(root, `${name}.vml`)] = [...own, `<Sequence id="${name}">`, ...body.filter((line) => !own.includes(line)), `</Sequence>`].join("\n");
  }
  const own = main.filter((line) => line.startsWith("import "));
  files[entry] = [...imports, ...own, ...ASSET, `<Sequence id="main">`, ...main.filter((line) => !own.includes(line)), `</Sequence>`].join("\n");
  return loadProject(entry, memoryHost(files, root));
}

const storyline = (...items: string[]) => [`  <Storyline>`, ...items.map((item) => `    ${item}`), `  </Storyline>`];
const A_ROLL = storyline(`<Clip ref="take" range="2s..4s" block="p1" />`, `<Clip ref="take" range="4s..8s" block="p2" />`);

// The project once patches are written, reloaded.
async function written(graph: ProjectGraph, patches: SourcePatch[]) {
  const result = applySourcePatches(graph, patches);
  expect(result.diagnostics).toEqual([]);
  const files = Object.fromEntries([...graph.documents.entries()].map(([path, document]) => [path, result.files[path] ?? document.text]));
  return { graph: await loadProject(entry, memoryHost(files, root)), text: files[entry] ?? "" };
}

// The item of main whose markup holds `marker`.
function itemAt(graph: ProjectGraph, plan: CompiledPlan, marker: string) {
  const at = graph.documents.get(entry)?.text.indexOf(marker) ?? -1;
  const found = plan.sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.sourceMap.file === entry && operation.sourceMap.start.offset <= at && at < operation.sourceMap.end.offset);
  if (!found) throw new Error(`missing ${marker}`);
  return found;
}

function startOf(plan: CompiledPlan, text: string): number | undefined {
  const operation = plan.sequences.find((sequence) => sequence.id === "main")?.operations.find((candidate) => candidate.kind === "title" && candidate.text === text);
  return operation ? toNumber(operation.start) : undefined;
}

function hook(plan: CompiledPlan, id: string): [number, number] | undefined {
  const found = plan.sequences.find((sequence) => sequence.id === "main")?.hooks.find((candidate) => candidate.id === id);
  return found ? [toNumber(found.range.start), toNumber(found.range.end)] : undefined;
}

describe("a subcomp lends its parent anchors", () => {
  test("what a subcomp says is the parent's to hang on, where the trimmed placement plays it", async () => {
    const graph = await project([...storyline(`<ARoll range="1s..4s" />`), `  <Title on="p2">Second</Title>`], { "a-roll": A_ROLL });
    expect(check(graph, facts)).toEqual([]);
    const plan = compile(graph, facts);
    // p2 starts 2s into the subcomp; the placement starts playing it 1s in.
    expect(hook(plan, "p2")).toEqual([1, 3]);
    expect(startOf(plan, "Second")).toBe(1);
  });

  test("an exported beat is lent under its name and under the placement's id; a private one is not", async () => {
    const child = [...A_ROLL, `  <Beat id="hit" at="1s" export={true} />`, `  <Beat id="quiet" at="2s" />`];
    const graph = await project([...storyline(`<Clip ref="take" range="0s..2s" />`, `<ARoll id="a" />`), `  <Title on="hit">By name</Title>`, `  <Title on="a.hit">By placement</Title>`], { "a-roll": child });
    expect(check(graph, facts)).toEqual([]);
    const plan = compile(graph, facts);
    expect(startOf(plan, "By name")).toBe(3);
    expect(startOf(plan, "By placement")).toBe(3);
    expect(hook(plan, "quiet")).toBeUndefined();

    const hidden = await project([...storyline(`<ARoll />`), `  <Title on="quiet">Private</Title>`], { "a-roll": child });
    expect(check(hidden, facts).length).toBeGreaterThan(0);
  });

  test("a beat a parent writes on a subcomp's export lends it one level further only when exported again", async () => {
    const inner = [...A_ROLL, `  <Beat id="hit" at="1s" export={true} />`];
    const middle = [`import ARoll from "./a-roll.vml"`, ...storyline(`<Gap duration="1s" />`, `<ARoll />`), `  <Beat id="again" on="hit" export={true} />`];
    const graph = await project([...storyline(`<Middle />`), `  <Title on="again">Outer</Title>`], { "a-roll": inner, middle });
    expect(check(graph, facts)).toEqual([]);
    expect(startOf(compile(graph, facts), "Outer")).toBe(2);
    const unexported = await project([...storyline(`<Middle />`), `  <Title on="hit">Too deep</Title>`], { "a-roll": inner, middle: [`import ARoll from "./a-roll.vml"`, ...storyline(`<ARoll />`)] });
    expect(check(unexported, facts).length).toBeGreaterThan(0);
  });

  test("an anchor the placement's trim hides is unavailable, and a beat cannot hang on its own name", async () => {
    const child = [...storyline(`<Gap duration="4s" />`), `  <Beat id="hit" at="1s" export={true} />`];
    const hidden = await project([...storyline(`<ARoll range="2s..4s" />`), `  <Title on="hit">Gone</Title>`], { "a-roll": child });
    expect(() => compile(hidden, facts)).toThrow(/does not play here/);
    const itself = await project([...storyline(`<ARoll id="a" />`), `  <Beat id="hit" on="hit" export={true} />`], { "a-roll": child });
    expect(check(itself, facts).map((diagnostic) => diagnostic.code)).toContain("VML_BEAT_ANCHOR");
    // Exported again under its name through the placement: one level up it is one anchor.
    const relent = await project([...storyline(`<Middle />`), `  <Title on="hit">Up</Title>`], {
      "a-roll": child,
      middle: [`import ARoll from "./a-roll.vml"`, ...storyline(`<ARoll id="a" />`), `  <Beat id="hit" on="a.hit" export={true} />`]
    });
    expect(check(relent, facts)).toEqual([]);
    expect(startOf(compile(relent, facts), "Up")).toBe(1);
  });

  test("two subcomps lending one name make it ambiguous until the placement names it", async () => {
    const child = (at: string) => [...storyline(`<Gap duration="4s" />`), `  <Beat id="hit" at="${at}" export={true} />`];
    const ambiguous = await project([...storyline(`<One />`, `<Two />`), `  <Title on="hit">Which</Title>`], { one: child("1s"), two: child("2s") });
    expect(() => compile(ambiguous, facts)).toThrow(/names more than one anchor/);
    const named = await project([...storyline(`<One id="first" />`, `<Two id="second" />`), `  <Title on="second.hit">Second</Title>`], { one: child("1s"), two: child("2s") });
    expect(startOf(compile(named, facts), "Second")).toBe(6);
  });
});

describe("beats on spoken words", () => {
  test("a beat on a word spans the words that say it, inside the parent or a subcomp, picking the saying with occurrence", async () => {
    const graph = await project(
      [
        ...storyline(`<Clip ref="take" id="open" range="0s..2s" />`, `<ARoll />`),
        `  <Beat id="first" on="open" word="alpha" />`,
        `  <Beat id="second-so" on="p2" word="so" occurrence="2" />`,
        `  <Beat id="phrase" on="p2" word="gamma so delta" />`
      ],
      { "a-roll": A_ROLL }
    );
    expect(check(graph, facts)).toEqual([]);
    const plan = compile(graph, facts);
    expect(hook(plan, "first")).toEqual([1, 1.5]);
    // p2 plays source 4s..8s from 4s in the parent: its second "so" is source 6s.
    expect(hook(plan, "second-so")).toEqual([6, 6.5]);
    expect(hook(plan, "phrase")).toEqual([5, 7.5]);
  });

  test("a word not said during the hook fails, and word needs on", async () => {
    // Whoever wrote it is told what is said instead.
    const written = async (beat: string, talk = `<Clip ref="take" id="talk" range="0s..3s" />`) =>
      project([...storyline(talk), `  <Beat id="nope" on="talk" ${beat} />`]);
    for (const [graph, why] of [
      [await written(`word="alfa so"`), 'The nearest said there is "alpha so".'],
      [await written(`word="alpha" occurrence="2"`), "It is said there fewer than 2 times."],
      [await written(`word="alpha"`, `<Title id="talk" duration="2s">Quiet</Title>`), "No words are known there."]
    ] as const) {
      expect(() => compile(graph, facts)).toThrow(`is not said during "talk". ${why}`);
    }
    // What hangs on a beat that failed is not blamed on a trim as well.
    const missing = await project([...storyline(`<Clip ref="take" id="open" range="0s..2s" />`), `  <Beat id="nope" on="open" word="delta" />`, `  <Title on="nope">After</Title>`]);
    expect(() => compile(missing, facts)).toThrow(/is not said during/);
    expect(() => compile(missing, facts)).not.toThrow(/does not play here/);
    const loose = await project([...storyline(`<Clip ref="take" range="0s..2s" />`), `  <Beat id="nope" at="1s" word="alpha" />`]);
    expect(check(loose, facts).map((diagnostic) => diagnostic.code)).toContain("VML_BEAT_WORD");
  });
});

describe("items with ids are anchors once placed", () => {
  test("a clip's moments are anchors as id.moment where it plays them, instants included", async () => {
    const graph = await project([...storyline(`<Clip ref="take" id="shot" range="0.5s..5s" />`), `  <Title on="shot.snap">Snap</Title>`, `  <Title on="shot.swing">Swing</Title>`]);
    expect(check(graph, facts)).toEqual([]);
    const plan = compile(graph, facts);
    expect(hook(plan, "shot.snap")).toEqual([2.5, 2.5]);
    expect(hook(plan, "shot.swing")).toEqual([0.5, 1.5]);
    expect(startOf(plan, "Snap")).toBe(2.5);
  });

  test("a clip cannot play an instant moment", async () => {
    const graph = await project(storyline(`<Clip ref="take" moment="snap" />`));
    expect(check(graph, facts).map((diagnostic) => diagnostic.code)).toContain("VML_MOMENT_INSTANT");
  });

  test("a beat can follow a connected item written after it, and a cycle fails", async () => {
    const graph = await project([
      ...storyline(`<Clip ref="take" id="open" range="0s..3s" />`),
      `  <Beat id="next" after="card" />`,
      `  <Title id="card" on="open">Card</Title>`,
      `  <Title on="next">Next</Title>`
    ]);
    expect(check(graph, facts)).toEqual([]);
    expect(startOf(compile(graph, facts), "Next")).toBe(3);

    const cycle = await project([...storyline(`<Gap duration="3s" />`), `  <Beat id="b" after="t" />`, `  <Title id="t" on="b">Loop</Title>`]);
    expect(() => compile(cycle, facts)).toThrow(/hang on each other/);
  });
});

describe("one name, one meaning", () => {
  test("a segment the parent says itself is its own, in either order, as before subcomps lent names; the placement's id reaches the subcomp's", async () => {
    const child = { "a-roll": storyline(`<Clip ref="take" segment="open" />`) };
    // Each saying of "open" takes the same time, so the two cards swap places with the order.
    const starts = async (order: string[]) => {
      const plan = compile(await project([...storyline(...order), `  <Title on="open">Which</Title>`, `  <Title on="c.open">Lent</Title>`], child), facts);
      return [startOf(plan, "Which"), startOf(plan, "Lent")];
    };
    const [ownSecond, lentFirst] = await starts([`<ARoll id="c" />`, `<Clip ref="take" segment="open" />`]);
    expect(lentFirst).toBe(0);
    expect(ownSecond).toBeGreaterThan(0);
    expect(await starts([`<Clip ref="take" segment="open" />`, `<ARoll id="c" />`])).toEqual([0, ownSecond]);
  });

  test("a paragraph's name is public even where the subcomp gives it to an item or a beat", async () => {
    const byItem = await project([...storyline(`<Gap duration="1s" />`, `<ARoll />`), `  <Title on="p">Item</Title>`], { "a-roll": storyline(`<Clip ref="take" id="p" block="p" range="2s..4s" />`) });
    expect(check(byItem, facts)).toEqual([]);
    expect(startOf(compile(byItem, facts), "Item")).toBe(1);
    const byBeat = await project([...storyline(`<ARoll />`), `  <Title on="p">Beat</Title>`], { "a-roll": [...storyline(`<Clip ref="take" block="p" range="2s..4s" />`), `  <Beat id="p" at="1s" />`] });
    expect(startOf(compile(byBeat, facts), "Beat")).toBe(1);
  });

  test("a clip whose id is its segment's name is one anchor", async () => {
    const graph = await project([...storyline(`<Clip ref="take" segment="open" id="open" />`), `  <Title on="open">Open</Title>`]);
    expect(check(graph, facts)).toEqual([]);
    expect(startOf(compile(graph, facts), "Open")).toBe(0);
  });

  test("a phrase starts during its hook and may run on past it", async () => {
    const graph = await project([...storyline(`<Clip ref="take" id="first" range="0s..2s" />`, `<Clip ref="take" range="2s..4s" />`), `  <Beat id="cross" on="first" word="alpha so" />`]);
    expect(hook(compile(graph, facts), "cross")).toEqual([1, 2.5]);
  });

  test("a paragraph re-exported under its own name is one anchor further up", async () => {
    const graph = await project([...storyline(`<Gap duration="1s" />`, `<Middle />`), `  <Title on="p2">Up</Title>`], {
      "a-roll": A_ROLL,
      middle: [`import ARoll from "./a-roll.vml"`, ...storyline(`<ARoll id="c" />`), `  <Beat id="p2" on="c.p2" export={true} />`]
    });
    expect(check(graph, facts)).toEqual([]);
    expect(startOf(compile(graph, facts), "Up")).toBe(3);
  });

  test("a beat cannot take the name of a clip's moment", async () => {
    const graph = await project([...storyline(`<Clip ref="take" id="shot" range="0s..5s" />`), `  <Beat id="shot.snap" at="1s" />`]);
    expect(check(graph, facts).map((diagnostic) => diagnostic.code)).toContain("VML_DUPLICATE_HOOK");
  });

  test("an exported instant at a placement's out point is not played", async () => {
    const graph = await project([...storyline(`<ARoll range="1s..4s" />`), `  <Title on="end">End</Title>`], { "a-roll": [...storyline(`<Gap duration="4s" />`), `  <Beat id="end" at="4s" export={true} />`] });
    expect(() => compile(graph, facts)).toThrow(/does not play here/);
  });

  test("a re-export under a paragraph's name keeps it said, all the way up", async () => {
    const graph = await project([...storyline(`<Outer />`), `  <Title on="p2">Top</Title>`], {
      "a-roll": A_ROLL,
      middle: [`import ARoll from "./a-roll.vml"`, ...storyline(`<ARoll id="a" />`), `  <Beat id="p2" on="a.p2" export={true} />`],
      outer: [`import Middle from "./middle.vml"`, ...storyline(`<Middle />`)]
    });
    expect(check(graph, facts)).toEqual([]);
    expect(startOf(compile(graph, facts), "Top")).toBe(2);
  });

  test("a component's paragraph is lent like any other", async () => {
    const graph = await project([...storyline(`<ARoll />`), `  <Title on="p">Card</Title>`], { "a-roll": storyline(`<Component name="card" block="p" duration="4s" />`) });
    expect(check(graph, facts)).toEqual([]);
    expect(startOf(compile(graph, facts), "Card")).toBe(0);
  });

  test("an import cycle is reported, not overflowed", async () => {
    const graph = await project(storyline(`<ARoll />`), { "a-roll": [`import Main from "./main.vml"`, ...storyline(`<Main />`)] });
    expect(() => check(graph, facts)).not.toThrow();
  });

  test("a paragraph named like a moment leaves the name to the moment", async () => {
    const graph = await project([...storyline(`<Clip ref="take" id="shot" block="shot.snap" range="0s..5s" />`), `  <Title on="shot.snap">Snap</Title>`]);
    expect(check(graph, facts)).toEqual([]);
    expect(startOf(compile(graph, facts), "Snap")).toBe(3);
  });

  test("trimming an item hung on a moment keeps its offset from the moment", async () => {
    const graph = await project([...storyline(`<Gap duration="1s" />`, `<Clip ref="take" id="shot" range="0s..4s" />`), `  <Clip ref="take" on="shot.snap" range="0s..2s" offset="0.5s" />`]);
    const plan = compile(graph, facts);
    const hung = plan.sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.anchorHook === "shot.snap");
    if (!hung) throw new Error("missing hung clip");
    expect(toNumber(hung.start)).toBe(4.5);
    const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "trimItem", sequenceId: "main", operationId: hung.id, edge: "start", frame: 150 }));
    expect(result.diagnostics).toEqual([]);
    const files = Object.fromEntries([...graph.documents.entries()].map(([path, document]) => [path, result.files[path] ?? document.text]));
    const trimmed = compile(await loadProject(entry, memoryHost(files, root)), facts).sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.anchorHook === "shot.snap");
    expect(trimmed && [toNumber(trimmed.start), toNumber(trimmed.duration)]).toEqual([5, 1.5]);
  });
});

describe("edits follow the anchors", () => {
  test("a connected item never takes a name the sequence already has: what names it keeps meaning what it did", async () => {
    // A paragraph's name, and a storyline item's id: the overlay is no anchor under either.
    const graph = await project([
      ...storyline(`<Clip ref="take" id="shot" block="p" range="0s..6s" />`),
      `  <Title id="p" on="shot" offset="1s" duration="2s">Card</Title>`,
      `  <Title id="shot" on="shot" offset="2s" duration="1s">Named</Title>`,
      `  <Title on="p" duration="1s">On the paragraph</Title>`
    ]);
    expect(check(graph, facts).filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
    const plan = compile(graph, facts);
    expect(startOf(plan, "Named")).toBe(2);
    expect(startOf(plan, "On the paragraph")).toBe(0);
  });

  test("two overlays with one id: the first written is the anchor", async () => {
    const graph = await project([
      ...storyline(`<Clip ref="take" range="0s..6s" />`),
      `  <Beat id="b" at="0s" />`,
      `  <Title id="card" on="b" offset="1s" duration="2s">First</Title>`,
      `  <Title id="card" on="b" offset="3s" duration="2s">Second</Title>`,
      `  <Title on="card" duration="1s">Follows</Title>`
    ]);
    expect(check(graph, facts).filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
    expect(startOf(compile(graph, facts), "Follows")).toBe(1);
  });

  test("a name the parent has itself stays its own through edits to a subcomp that says it too", async () => {
    const child = { "a-roll": storyline(`<Clip ref="take" segment="open" />`) };
    const graph = await project([...storyline(`<Clip id="open" ref="take" range="4s..6s" />`, `<ARoll />`), `  <Title on="open" duration="1s">KEEP</Title>`], child);
    const plan = compile(graph, facts);
    expect(startOf(plan, "KEEP")).toBe(0);
    // Deleting the subcomp leaves what hangs on the parent's own anchor.
    const deleted = await written(graph, lowerTimelinePatch(graph, plan, { kind: "deleteItem", sequenceId: "main", operationId: itemAt(graph, plan, "<ARoll").id }));
    expect(deleted.text).toContain("KEEP");
    expect(startOf(compile(deleted.graph, facts), "KEEP")).toBe(0);
    // And moving what hangs there finds the parent's anchor to hang on.
    const moved = await written(graph, lowerTimelinePatch(graph, plan, { kind: "moveItem", sequenceId: "main", operationId: itemAt(graph, plan, "KEEP").id, frame: 30 }));
    expect(startOf(compile(moved.graph, facts), "KEEP")).toBe(1);
  });

  test("connected items and sound take names in the order they are written", async () => {
    const graph = await project([
      ...storyline(`<Clip ref="take" id="base" range="0s..6s" />`),
      `  <Audio id="cue" ref="take" role="music" on="base" offset="1s" range="0s..1s" />`,
      `  <Title id="cue" on="base" offset="3s" duration="1s">CARD</Title>`,
      `  <Title on="cue" duration="1s">FOLLOW</Title>`
    ]);
    expect(startOf(compile(graph, facts), "FOLLOW")).toBe(1);
  });

  test("moving a named connected item never hangs it on itself", async () => {
    const graph = await project([...storyline(`<Gap duration="5s" />`), `  <Beat id="b" at="0s" />`, `  <Title id="card" on="b" duration="3s">Card</Title>`]);
    const plan = compile(graph, facts);
    const card = plan.sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.kind === "title");
    if (!card) throw new Error("missing card");
    const moved = await written(graph, lowerTimelinePatch(graph, plan, { kind: "moveItem", sequenceId: "main", operationId: card.id, frame: 30 }));
    expect(moved.text).not.toContain(`on="card"`);
    expect(startOf(compile(moved.graph, facts), "Card")).toBe(1);
  });

  test("relabelling a paragraph renames the beats on it", async () => {
    const graph = await project([...storyline(`<Clip ref="take" block="p" range="0s..4s" />`), `  <Beat id="span" on="p" />`, `  <Title on="span">Card</Title>`]);
    const relabelled = await written(graph, relabelStoryPatches(graph, "main", (block) => `new-${block}`));
    expect(relabelled.text).toContain(`on="new-p"`);
    expect(startOf(compile(relabelled.graph, facts), "Card")).toBe(0);
  });

  test("deleting an item takes what hangs on it, on its moments, its segment and what its placement lends", async () => {
    // Deletes the storyline item whose markup holds `marker`.
    const remove = async (main: string[], children: Record<string, string[]>, marker: string) => {
      const graph = await project(main, children);
      const plan = compile(graph, facts);
      const target = itemAt(graph, plan, marker);
      const after = await written(graph, lowerTimelinePatch(graph, plan, { kind: "deleteItem", sequenceId: "main", operationId: target.id }));
      expect(check(after.graph, facts)).toEqual([]);
      return after.text;
    };
    const chained = await remove([...storyline(`<Clip ref="take" id="shot" range="0s..5s" />`, `<Gap duration="1s" />`), `  <Title id="card" on="shot">Card</Title>`, `  <Title on="card">Next</Title>`, `  <Title on="shot.snap">Snap</Title>`], {}, `id="shot"`);
    expect(chained).not.toMatch(/Card|Next|Snap/);
    const said = await remove([...storyline(`<Clip ref="take" segment="open" id="intro" />`, `<Gap duration="1s" />`), `  <Title on="open">Open</Title>`], {}, `id="intro"`);
    expect(said).not.toContain("Open");
    const placed = await remove([...storyline(`<ARoll id="c" />`, `<Gap duration="1s" />`), `  <Title on="c.p2">Qualified</Title>`, `  <Title on="p1">Lent</Title>`], { "a-roll": A_ROLL }, "<ARoll");
    expect(placed).not.toMatch(/Qualified|Lent/);
  });

  test("deleting an item keeps a beat whose name only looks like one of its anchors", async () => {
    const graph = await project([...storyline(`<Clip ref="take" id="shot" range="0s..5s" />`, `<Gap duration="5s" />`), `  <Beat id="shot.independent" at="7s" />`, `  <Title on="shot.independent">Keep</Title>`]);
    const plan = compile(graph, facts);
    const after = await written(graph, lowerTimelinePatch(graph, plan, { kind: "deleteItem", sequenceId: "main", operationId: itemAt(graph, plan, `id="shot"`).id }));
    expect(after.text).toContain("Keep");
  });

  test("a demoted placement never hangs on what it lends, and refuses to strand what hangs on it", async () => {
    const lone = await project(storyline(`<ARoll id="shot" />`, `<Title id="stay" duration="3s">Stay</Title>`), { "a-roll": A_ROLL });
    const lonePlan = compile(lone, facts);
    const demoted = await written(lone, lowerTimelinePatch(lone, lonePlan, { kind: "moveItem", sequenceId: "main", operationId: itemAt(lone, lonePlan, "<ARoll").id, frame: 30, toTrack: "connected" }));
    expect(check(demoted.graph, facts)).toEqual([]);

    const attached = await project([...storyline(`<ARoll />`, `<Title id="stay" duration="3s">Stay</Title>`), `  <Title on="p1">Attached</Title>`], { "a-roll": A_ROLL });
    const attachedPlan = compile(attached, facts);
    expect(() => lowerTimelinePatch(attached, attachedPlan, { kind: "moveItem", sequenceId: "main", operationId: itemAt(attached, attachedPlan, "<ARoll").id, frame: 30, toTrack: "connected" })).toThrow(/move or remove them first/);
  });

  test("a demoted clip whose id names a paragraph still on the storyline leaves the name to the paragraph, as on main", async () => {
    const graph = await project([...storyline(`<Clip ref="take" id="shot" block="shot" range="0s..4s" />`, `<Clip ref="take" block="shot" range="4s..5s" />`, `<Title id="stay" duration="3s">Stay</Title>`), `  <Title on="shot" duration="1s">On the paragraph</Title>`]);
    const plan = compile(graph, facts);
    const moved = await written(graph, lowerTimelinePatch(graph, plan, { kind: "moveItem", sequenceId: "main", operationId: itemAt(graph, plan, `id="shot"`).id, frame: 30, toTrack: "connected" }));
    expect(check(moved.graph, facts).filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
    const after = compile(moved.graph, facts);
    const paragraph = after.sequences.find((sequence) => sequence.id === "main")?.hooks.find((hook) => hook.id === "shot" && hook.block === true);
    expect(paragraph && toNumber(paragraph.range.start)).toBe(startOf(after, "On the paragraph"));
  });

  test("a moved item never hangs on the moments of what hangs on it", async () => {
    const graph = await project([...storyline(`<Gap duration="10s" />`), `  <Beat id="b" at="0s" />`, `  <Title id="card" on="b" duration="3s">Card</Title>`, `  <Clip id="shot" ref="take" on="card" offset="3s" range="0s..5s" />`]);
    const plan = compile(graph, facts);
    const moved = await written(graph, lowerTimelinePatch(graph, plan, { kind: "moveItem", sequenceId: "main", operationId: itemAt(graph, plan, `id="card"`).id, frame: 180 }));
    expect(moved.text).not.toContain(`on="shot.snap"`);
    expect(() => compile(moved.graph, facts)).not.toThrow();
  });

  test("deleting a connected subcomp leaves alone what hangs on a beat named like its exports", async () => {
    const child = [...storyline(`<Gap duration="2s" />`), `  <Beat id="hit" at="1s" export={true} />`];
    const graph = await project([...storyline(`<Gap duration="8s" />`), `  <Beat id="base" at="0s" />`, `  <Beat id="hit" at="4s" />`, `  <ARoll id="c" on="base" />`, `  <Title on="hit">KEEP</Title>`], { "a-roll": child });
    const plan = compile(graph, facts);
    const after = await written(graph, lowerTimelinePatch(graph, plan, { kind: "deleteItem", sequenceId: "main", operationId: itemAt(graph, plan, `<ARoll`).id }));
    expect(after.text).toContain("KEEP");
  });

  test("a parent paragraph keeps its name over a subcomp's export of it; the placement's id reaches the export", async () => {
    const graph = await project([...storyline(`<Clip ref="take" block="hit" range="0s..2s" />`, `<ARoll id="c" />`), `  <Title on="hit">Card</Title>`, `  <Title on="c.hit">Exported</Title>`], { "a-roll": [...storyline(`<Gap duration="2s" />`), `  <Beat id="hit" at="1s" export={true} />`] });
    const plan = compile(graph, facts);
    expect(startOf(plan, "Card")).toBe(0);
    expect(startOf(plan, "Exported")).toBe(3);
  });

  test("removing a paragraph takes what hangs on its clip's moments, and what hangs on that", async () => {
    const graph = await project([...storyline(`<Clip ref="take" id="shot" block="p" range="0s..4s" />`, `<Gap duration="2s" />`), `  <Title id="card" on="shot.snap">Card</Title>`, `  <Title on="card">Next</Title>`]);
    const after = await written(graph, storyEditPatches(graph, "main", [{ kind: "remove", block: "p" }]));
    expect(after.text).not.toMatch(/Card|Next/);
    expect(check(after.graph, facts)).toEqual([]);
  });

  test("a moved item never names an ambiguous anchor", async () => {
    const child = [...storyline(`<Gap duration="2s" />`), `  <Beat id="hit" at="1s" export={true} />`];
    const graph = await project([...storyline(`<ARoll />`, `<ARoll />`), `  <Beat id="base" at="0s" />`, `  <Title on="base" duration="0.5s">MOVE</Title>`], { "a-roll": child });
    const plan = compile(graph, facts);
    const moved = await written(graph, lowerTimelinePatch(graph, plan, { kind: "moveItem", sequenceId: "main", operationId: itemAt(graph, plan, "MOVE").id, frame: 90 }));
    expect(moved.text).not.toContain(`on="hit"`);
    expect(() => compile(moved.graph, facts)).not.toThrow();
  });

  test("relabelling a paragraph leaves what names a beat of the same name", async () => {
    const graph = await project([...storyline(`<Clip ref="take" block="p" range="0s..4s" />`), `  <Beat id="p" at="1s" />`, `  <Beat id="next" on="p" />`, `  <Title on="next">Card</Title>`]);
    const relabelled = await written(graph, relabelStoryPatches(graph, "main", (block) => `new-${block}`));
    expect(relabelled.text).toContain(`<Beat id="next" on="p" />`);
    expect(startOf(compile(relabelled.graph, facts), "Card")).toBe(1);
  });

  test("the clip named after its segment says it, whichever is written first", async () => {
    for (const order of [[`<Clip ref="take" segment="open" id="a" />`, `<Clip ref="take" segment="open" id="open" />`], [`<Clip ref="take" segment="open" id="open" />`, `<Clip ref="take" segment="open" id="a" />`]]) {
      const graph = await project([...storyline(...order), `  <Title on="open">Open</Title>`]);
      expect(check(graph, facts)).toEqual([]);
      const plan = compile(graph, facts);
      const named = itemAt(graph, plan, `id="open"`);
      expect(startOf(plan, "Open")).toBe(toNumber(named.start));
    }
  });

  test("splitting a clip takes the moments the right half plays with it", async () => {
    const graph = await project([...storyline(`<Clip ref="take" id="shot" range="0s..8s" />`), `  <Title on="shot.snap">Snap</Title>`]);
    const plan = compile(graph, facts);
    const split = await written(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId: itemAt(graph, plan, `id="shot"`).id, frame: 60 }));
    expect(split.text).toContain(`on="shot_2.snap"`);
    expect(startOf(compile(split.graph, facts), "Snap")).toBe(3);
  });

  test("a recorded paragraph keeps what names its segment: as written while its stretch holds, by the clip's id once it changes", async () => {
    const clip = `<Clip ref="take" segment="open" id="shot" block="p" range="0s..3.5s" />`;
    const graph = await project([...storyline(clip), `  <Title on="open">Open</Title>`]);
    const unchanged = await written(graph, storyEditPatches(graph, "main", [{ kind: "setRanges", block: "p", ranges: [{ asset: "take", start: 0, end: 3500 }] }]));
    expect(unchanged.text).toContain(clip);
    const changed = await written(graph, storyEditPatches(graph, "main", [{ kind: "setRanges", block: "p", ranges: [{ asset: "take", start: 0, end: 3000 }] }]));
    expect(changed.text).toContain(`<Title on="shot">`);
    expect(startOf(compile(changed.graph, facts), "Open")).toBe(0);
    // A parent that names it through the placement keeps it while the stretch holds.
    const parent = await project([...storyline(`<ARoll id="c" />`), `  <Title on="c.open">Open</Title>`], { "a-roll": storyline(clip) });
    const held = await written(parent, storyEditPatches(parent, "a-roll", [{ kind: "setRanges", block: "p", ranges: [{ asset: "take", start: 0, end: 3500 }] }]));
    expect(startOf(compile(held.graph, facts), "Open")).toBe(0);
  });

  test("splits and cuts carry moments to the right piece, for beats and connected clips too", async () => {
    const split = async (main: string[], marker: string, patch: { kind: "splitItem"; frame: number } | { kind: "cutRangeInItem"; range: { start: { num: number; den: number }; end: { num: number; den: number } } }) => {
      const graph = await project(main);
      const plan = compile(graph, facts);
      const after = await written(graph, lowerTimelinePatch(graph, plan, { ...patch, sequenceId: "main", operationId: itemAt(graph, plan, marker).id }));
      expect(() => compile(after.graph, facts)).not.toThrow();
      return after;
    };
    const beat = await split([...storyline(`<Clip ref="take" id="shot" range="0s..8s" />`), `  <Beat id="hit" on="shot.snap" />`, `  <Title on="hit">Hit</Title>`], `id="shot"`, { kind: "splitItem", frame: 60 });
    expect(beat.text).toContain(`<Beat id="hit" on="shot_2.snap" />`);
    expect(startOf(compile(beat.graph, facts), "Hit")).toBe(3);
    const connected = await split([...storyline(`<Gap duration="10s" />`), `  <Beat id="base" at="0s" />`, `  <Clip ref="take" id="shot" on="base" range="0s..8s" />`, `  <Title on="shot.snap">Snap</Title>`], `id="shot"`, { kind: "splitItem", frame: 60 });
    expect(startOf(compile(connected.graph, facts), "Snap")).toBe(3);
    const cut = await split([...storyline(`<Clip ref="take" id="shot" range="0s..8s" />`), `  <Title on="shot.snap">Snap</Title>`], `id="shot"`, { kind: "cutRangeInItem", range: { start: { num: 1, den: 1 }, end: { num: 2, den: 1 } } });
    expect(startOf(compile(cut.graph, facts), "Snap")).toBe(2);
  });

  test("a cut keeps what the pieces still play: moment spans, sound moments, segment names; and takes what hangs on what it cuts away", async () => {
    const edited = async (main: string[], marker: string, patch: { kind: "splitItem"; frame: number } | { kind: "cutRangeInItem"; range: { start: { num: number; den: number }; end: { num: number; den: number } } }) => {
      const graph = await project(main);
      const plan = compile(graph, facts);
      const after = await written(graph, lowerTimelinePatch(graph, plan, { ...patch, sequenceId: "main", operationId: itemAt(graph, plan, marker).id }));
      // A cut segment clip warns that its pieces' ranges win over the segment; nothing fails.
      expect(check(after.graph, facts).filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
      return { text: after.text, plan: compile(after.graph, facts) };
    };
    const second = (n: number) => ({ num: n * 4, den: 4 });
    const swing = await edited([...storyline(`<Clip ref="take" id="shot" range="0s..8s" />`), `  <Title on="shot.swing">SWING</Title>`], `id="shot"`, { kind: "cutRangeInItem", range: { start: second(0.5), end: second(1.5) } });
    // swing is 1s..2s: only the right piece still plays part of it.
    expect(swing.text).toContain(`<Title on="shot_2.swing">SWING</Title>`);
    const chained = await edited([...storyline(`<Clip ref="take" id="shot" range="0s..8s" />`), `  <Title id="card" on="shot" offset="2s" duration="0.5s">CARD</Title>`, `  <Title on="card">NEXT</Title>`], `id="shot"`, { kind: "cutRangeInItem", range: { start: second(1), end: second(3) } });
    expect(chained.text).not.toMatch(/CARD|NEXT/);
    const alias = await edited([...storyline(`<Clip ref="take" id="shot" segment="open" />`, `<Gap duration="2s" />`), `  <Title on="open" offset="1.25s" duration="0.1s">OPEN</Title>`], `id="shot"`, { kind: "cutRangeInItem", range: { start: second(0.5), end: second(1) } });
    expect(startOf(alias.plan, "OPEN")).toBe(0.75);
  });

  test("splitting sound takes its moments to the right piece", async () => {
    const graph = await project([...storyline(`<Gap duration="10s" />`), `  <Audio id="hit" role="sfx" ref="take" range="0s..8s" />`, `  <Title on="hit.snap">SNAP</Title>`]);
    const plan = compile(graph, facts);
    const after = await written(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId: itemAt(graph, plan, `id="hit"`).id, frame: 60 }));
    expect(after.text).toContain(`on="hit_2.snap"`);
    expect(startOf(compile(after.graph, facts), "SNAP")).toBe(3);
  });

  test("an unchanged stretch leaves a segment clip as written, so a parent keeps its name", async () => {
    const clip = `<Clip ref="take" id="shot" segment="open" block="p" />`;
    const graph = await project([...storyline(`<ARoll id="c" />`), `  <Title on="c.open">Open</Title>`], { "a-roll": storyline(clip) });
    const plan = compile(graph, facts);
    const spans = (element: { range: { start: { offset: number } } }) => {
      const operation = plan.sequences.find((sequence) => sequence.id === "a-roll")?.operations.find((candidate) => candidate.sourceMap.start.offset === element.range.start.offset);
      return operation?.source?.range ? { start: toNumber(operation.source.range.start) * 1000, end: toNumber(operation.source.range.end) * 1000 } : undefined;
    };
    const after = await written(graph, storyEditPatches(graph, "a-roll", [{ kind: "setRanges", block: "p", ranges: [{ asset: "take", start: 0, end: 1500 }] }], spans));
    expect(check(after.graph, facts)).toEqual([]);
  });

  test("cutting an item's head keeps its moments under its id, and a split id leaves taken moment names alone", async () => {
    const head = await project([...storyline(`<Clip ref="take" id="shot" range="0s..8s" />`), `  <Title on="shot.snap">SNAP</Title>`]);
    const headPlan = compile(head, facts);
    const cut = await written(head, lowerTimelinePatch(head, headPlan, { kind: "cutRangeInItem", sequenceId: "main", operationId: itemAt(head, headPlan, `id="shot"`).id, range: { start: { num: 0, den: 1 }, end: { num: 1, den: 1 } } }));
    expect(startOf(compile(cut.graph, facts), "SNAP")).toBe(2);

    const taken = await project([...storyline(`<Clip ref="take" id="shot" range="0s..8s" />`), `  <Beat id="shot_2.snap" at="6s" />`, `  <Title on="shot_2.snap">KEEP</Title>`]);
    const takenPlan = compile(taken, facts);
    const split = await written(taken, lowerTimelinePatch(taken, takenPlan, { kind: "splitItem", sequenceId: "main", operationId: itemAt(taken, takenPlan, `id="shot"`).id, frame: 60 }));
    expect(split.text).toContain(`id="shot_3"`);
    expect(startOf(compile(split.graph, facts), "KEEP")).toBe(6);
  });

  test("a cut takes only what hangs on the edited item's own names, and a split id avoids every moment name", async () => {
    const graph = await project([...storyline(`<Clip ref="take" id="open" range="0s..8s" />`), `  <Clip ref="take" segment="open" on="open" offset="1s" />`, `  <Title on="open" offset="1.3s" duration="1s">KEEP</Title>`]);
    const plan = compile(graph, facts);
    const connected = plan.sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.track === "connected" && operation.kind === "clip");
    if (!connected) throw new Error("missing connected clip");
    const cut = await written(graph, lowerTimelinePatch(graph, plan, { kind: "cutRangeInItem", sequenceId: "main", operationId: connected.id, range: { start: { num: 5, den: 4 }, end: { num: 3, den: 2 } } }));
    expect(cut.text).toContain("KEEP");

    // swing (1s..2s) does not play in 4s..8s, yet `shot_2.swing` is a name the split id would give.
    const taken = await project([...storyline(`<Clip ref="take" id="shot" range="4s..8s" />`), `  <Beat id="shot_2.swing" at="1s" />`]);
    const takenPlan = compile(taken, facts);
    const split = await written(taken, lowerTimelinePatch(taken, takenPlan, { kind: "splitItem", sequenceId: "main", operationId: itemAt(taken, takenPlan, `id="shot"`).id, frame: 60 }));
    expect(split.text).toContain(`id="shot_3"`);
    expect(check(split.graph, facts)).toEqual([]);
  });

  test("a split takes word beats to the piece that says the word, counting sayings from its start", async () => {
    const graph = await project([...storyline(`<Clip ref="take" id="shot" range="0s..8s" />`), `  <Beat id="hit" on="shot" word="so" occurrence="3" />`, `  <Beat id="g" on="shot" word="gamma" />`, `  <Title on="hit">HIT</Title>`, `  <Title on="g">G</Title>`]);
    const plan = compile(graph, facts);
    const split = await written(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId: itemAt(graph, plan, `id="shot"`).id, frame: 60 }));
    expect(split.text).toContain(`<Beat id="hit" on="shot_2" word="so" occurrence="2" />`);
    const after = compile(split.graph, facts);
    expect([startOf(after, "HIT"), startOf(after, "G")]).toEqual([4, 5]);
  });

  test("a split placement takes what only its right piece lends, and lends what spans both once", async () => {
    const exported = await project([...storyline(`<ARoll id="c" />`), `  <Title on="c.hit">HIT</Title>`], { "a-roll": [...storyline(`<Gap duration="8s" />`), `  <Beat id="hit" at="4s" export={true} />`] });
    const exportedPlan = compile(exported, facts);
    const split = await written(exported, lowerTimelinePatch(exported, exportedPlan, { kind: "splitItem", sequenceId: "main", operationId: itemAt(exported, exportedPlan, "<ARoll").id, frame: 60 }));
    expect(split.text).toContain(`on="c_2.hit"`);
    expect(startOf(compile(split.graph, facts), "HIT")).toBe(4);

    const spanning = await project([...storyline(`<ARoll id="c" />`), `  <Title on="p2">P2</Title>`], { "a-roll": A_ROLL });
    const spanningPlan = compile(spanning, facts);
    const halves = await written(spanning, lowerTimelinePatch(spanning, spanningPlan, { kind: "splitItem", sequenceId: "main", operationId: itemAt(spanning, spanningPlan, "<ARoll").id, frame: 90 }));
    expect(hook(compile(halves.graph, facts), "p2")).toEqual([2, 6]);
  });

  test("deleting one placement keeps what hangs on a name another placement still lends", async () => {
    const graph = await project([...storyline(`<ARoll id="a" range="0s..2s" />`, `<ARoll id="b" range="2s..6s" />`), `  <Title on="p2">KEEP</Title>`], { "a-roll": A_ROLL });
    const plan = compile(graph, facts);
    const after = await written(graph, lowerTimelinePatch(graph, plan, { kind: "deleteItem", sequenceId: "main", operationId: itemAt(graph, plan, `id="a"`).id }));
    expect(after.text).toContain("KEEP");
  });

  test("placing a subcomp twice in full lends its names twice: ambiguous, not merged", async () => {
    const graph = await project([...storyline(`<ARoll id="a" />`, `<ARoll id="b" />`), `  <Title on="open">OPEN</Title>`], { "a-roll": storyline(`<Clip ref="take" segment="open" />`) });
    expect(() => compile(graph, facts)).toThrow(/names more than one anchor/);
  });

  test("splitting a transcript shorthand takes word beats to the piece that says the word", async () => {
    const graph = await project([`import T from "./take.vmlt"`, ...storyline(`<Transcript ref={T} />`), `  <Beat id="hit" on="open" word="alpha" />`, `  <Title on="hit">HIT</Title>`]);
    const plan = compile(graph, facts);
    const open = plan.sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.transcript?.segment === "open");
    if (!open) throw new Error("missing open");
    const split = await written(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId: open.id, frame: 30 }));
    expect(startOf(compile(split.graph, facts), "HIT")).toBe(1);
  });

  test("cutting away the word a beat on a placement's anchor names takes the beat, never another saying", async () => {
    const graph = await project([...storyline(`<ARoll id="c" />`), `  <Beat id="hit" on="c.p" word="so" />`, `  <Title on="hit">HIT</Title>`], { "a-roll": storyline(`<Clip ref="take" block="p" range="0s..8s" />`) });
    const plan = compile(graph, facts);
    const cut = await written(graph, lowerTimelinePatch(graph, plan, { kind: "cutRangeInItem", sequenceId: "main", operationId: itemAt(graph, plan, "<ARoll").id, range: { start: { num: 0, den: 1 }, end: { num: 1, den: 1 } } }));
    expect(cut.text).not.toMatch(/HIT|id="hit"/);
  });

  test("word beats on what a placement lends follow the word: to the right piece's name on a split, gone with it on a cut", async () => {
    const child = { "a-roll": storyline(`<Clip ref="take" block="p" range="0s..8s" />`) };
    const qualified = await project([...storyline(`<ARoll id="c" />`), `  <Beat id="hit" on="c.p" word="so" occurrence="3" />`, `  <Title on="hit">HIT</Title>`], child);
    const qualifiedPlan = compile(qualified, facts);
    const split = await written(qualified, lowerTimelinePatch(qualified, qualifiedPlan, { kind: "splitItem", sequenceId: "main", operationId: itemAt(qualified, qualifiedPlan, "<ARoll").id, frame: 90 }));
    expect(split.text).toContain(`<Beat id="hit" on="c_2.p" word="so" />`);
    expect(startOf(compile(split.graph, facts), "HIT")).toBe(4);

    for (const placement of [`<ARoll id="c" />`, `<ARoll />`]) {
      const plain = await project([...storyline(placement), `  <Beat id="hit" on="p" word="so" />`, `  <Title on="hit">HIT</Title>`], child);
      const plainPlan = compile(plain, facts);
      const cut = await written(plain, lowerTimelinePatch(plain, plainPlan, { kind: "cutRangeInItem", sequenceId: "main", operationId: itemAt(plain, plainPlan, "<ARoll").id, range: { start: { num: 0, den: 1 }, end: { num: 1, den: 1 } } }));
      expect(cut.text).not.toMatch(/HIT|id="hit"/);
    }

    // Split, the name stays whole: the third "so" is still its third.
    const whole = await project([...storyline(`<ARoll />`), `  <Beat id="hit" on="p" word="so" occurrence="3" />`, `  <Title on="hit">HIT</Title>`], child);
    const wholePlan = compile(whole, facts);
    const halves = await written(whole, lowerTimelinePatch(whole, wholePlan, { kind: "splitItem", sequenceId: "main", operationId: itemAt(whole, wholePlan, "<ARoll").id, frame: 90 }));
    expect(startOf(compile(halves.graph, facts), "HIT")).toBe(4);
  });

  test("a cut that would leave a word beat on other words is caught: through a phrase, a shared name, or a beat alias", async () => {
    const moved = async (main: string[], children: Record<string, string[]>, marker: string, range: [number, number]) => {
      const graph = await project(main, children);
      const plan = compile(graph, facts);
      const after = await written(graph, lowerTimelinePatch(graph, plan, { kind: "cutRangeInItem", sequenceId: "main", operationId: itemAt(graph, plan, marker).id, range: { start: { num: range[0] * 2, den: 2 }, end: { num: range[1] * 2, den: 2 } } }));
      return movedWordBeats({ graph, plan }, { graph: after.graph, plan: compile(after.graph, facts) }, facts).map((found) => found.beat);
    };
    // A cut elsewhere leaves the beat on its words.
    expect(await moved([...storyline(`<Clip ref="take" id="c" range="0s..8s" />`), `  <Beat id="hit" on="c" word="alpha" />`], {}, `id="c"`, [6, 7])).toEqual([]);
    const child = { "a-roll": storyline(`<Clip ref="take" block="p" range="0s..8s" />`) };
    expect(await moved([...storyline(`<ARoll id="c" range="0s..4s" />`, `<ARoll id="d" range="4s..8s" />`), `  <Beat id="hit" on="p" word="so" />`], child, `id="c"`, [0, 1])).toEqual(["hit"]);
    expect(await moved([...storyline(`<Clip ref="take" id="c" range="0s..8s" />`), `  <Beat id="alias" on="c" />`, `  <Beat id="hit" on="alias" word="so" />`], {}, `id="c"`, [0, 1])).toEqual(["hit"]);
  });
});
