import { describe, expect, test } from "vitest";
import { buildContext, check, compile, loadProject, projectStory, storyKey, type HostFacts, type Story } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "take.vmlt");

const facts: HostFacts = {
  assets: { take: { duration: "60s" }, broll: { duration: "10s" } },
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

async function story(storyline: string[], rest: string[] = []): Promise<Story> {
  const graph = await loadProject(
    entry,
    memoryHost(
      {
        [entry]: [
          `<Asset id="take" file="./take.mov" transcript="./take.vmlt" slate="clip-1" />`,
          `<Asset id="broll" file="./broll.mov" />`,
          `<Sequence id="main">`,
          `  <Storyline>`,
          ...storyline.map((line) => `    ${line}`),
          `  </Storyline>`,
          ...rest.map((line) => `  ${line}`),
          `</Sequence>`
        ].join("\n"),
        [transcript]: "hello there this is the take"
      },
      root
    )
  );
  expect(check(graph, facts).filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
  return projectStory(compile(graph, facts).sequences[0]!, buildContext(graph, facts).assets);
}

const told = [
  `<Heading block="h" level={2} text={"Intro"} />`,
  `<Draft block="a" text={"As written."} />`,
  `<Clip ref="take" range="0s..2s" block="a" />`,
  `<Clip ref="take" range="3s..4.5s" block="a" />`,
  `<Draft block="b" text={"Still to record."} />`
];

describe("the story a sequence tells", () => {
  test("is its headings and paragraphs in playing order, each with what was written and what records it", async () => {
    expect(await story(told)).toEqual({
      blocks: [
        { id: "h", kind: "heading", level: 2, text: "Intro" },
        {
          id: "a",
          kind: "paragraph",
          text: "As written.",
          ranges: [
            { asset: "take", clip: "clip-1", start: 0, end: 2000 },
            { asset: "take", clip: "clip-1", start: 3000, end: 4500 }
          ]
        },
        { id: "b", kind: "paragraph", text: "Still to record.", ranges: [] }
      ]
    });
  });

  test("a paragraph recorded with nothing written for it has no text", async () => {
    expect(await story([`<Clip ref="take" range="0s..2s" block="a" />`])).toEqual({
      blocks: [{ id: "a", kind: "paragraph", text: "", ranges: [{ asset: "take", clip: "clip-1", start: 0, end: 2000 }] }]
    });
  });

  test("a draft with nothing written yet is still a paragraph", async () => {
    expect(await story([`<Draft block="a" text={""} />`])).toEqual({ blocks: [{ id: "a", kind: "paragraph", text: "", ranges: [] }] });
  });

  test("is the same story however it is presented", async () => {
    const key = storyKey(await story(told));
    const presented: Record<string, [string[], string[]?]> = {
      graded: [told.map((line) => line.replace(`range="0s..2s"`, `range="0s..2s" grade="warm" scale="1.2" gain={0.5}`))],
      bladed: [told.flatMap((line) => (line.includes("0s..2s") ? [`<Clip ref="take" range="0s..1s" block="a" />`, `<Clip ref="take" range="1s..2s" block="a" />`] : [line]))],
      "j and l cuts": [told.map((line) => line.replace(`range="3s..4.5s"`, `range="3s..4.5s" jcut="0.2s" lcut="0.3s"`))],
      "sped up": [told.map((line) => line.replace(`range="0s..2s"`, `range="0s..2s" speed="1.5"`))],
      "with b-roll, a gap and a title": [
        [told[0]!, `<Clip ref="broll" />`, told[1]!, told[2]!.replace("<Clip ", `<Clip id="open" `), told[3]!, `<Gap duration="1s" />`, told[4]!],
        [`<Title on="open" duration="1s">Hello</Title>`, `<Clip ref="broll" on="open" duration="1s" />`]
      ],
      "with a muted cutaway of the take": [[...told.slice(0, 4), `<Clip ref="take" range="10s..12s" audio="off" />`, told[4]!]]
    };

    for (const [name, [storyline, rest]] of Object.entries(presented)) {
      expect(storyKey(await story(storyline, rest)), name).toBe(key);
    }
  });

  test("is another story when its words, order or kept footage change", async () => {
    const key = storyKey(await story(told));
    const changed: Record<string, string[]> = {
      retyped: told.map((line) => line.replace("Still to record.", "Still to record, later.")),
      reordered: [told[0]!, told[4]!, ...told.slice(1, 4)],
      trimmed: told.map((line) => line.replace("3s..4.5s", "3s..4s")),
      "a heading's level": told.map((line) => line.replace("level={2}", "level={1}")),
      "a paragraph removed": told.slice(0, 4)
    };

    for (const [name, storyline] of Object.entries(changed)) {
      expect(storyKey(await story(storyline)), name).not.toBe(key);
    }
  });
});
