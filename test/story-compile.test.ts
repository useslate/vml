import { describe, expect, test } from "vitest";
import { check, compile, loadProject, type CompiledSequence, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "take.vmlt");

// Ten words a second apart: one word a second once pauses are capped.
const facts: HostFacts = {
  assets: { take: { duration: "60s" } },
  transcripts: {
    [transcript]: {
      words: ["hello", "there", "this", "is", "the", "take"].map((text, index) => ({
        text,
        start: { num: index, den: 1 },
        end: { num: index * 2 + 1, den: 2 }
      }))
    }
  }
};

async function sequence(storyline: string[], hostFacts: HostFacts = facts, connected: string[] = []): Promise<CompiledSequence> {
  const graph = await loadProject(
    entry,
    memoryHost(
      {
        [entry]: [
          `<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`,
          `<Sequence id="main">`,
          `  <Storyline>`,
          ...storyline.map((line) => `    ${line}`),
          `  </Storyline>`,
          ...connected.map((line) => `  ${line}`),
          `</Sequence>`
        ].join("\n"),
        [transcript]: "hello there this is the take"
      },
      root
    )
  );
  expect(check(graph, hostFacts).filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
  return compile(graph, hostFacts).sequences[0]!;
}

describe("story items on the storyline", () => {
  test("a draft holds its place for as long as its words take to say", async () => {
    const compiled = await sequence([
      `<Draft block="b1" text={"Seven words at one hundred and forty."} />`,
      `<Clip ref="take" range="0s..2s" />`
    ]);

    const [draft, clip] = compiled.operations;
    expect(draft).toMatchObject({ kind: "draft", track: "storyline", block: "b1", text: "Seven words at one hundred and forty." });
    // Too little footage to know the pace: 140 words a minute.
    expect(draft!.duration).toEqual({ num: 3, den: 1 });
    expect(clip!.start).toEqual({ num: 3, den: 1 });
    expect(compiled.duration).toEqual({ num: 5, den: 1 });
    expect(compiled.markers).toEqual([]);
  });

  test("a title that carries a paragraph's id plays in its place: the draft is only what was written", async () => {
    const compiled = await sequence(
      [`<Draft block="b1" text={"A title here."} />`, `<Component name="typewriter" block="b1" duration="4s" text={"A title here."} />`, `<Clip ref="take" range="0s..2s" />`],
      facts,
      [`<Clip ref="take" range="2s..3s" on="b1" />`]
    );

    const storyline = compiled.operations.filter((operation) => operation.track === "storyline");
    expect(storyline.map((operation) => operation.kind)).toEqual(["component", "clip"]);
    expect(storyline[0]).toMatchObject({ kind: "component", block: "b1", duration: { num: 4, den: 1 } });
    expect(compiled.markers).toMatchObject([{ kind: "draft", block: "b1", text: "A title here." }]);
    // What is planned over the paragraph plays over its title.
    expect(compiled.hooks.find((hook) => hook.id === "b1")?.range).toEqual({ start: { num: 0, den: 1 }, end: { num: 4, den: 1 } });
  });

  test("a paragraph with no words holds its place for as long as what is hung on it", async () => {
    const compiled = await sequence(
      [`<Clip ref="take" range="0s..2s" />`, `<Draft block="breather" text={""} />`, `<Draft block="alone" text={""} />`, `<Clip ref="take" range="2s..3s" />`],
      facts,
      [`<Clip ref="take" range="3s..5s" on="breather" />`, `<Clip ref="take" range="0s..3s" on="breather" offset="2s" />`]
    );

    const storyline = compiled.operations.filter((operation) => operation.track === "storyline");
    expect(storyline.map((operation) => [operation.kind, operation.block ?? null])).toEqual([
      ["clip", null],
      ["draft", "breather"],
      ["clip", null]
    ]);
    // Two seconds, then three more from two seconds in: five.
    expect(storyline[1]).toMatchObject({ start: { num: 2, den: 1 }, duration: { num: 5, den: 1 }, text: "" });
    expect(storyline[2]!.start).toEqual({ num: 7, den: 1 });
    // What is hung on it plays over it; a paragraph with nothing to say or show is only written.
    expect(compiled.operations.filter((operation) => operation.track === "connected").map((operation) => operation.start)).toEqual([
      { num: 2, den: 1 },
      { num: 4, den: 1 }
    ]);
    expect(compiled.markers).toMatchObject([{ kind: "draft", block: "alone" }]);
  });

  test("a draft keeps the duration written on it", async () => {
    const compiled = await sequence([`<Draft block="b1" duration="12s" text={"Short."} />`]);

    expect(compiled.operations[0]!.duration).toEqual({ num: 12, den: 1 });
  });

  test("a draft is timed at the pace of the footage once there is enough of it", async () => {
    // Sixty words, one starting every half second: two words a second.
    const paced: HostFacts = {
      ...facts,
      transcripts: {
        [transcript]: {
          words: Array.from({ length: 60 }, (_, index) => ({
            text: index < 6 ? ["hello", "there", "this", "is", "the", "take"][index]! : "more",
            start: { num: index, den: 2 },
            end: { num: index * 2 + 1, den: 4 }
          }))
        }
      }
    };
    const graph = await loadProject(
      entry,
      memoryHost(
        {
          [entry]: `<Asset id="take" file="./take.mov" />\n<Sequence id="main"><Storyline><Draft text={"one two three four"} /></Storyline></Sequence>`
        },
        root
      )
    );

    // 59 steps of half a second and a last word of a quarter: 60 words in 29.75s.
    expect(compile(graph, paced).sequences[0]!.operations[0]!.duration).toEqual({ num: 1983, den: 1000 });
  });

  test("a draft whose paragraph is recorded takes no time and stays as a marker", async () => {
    const compiled = await sequence([
      `<Draft block="b1" text={"What I meant to say."} />`,
      `<Clip ref="take" range="0s..2s" block="b1" />`,
      `<Clip ref="take" range="3s..4s" block="b1" />`
    ]);

    expect(compiled.operations.map((operation) => [operation.kind, operation.block, operation.start])).toEqual([
      ["clip", "b1", { num: 0, den: 1 }],
      ["clip", "b1", { num: 2, den: 1 }]
    ]);
    expect(compiled.markers).toEqual([
      expect.objectContaining({ kind: "draft", block: "b1", text: "What I meant to say.", at: { num: 0, den: 1 } })
    ]);
  });

  test("a paragraph is a hook under its id, while it is a draft and once it is recorded", async () => {
    const visual = [`<Clip ref="take" range="10s..12s" on="b1" offset="1s" />`];
    const drafted = await sequence([`<Clip ref="take" range="0s..2s" />`, `<Draft block="b1" duration="4s" text={"Still to record."} />`], facts, visual);

    expect(drafted.hooks).toMatchObject([{ id: "b1", block: true, range: { start: { num: 2, den: 1 }, end: { num: 6, den: 1 } } }]);
    const overDraft = drafted.operations.find((operation) => operation.track === "connected")!;
    expect(overDraft.start).toEqual({ num: 3, den: 1 });
    expect(overDraft.anchorId).toBe(drafted.operations.find((operation) => operation.kind === "draft")!.id);

    // Recorded as two clips: the hook now spans both, and what hung on the draft hangs on them.
    const recorded = await sequence(
      [
        `<Clip ref="take" range="0s..2s" />`,
        `<Draft block="b1" text={"Still to record."} />`,
        `<Clip ref="take" id="said" range="2s..3s" block="b1" />`,
        `<Clip ref="take" range="4s..6s" block="b1" />`
      ],
      facts,
      visual
    );
    expect(recorded.hooks.find((hook) => hook.id === "b1")).toMatchObject({ block: true, range: { start: { num: 2, den: 1 }, end: { num: 5, den: 1 } } });
    const overTake = recorded.operations.find((operation) => operation.track === "connected")!;
    expect(overTake.start).toEqual({ num: 3, den: 1 });
    expect(overTake.anchorId).toBe("main:said");
    expect(overTake.anchorHook).toBe("b1");
  });

  test("a muted clip does not record the paragraph it is labelled with", async () => {
    const compiled = await sequence([`<Draft block="b1" text={"Still to record."} />`, `<Clip ref="take" range="0s..2s" block="b1" audio="off" />`]);

    expect(compiled.operations.map((operation) => operation.kind)).toEqual(["draft", "clip"]);
    expect(compiled.markers).toEqual([]);
  });

  test("a draft with nothing written takes no time", async () => {
    const compiled = await sequence([`<Clip ref="take" range="0s..2s" />`, `<Draft block="b2" text={""} />`]);

    expect(compiled.operations.map((operation) => operation.kind)).toEqual(["clip"]);
    expect(compiled.markers).toEqual([expect.objectContaining({ kind: "draft", block: "b2", at: { num: 2, den: 1 } })]);
  });

  test("a heading is a marker where it sits, not an item", async () => {
    const compiled = await sequence([
      `<Clip ref="take" range="0s..2s" />`,
      `<Heading block="h1" level={2} text={"The \\"real\\" reason"} />`,
      `<Clip ref="take" range="3s..4s" />`
    ]);

    expect(compiled.operations.map((operation) => operation.kind)).toEqual(["clip", "clip"]);
    expect(compiled.markers).toEqual([
      expect.objectContaining({ kind: "heading", block: "h1", level: 2, text: 'The "real" reason', at: { num: 2, den: 1 } })
    ]);
    expect(compiled.duration).toEqual({ num: 3, den: 1 });
  });

  test("story items without their words are rejected", async () => {
    const graph = await loadProject(
      entry,
      memoryHost({ [entry]: `<Sequence id="main"><Storyline><Draft block="b1" /><Heading level={4} text={"x"} /></Storyline></Sequence>` }, root)
    );

    expect(check(graph, {}).map((diagnostic) => diagnostic.code)).toEqual(expect.arrayContaining(["VML_STORY_TEXT", "VML_HEADING_LEVEL"]));
  });
});
