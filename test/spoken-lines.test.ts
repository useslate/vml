import { describe, expect, test } from "vitest";
import { compile, editorialDiagnostics, loadProject, rational, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "take.vmlt");

// One word a second. The creator says the hook, redoes it twice, then goes on.
const hook = ["I'm", "done", "with", "software", "engineering."];
const spoken = [...hook, ...hook, ...hook, "So", "let", "me", "explain."];

async function warningsFor(segmented: string, clip: string, words: string[] = spoken, code = "VML_RETAKE") {
  const facts: HostFacts = {
    assets: { talk: { duration: "40s" } },
    transcripts: { [transcript]: { words: words.map((text, index) => ({ text, start: rational(index), end: rational(index + 1) })) } }
  };
  const graph = await loadProject(
    entry,
    memoryHost(
      {
        [entry]: [
          `<Asset id="talk" file="./talk.mov" transcript="./take.vmlt" />`,
          `<Sequence id="main">`,
          `  <Storyline>`,
          `    ${clip}`,
          `  </Storyline>`,
          `</Sequence>`
        ].join("\n"),
        [transcript]: segmented
      },
      root
    )
  );
  return editorialDiagnostics(compile(graph, facts), facts).filter((diagnostic) => diagnostic.code === code);
}

const retakeWarnings = (segmented: string, clip: string) => warningsFor(segmented, clip);

describe("retakes", () => {
  test("a clip playing a line the take says again later is told to play the last take", async () => {
    const warnings = await retakeWarnings(
      `<Segment id="hook">I'm done with software engineering.</Segment> I'm done with software engineering. I'm done with software engineering. So let me explain.`,
      `<Clip ref="talk" segment="hook" />`
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toBe(`"talk" plays "I'm done with software engineering.", which the take says again later; its last take starts at 10.00s. The creator redid that line: play its last take.`);
  });

  test("the last take of a line plays without a warning", async () => {
    const warnings = await retakeWarnings(
      `I'm done with software engineering. I'm done with software engineering. <Segment id="hook">I'm done with software engineering.</Segment> So let me explain.`,
      `<Clip ref="talk" segment="hook" />`
    );

    expect(warnings).toEqual([]);
  });

  test("a range of seconds is checked the same way", async () => {
    expect(await retakeWarnings(spoken.join(" "), `<Clip ref="talk" range="0s..5s" />`)).toHaveLength(1);
    expect(await retakeWarnings(spoken.join(" "), `<Clip ref="talk" range="10s..19s" />`)).toEqual([]);
  });

  describe("said again in other words", () => {
    // A take the creator recorded: the line, then the line reworded (its last complete take),
    // a false start of it, and the next line.
    const very = "It is just me sitting in my room with my real voice and my real opinions, fitting content creation around a very demanding full-time job as a software engineer.";
    const somewhat = "It is just me sitting in my room with my real voice and my real opinions, fitting content creation around a somewhat demanding full-time job as a software engineer.";
    const falseStart = "It is just me sitting in my room with--";
    const next = "Now, editing used to be the black hole of my entire week.";
    const said = [very, somewhat, falseStart, next].join(" ").split(" ");
    const reworded = (segmented: string) => warningsFor(segmented, `<Clip ref="talk" segment="line" />`, said);

    test("a clip playing a line the take rewords later is told where its last take starts and what it says", async () => {
      const warnings = await reworded(`<Segment id="line">${very}</Segment> ${somewhat} ${falseStart} ${next}`);

      expect(warnings.map((warning) => warning.message)).toEqual([
        `"talk" plays "${very}", which the take says again later in other words; its last take starts at ${very.split(" ").length}.00s: "${somewhat}". The creator redid that line: play its last take.`
      ]);
    });

    test("the last reworded take plays without a warning", async () => {
      expect(await reworded(`${very} <Segment id="line">${somewhat}</Segment> ${falseStart} ${next}`)).toEqual([]);
    });

    test("a later line that only opens the same way is another line", async () => {
      const opening = "It is just me sitting in my room with my real voice and my real opinions.";
      const another = "It is just me and a camera.";
      const words = [opening, another].join(" ").split(" ");

      expect(await warningsFor(`<Segment id="line">${opening}</Segment> ${another}`, `<Clip ref="talk" segment="line" />`, words)).toEqual([]);
    });
  });
});

describe("lines cut mid-sentence", () => {
  // One word a second: a false start, then two sentences, the first with an "um" in it.
  const said = ["The", "point--", "The", "point", "is", "um", "taste.", "Code", "is", "cheap", "now."];
  const midSentence = (segmented: string, clip: string) => warningsFor(segmented, clip, said, "VML_CUT_MID_SENTENCE");

  test("a line that stops before its sentence ends is told where the sentence ends", async () => {
    const warnings = await midSentence(`The point-- <Segment id="a">The point is um taste. Code is</Segment> cheap now.`, `<Clip ref="talk" segment="a" />`);

    expect(warnings.map((warning) => warning.message)).toEqual([
      `"talk" ends mid-sentence, after "is"; that sentence ends at 11.00s on "now.". End on the last word of a sentence.`
    ]);
  });

  test("a line that starts inside a sentence is told where the sentence starts", async () => {
    const warnings = await midSentence(`The point-- The point is um <Segment id="a">taste. Code is cheap now.</Segment>`, `<Clip ref="talk" segment="a" />`);

    expect(warnings.map((warning) => warning.message)).toEqual([
      `"talk" starts mid-sentence, on "taste."; that sentence starts at 2.00s on "The". Start on the first word of a sentence.`
    ]);
  });

  test("a sentence split around a cut filler word, and a line after a false start, play without a warning", async () => {
    const warnings = await midSentence(
      `The point-- <Segment id="a">The point is</Segment> um <Segment id="b">taste. Code is cheap now.</Segment>`,
      `<Clip ref="talk" segment="a" />\n    <Clip ref="talk" segment="b" />`
    );

    expect(warnings).toEqual([]);
  });

  test("a line that plays to the take's last word ends there, with or without a full stop", async () => {
    const openEnded = said.map((word) => (word === "now." ? "now" : word));
    expect(await warningsFor(`The point-- The point is um taste. <Segment id="a">Code is cheap now</Segment>`, `<Clip ref="talk" segment="a" />`, openEnded, "VML_CUT_MID_SENTENCE")).toEqual([]);
  });

  test("a transcript written without punctuation is not judged", async () => {
    const unpunctuated = said.map((word) => word.replace(/[.!?-]+$/, ""));
    expect(await warningsFor(`<Segment id="a">The point The point is</Segment> um taste Code is cheap now`, `<Clip ref="talk" segment="a" />`, unpunctuated, "VML_CUT_MID_SENTENCE")).toEqual([]);
  });
});
