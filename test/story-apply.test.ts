import { describe, expect, test } from "vitest";
import {
  applySourcePatches,
  buildContext,
  check,
  compile,
  loadProject,
  projectStory,
  storyEditPatches,
  storyEditsToward,
  storyOrderPatches,
  type HostFacts,
  type Story,
  type StoryBlock
} from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "take.vmlt");

const facts: HostFacts = {
  assets: { take: { duration: "60s" }, broll: { duration: "10s" } },
  transcripts: {
    [transcript]: {
      words: Array.from({ length: 40 }, (_, index) => ({ text: `w${index}`, start: { num: index, den: 1 }, end: { num: index * 2 + 1, den: 2 } }))
    }
  }
};

function source(storyline: string[], rest: string[] = []): string {
  return [
    `<Asset id="take" file="./take.mov" transcript="./take.vmlt" slate="clip-1" />`,
    `<Asset id="broll" file="./broll.mov" />`,
    `<Sequence id="main">`,
    `  <Storyline>`,
    ...storyline.map((line) => `    ${line}`),
    `  </Storyline>`,
    ...rest.map((line) => `  ${line}`),
    `</Sequence>`
  ].join("\n");
}

async function load(text: string) {
  return loadProject(entry, memoryHost({ [entry]: text, [transcript]: Array.from({ length: 40 }, (_, index) => `w${index}`).join(" ") }, root));
}

function told(graph: Awaited<ReturnType<typeof load>>): Story {
  expect(check(graph, facts).filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
  return projectStory(compile(graph, facts).sequences[0]!, buildContext(graph, facts).assets);
}

/** The project after its story is made to tell `target`: the paragraphs first, then their order. */
async function applied(storyline: string[], target: Story, rest: string[] = []): Promise<{ lines: string[]; rest: string[]; story: Story }> {
  const before = await load(source(storyline, rest));
  const { edits, order } = storyEditsToward(told(before), target);
  const written = applySourcePatches(before, storyEditPatches(before, "main", edits));
  expect(written.diagnostics).toEqual([]);
  const between = await load(written.files[entry] ?? source(storyline, rest));
  const ordered = applySourcePatches(between, storyOrderPatches(between, "main", order));
  expect(ordered.diagnostics).toEqual([]);
  const text = ordered.files[entry] ?? written.files[entry] ?? source(storyline, rest);
  const lines = text.split("\n");
  const close = lines.indexOf("  </Storyline>");
  return {
    lines: lines.slice(lines.indexOf("  <Storyline>") + 1, close).map((line) => line.trim()),
    rest: lines.slice(close + 1, -1).map((line) => line.trim()),
    story: told(await load(text))
  };
}

const heading = (id: string, text: string, level = 1): StoryBlock => ({ id, kind: "heading", level, text });
const draft = (id: string, text: string): StoryBlock => ({ id, kind: "paragraph", text, ranges: [] });
const recorded = (id: string, text: string, ...spans: Array<[number, number]>): StoryBlock => ({
  id,
  kind: "paragraph",
  text,
  ranges: spans.map(([start, end]) => ({ asset: "take", clip: "clip-1", start, end }))
});

const checkout = [
  `<Heading block="h" level={1} text={"Intro"} />`,
  `<Clip ref="broll" />`,
  `<Draft block="a" text={"As written."} />`,
  `<Clip ref="take" id="first" range="0s..2s" block="a" class="lcut-0.25" gain={0.8} />`,
  `<Transition kind="crossfade" duration="0.2s" />`,
  `<Clip ref="take" range="3s..4.5s" block="a" />`,
  `<Gap duration="1s" />`,
  `<Draft block="b" text={"Still to record."} />`
];
const laidOver = [`<Clip ref="broll" on="first" range="0s..1s" />`];

describe("a story applied to a checkout", () => {
  test("changes nothing when the checkout already tells it", async () => {
    const before = await load(source(checkout, laidOver));
    const { lines, rest, story } = await applied(checkout, told(before), laidOver);

    expect(lines).toEqual(checkout);
    expect(rest).toEqual(laidOver);
    expect(story).toEqual(told(before));
  });

  test("retypes, writes and takes out paragraphs where they stand", async () => {
    const target: Story = {
      blocks: [heading("h", "Opening", 2), recorded("a", "As rewritten.", [0, 2000], [3000, 4500]), draft("n", "New thought."), recorded("r", "", [10000, 12000])]
    };
    const { lines, story } = await applied(checkout, target, laidOver);

    expect(story).toEqual(target);
    expect(lines).toEqual([
      `<Heading block="h" level={2} text={"Opening"} />`,
      `<Clip ref="broll" />`,
      `<Draft block="a" text={"As rewritten."} />`,
      `<Clip ref="take" id="first" range="0s..2s" block="a" class="lcut-0.25" gain={0.8} />`,
      `<Transition kind="crossfade" duration="0.2s" />`,
      `<Clip ref="take" range="3s..4.5s" block="a" />`,
      `<Gap duration="1s" />`,
      `<Draft block="n" text={"New thought."} />`,
      // A new clip takes its look from the nearest clip of the same take.
      `<Clip ref="take" range="10s..12s" block="r" />`
    ]);
  });

  test("moves a kept stretch's edges, adds a stretch with the look of its take, and drops one with what was laid over it", async () => {
    const trimmed: Story = { blocks: [heading("h", "Intro"), recorded("a", "As written.", [500, 1800], [1900, 2600]), draft("b", "Still to record.")] };
    const first = await applied(checkout, trimmed, laidOver);

    expect(first.story).toEqual(trimmed);
    expect(first.lines).toContain(`<Clip ref="take" id="first" range="0.5s..1.8s" block="a" class="lcut-0.25" gain={0.8} />`);
    expect(first.lines).toContain(`<Clip ref="take" range="1.9s..2.6s" block="a" class="lcut-0.25" gain={0.8} />`);
    expect(first.rest).toEqual(laidOver);

    const dropped: Story = { blocks: [heading("h", "Intro"), recorded("a", "As written.", [3000, 4500]), draft("b", "Still to record.")] };
    const second = await applied(checkout, dropped, laidOver);

    expect(second.story).toEqual(dropped);
    expect(second.lines.some((line) => line.includes(`id="first"`))).toBe(false);
    expect(second.rest).toEqual([]);
  });

  test("moves paragraphs with everything that sits beside them", async () => {
    const target: Story = { blocks: [draft("b", "Still to record."), recorded("a", "As written.", [3000, 4500], [0, 2000]), heading("h", "Intro")] };
    const { lines, rest, story } = await applied(checkout, target, laidOver);

    expect(story).toEqual(target);
    expect(rest).toEqual(laidOver);
    // The b-roll travels with the paragraph it led into and the gap with the clip before it.
    // The transition joined two clips that are no longer side by side, so it is gone.
    expect(lines).toEqual([
      `<Draft block="b" text={"Still to record."} />`,
      `<Clip ref="broll" />`,
      `<Draft block="a" text={"As written."} />`,
      `<Clip ref="take" range="3s..4.5s" block="a" />`,
      `<Gap duration="1s" />`,
      `<Clip ref="take" id="first" range="0s..2s" block="a" class="lcut-0.25" gain={0.8} />`,
      `<Heading block="h" level={1} text={"Intro"} />`
    ]);
  });

  test("a remote text change preserves blade pieces before a later kept stretch", async () => {
    const bladed = [
      `<Draft block="a" text={"Before."} />`,
      `<Clip ref="take" id="left" range="0s..2s" block="a" />`,
      `<Clip ref="take" id="right" range="2s..4s" block="a" gain={0.5} />`,
      `<Clip ref="take" range="10s..12s" block="a" />`
    ];
    const target: Story = { blocks: [recorded("a", "After.", [0, 4000], [10000, 12000])] };
    const { lines, story } = await applied(bladed, target);

    expect(story).toEqual(target);
    expect(lines).toEqual([`<Draft block="a" text={"After."} />`, ...bladed.slice(1)]);
  });

  test("trims a stretch that a blade cut in two without dropping either clip", async () => {
    const bladed = [
      `<Clip ref="take" id="left" range="0s..2s" block="a" class="lcut-0.25" />`,
      `<Clip ref="take" id="right" range="2s..4s" block="a" gain={0.5} />`,
      `<Draft block="b" text={"Next."} />`
    ];
    const over = [`<Clip ref="broll" on="right" range="0s..1s" />`];
    const target: Story = { blocks: [recorded("a", "", [500, 3000]), draft("b", "Next.")] };
    const { lines, rest, story } = await applied(bladed, target, over);

    expect(story).toEqual(target);
    expect(lines).toEqual([
      `<Clip ref="take" id="left" range="0.5s..2s" block="a" class="lcut-0.25" />`,
      `<Clip ref="take" id="right" range="2s..3s" block="a" gain={0.5} />`,
      `<Draft block="b" text={"Next."} />`
    ]);
    expect(rest).toEqual(over);
  });

  test("keeps a paragraph whose recording is cleared as an empty draft when nothing was written for it", async () => {
    const target: Story = { blocks: [draft("r", ""), draft("b", "Next.")] };
    const { lines, story } = await applied([`<Clip ref="take" range="0s..2s" block="r" />`, `<Draft block="b" text={"Next."} />`], target);

    expect(story).toEqual(target);
    expect(lines).toEqual([`<Draft block="r" text={""} />`, `<Draft block="b" text={"Next."} />`]);
  });

  test("keeps a comment and a blank line with the line they stand before when paragraphs move", async () => {
    const commented = [`<Draft block="a" text={"One."} />`, ``, `{/* the turn */}`, `<Draft block="b" text={"Two."} />`, `<Draft block="c" text={"Three."} />`];
    const target: Story = { blocks: [draft("b", "Two."), draft("a", "One."), draft("c", "Three.")] };
    const { lines, story } = await applied(commented, target);

    expect(story).toEqual(target);
    expect(lines).toEqual([`{/* the turn */}`, `<Draft block="b" text={"Two."} />`, `<Draft block="a" text={"One."} />`, `<Draft block="c" text={"Three."} />`]);
  });

  test("turns a heading into a paragraph and back by writing it again", async () => {
    const target: Story = { blocks: [draft("h", "Intro, said plainly."), heading("b", "Still to record.", 3), recorded("a", "As written.", [0, 2000], [3000, 4500])] };
    const { story } = await applied(checkout, target, laidOver);

    expect(story).toEqual(target);
  });

  test("empties the story", async () => {
    const { lines, rest, story } = await applied(checkout, { blocks: [] }, laidOver);

    expect(story).toEqual({ blocks: [] });
    expect(lines).toEqual([`<Clip ref="broll" />`, `<Gap duration="1s" />`]);
    expect(rest).toEqual([]);
  });
});
