import { describe, expect, test } from "vitest";
import { applySourcePatches, loadProject, normalizeStoryPatches, storyEditPatches, type StoryEdit } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "take.vmlt");

function project(storyline: string[]): string {
  return [
    `<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`,
    `<Asset id="broll" file="./broll.mov" />`,
    `<Sequence id="main">`,
    `  <Storyline>`,
    ...storyline.map((line) => `    ${line}`),
    `  </Storyline>`,
    `</Sequence>`
  ].join("\n");
}

async function load(storyline: string[]) {
  return loadProject(entry, memoryHost({ [entry]: project(storyline), [transcript]: "hello there" }, root));
}

/** The storyline lines of the project after the patches. */
function storylineOf(source: string): string[] {
  const lines = source.split("\n");
  return lines.slice(lines.indexOf("  <Storyline>") + 1, lines.indexOf("  </Storyline>")).map((line) => line.trim());
}

async function edited(storyline: string[], ...edits: StoryEdit[]): Promise<string[]> {
  const graph = await load(storyline);
  const result = applySourcePatches(graph, storyEditPatches(graph, "main", edits));
  expect(result.diagnostics).toEqual([]);
  return storylineOf(result.files[entry]!);
}

async function normalized(storyline: string[]): Promise<string[]> {
  const graph = await load(storyline);
  let minted = 0;
  const result = applySourcePatches(graph, normalizeStoryPatches(graph, () => `new${(minted += 1)}`));
  expect(result.diagnostics).toEqual([]);
  return storylineOf(result.files[entry] ?? project(storyline));
}

describe("story edits", () => {
  test("typing replaces what a draft says, whatever characters it holds", async () => {
    expect(await edited([`<Draft block="a" text={"old"} />`], { kind: "setText", block: "a", text: 'She said "5 > 3" — fine.\nNext line' })).toEqual([
      `<Draft block="a" text={"She said \\"5 > 3\\" — fine.\\nNext line"} />`
    ]);
  });

  test("a first paragraph goes at the top of the storyline, a later one after its anchor", async () => {
    expect(await edited([], { kind: "insert", paragraphs: [{ block: "a", as: "draft", text: "First." }] })).toEqual([`<Draft block="a" text={"First."} />`]);
    expect(
      await edited([`<Clip ref="broll" />`, `<Draft block="a" text={"One."} />`], { kind: "insert", paragraphs: [{ block: "h", as: "heading", level: 2, text: "Intro" }] })
    ).toEqual([`<Heading block="h" level={2} text={"Intro"} />`, `<Clip ref="broll" />`, `<Draft block="a" text={"One."} />`]);
    expect(
      await edited([`<Draft block="a" text={"One."} />`, `<Draft block="d" text={"Four."} />`], {
        kind: "insert",
        paragraphs: [
          { block: "b", as: "draft", text: "Two." },
          { block: "c", as: "draft", text: "Three." }
        ],
        after: { block: "a" }
      })
    ).toEqual([`<Draft block="a" text={"One."} />`, `<Draft block="b" text={"Two."} />`, `<Draft block="c" text={"Three."} />`, `<Draft block="d" text={"Four."} />`]);
  });

  test("a paragraph written after a recorded one goes after all its clips", async () => {
    expect(
      await edited(
        [`<Draft block="a" text={"As written."} />`, `<Clip ref="take" range="0s..1s" block="a" />`, `<Clip ref="take" range="2s..3s" block="a" />`, `<Clip ref="broll" />`],
        { kind: "insert", paragraphs: [{ block: "b", as: "draft", text: "Next." }], after: { block: "a" } }
      )
    ).toEqual([
      `<Draft block="a" text={"As written."} />`,
      `<Clip ref="take" range="0s..1s" block="a" />`,
      `<Clip ref="take" range="2s..3s" block="a" />`,
      `<Draft block="b" text={"Next."} />`,
      `<Clip ref="broll" />`
    ]);
  });

  test("Enter is the paragraph retyped up to the caret and a new one after it", async () => {
    expect(
      await edited(
        [`<Draft block="a" text={"One. Two."} />`],
        { kind: "setText", block: "a", text: "One. " },
        { kind: "insert", paragraphs: [{ block: "b", as: "draft", text: "Two." }], after: { block: "a" } }
      )
    ).toEqual([
      `<Draft block="a" text={"One. "} />`,
      `<Draft block="b" text={"Two."} />`
    ]);
  });

  test("Backspace at the start is the paragraph before retyped with both, and this one removed", async () => {
    expect(
      await edited(
        [`<Draft block="a" text={"One. "} />`, `<Draft block="b" text={"Two."} />`],
        { kind: "setText", block: "a", text: "One. Two." },
        { kind: "remove", block: "b" }
      )
    ).toEqual([
      `<Draft block="a" text={"One. Two."} />`
    ]);
  });

  test("a draft becomes a heading and back, keeping its words and its id", async () => {
    expect(await edited([`<Draft block="a" text={"Why it matters"} />`], { kind: "rewrite", paragraph: { block: "a", as: "heading", level: 2, text: "Why it matters" } })).toEqual([
      `<Heading block="a" level={2} text={"Why it matters"} />`
    ]);
    expect(await edited([`<Heading block="a" level={2} text={"Why it matters"} />`], { kind: "rewrite", paragraph: { block: "a", as: "draft", text: "Why it matters" } })).toEqual([
      `<Draft block="a" text={"Why it matters"} />`
    ]);
  });

  test("a paragraph rewritten and one written after it land together", async () => {
    expect(
      await edited(
        [`<Draft block="a" text={"# Intro"} />`, `<Draft block="c" text={"Later."} />`],
        { kind: "rewrite", paragraph: { block: "a", as: "heading", level: 1, text: "Intro" } },
        { kind: "insert", paragraphs: [{ block: "b", as: "draft", text: "First line." }], after: { block: "a" } },
        { kind: "remove", block: "c" }
      )
    ).toEqual([`<Heading block="a" level={1} text={"Intro"} />`, `<Draft block="b" text={"First line."} />`]);
  });

  test("removing a paragraph takes out what was written, not the footage", async () => {
    expect(await edited([`<Draft block="a" text={""} />`, `<Clip ref="broll" />`], { kind: "remove", block: "a" })).toEqual([`<Clip ref="broll" />`]);
  });
});

describe("a recorded paragraph", () => {
  test("goes back to what was written when its footage is taken out, with what was laid over that footage", async () => {
    expect(
      await edited(
        [
          `<Draft block="a" text={"Said once."} />`,
          `<Clip ref="take" range="0s..1s" block="a" />`,
          `<Clip ref="take" range="2s..3s" block="a" />`,
          `<Draft block="b" text={"Said twice."} />`,
          `<Clip ref="take" range="4s..5s" block="b" />`
        ],
        { kind: "setRanges", block: "a", ranges: [] }
      )
    ).toEqual([`<Draft block="a" text={"Said once."} />`, `<Draft block="b" text={"Said twice."} />`, `<Clip ref="take" range="4s..5s" block="b" />`]);
  });
});

describe("a title that stands for a paragraph", () => {
  const titled = [`<Draft block="a" text={"A title here."} />`, `<Component name="typewriter" block="a" duration="4s" />`, `<Draft block="b" text={"Next."} />`];

  test("keeps its paragraph's id, and goes when the paragraph is recorded or removed", async () => {
    expect(await normalized(titled)).toEqual(titled);
    expect(await edited(titled, { kind: "setRanges", block: "a", ranges: [{ asset: "take", start: 0, end: 1000 }] })).toEqual([
      `<Draft block="a" text={"A title here."} />`,
      `<Clip ref="take" range="0s..1s" block="a" />`,
      `<Draft block="b" text={"Next."} />`
    ]);
    expect(await edited(titled, { kind: "remove", block: "a" })).toEqual([`<Draft block="b" text={"Next."} />`]);
  });

  test("is retyped through what was written, not through the title", async () => {
    expect(await edited(titled, { kind: "setText", block: "a", text: "Another title." })).toEqual([
      `<Draft block="a" text={"Another title."} />`,
      `<Component name="typewriter" block="a" duration="4s" />`,
      `<Draft block="b" text={"Next."} />`
    ]);
  });
});

describe("paragraph ids", () => {
  test("every written item and every cut of a take is given a paragraph", async () => {
    expect(
      await normalized([`<Heading text={"Intro"} />`, `<Draft text={"Hello > there"} />`, `<Clip ref="take" range="0s..1s" />`, `<Clip ref="take" range="2s..3s" />`])
    ).toEqual([
      `<Heading text={"Intro"} block="new1" />`,
      `<Draft text={"Hello > there"} block="new2" />`,
      `<Clip ref="take" range="0s..1s" block="new3" />`,
      `<Clip ref="take" range="2s..3s" block="new4" />`
    ]);
  });

  test("footage that is not a cut of a spoken take is left out of the story", async () => {
    expect(await normalized([`<Clip ref="broll" range="0s..1s" />`, `<Clip ref="take" />`, `<Clip ref="take" range="0s..1s" audio="off" />`])).toEqual([
      `<Clip ref="broll" range="0s..1s" />`,
      `<Clip ref="take" />`,
      `<Clip ref="take" range="0s..1s" audio="off" />`
    ]);
  });

  test("a clip placed between two clips of a paragraph joins it", async () => {
    expect(
      await normalized([`<Clip ref="take" range="0s..1s" block="a" />`, `<Clip ref="take" range="1s..2s" />`, `<Clip ref="take" range="2s..3s" block="a" />`])
    ).toEqual([
      `<Clip ref="take" range="0s..1s" block="a" />`,
      `<Clip ref="take" range="1s..2s" block="a" />`,
      `<Clip ref="take" range="2s..3s" block="a" />`
    ]);
  });

  test("a paragraph plays in one place: where its id comes back later, that run is a new paragraph", async () => {
    expect(
      await normalized([
        `<Draft block="a" text={"As written."} />`,
        `<Clip ref="take" range="0s..1s" block="a" />`,
        `<Clip ref="take" range="1s..2s" block="b" />`,
        `<Clip ref="take" range="2s..3s" block="a" />`,
        `<Draft block="b" text={"Copied line."} />`
      ])
    ).toEqual([
      `<Draft block="a" text={"As written."} />`,
      `<Clip ref="take" range="0s..1s" block="a" />`,
      `<Clip ref="take" range="1s..2s" block="b" />`,
      `<Clip ref="take" range="2s..3s" block="new1" />`,
      `<Draft block="new2" text={"Copied line."} />`
    ]);
  });

  test("a run that comes back under a used id stays one paragraph", async () => {
    expect(
      await normalized([
        `<Clip ref="take" range="0s..1s" block="a" />`,
        `<Clip ref="take" range="1s..2s" block="b" />`,
        `<Clip ref="take" range="2s..3s" block="a" />`,
        `<Clip ref="take" range="3s..4s" />`,
        `<Clip ref="take" range="4s..5s" block="a" />`
      ])
    ).toEqual([
      `<Clip ref="take" range="0s..1s" block="a" />`,
      `<Clip ref="take" range="1s..2s" block="b" />`,
      `<Clip ref="take" range="2s..3s" block="new1" />`,
      `<Clip ref="take" range="3s..4s" block="new1" />`,
      `<Clip ref="take" range="4s..5s" block="new1" />`
    ]);
  });

  test("a take placed whole as a transcript is written out as its cuts, each a paragraph", async () => {
    const cuts = projectFile(root, "cuts.vmlt");
    const graph = await loadProject(
      entry,
      memoryHost(
        {
          [entry]: [
            `import Cuts from "./cuts.vmlt"`,
            `<Asset id="take" file="./take.mov" transcript="./cuts.vmlt" />`,
            `<Sequence id="main">`,
            `  <Storyline>`,
            `    <Transcript ref={Cuts} />`,
            `  </Storyline>`,
            `</Sequence>`
          ].join("\n"),
          [cuts]: `um <Segment id="first">hello there</Segment> so <Segment id="second">this is it</Segment>`
        },
        root
      )
    );
    let minted = 0;
    const result = applySourcePatches(graph, normalizeStoryPatches(graph, () => `new${(minted += 1)}`));

    expect(result.diagnostics).toEqual([]);
    expect(storylineOf(result.files[entry]!)).toEqual([
      `<Clip ref="take" segment="first" uid="ln_first" block="new1" />`,
      `<Clip ref="take" segment="second" uid="ln_second" block="new2" />`
    ]);
  });

  test("a story whose ids are in order is left as it is", async () => {
    const graph = await load([`<Heading block="h" text={"Intro"} />`, `<Draft block="a" text={"One."} />`, `<Clip ref="take" range="0s..1s" block="a" />`]);

    expect(normalizeStoryPatches(graph, () => "unused")).toEqual([]);
  });
});
