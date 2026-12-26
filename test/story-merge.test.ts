import { describe, expect, test } from "vitest";
import { adoptedParagraphs, adoptStory, mergeStory, storyEditsToward, type Story, type StoryBlock } from "../src/index.js";

const heading = (id: string, text: string, level = 1): StoryBlock => ({ id, kind: "heading", level, text });
const draft = (id: string, text: string): StoryBlock => ({ id, kind: "paragraph", text, ranges: [] });
const recorded = (id: string, text: string, ...spans: Array<[number, number]>): StoryBlock => ({
  id,
  kind: "paragraph",
  text,
  ranges: spans.map(([start, end]) => ({ asset: "take", clip: "clip-1", start, end }))
});
const story = (...blocks: StoryBlock[]): Story => ({ blocks });
const ids = (merged: Story) => merged.blocks.map((block) => block.id);

describe("mergeStory", () => {
  const base = story(heading("h", "Intro"), draft("a", "One."), recorded("b", "Two.", [0, 2000]), draft("c", "Three."));

  test("takes each side's change to a different block", () => {
    const local = story(heading("h", "Intro"), draft("a", "One, retyped here."), recorded("b", "Two.", [0, 2000]), draft("c", "Three."));
    const remote = story(heading("h", "Opening", 2), draft("a", "One."), recorded("b", "Two.", [0, 2000]), draft("c", "Three, retyped there."));

    expect(mergeStory(base, local, remote)).toEqual(
      story(heading("h", "Opening", 2), draft("a", "One, retyped here."), recorded("b", "Two.", [0, 2000]), draft("c", "Three, retyped there."))
    );
  });

  test("merges one block field by field, and lets the local side win a field both changed", () => {
    const local = story(heading("h", "Intro"), draft("a", "Mine."), recorded("b", "Two.", [0, 1500]), draft("c", "Three."));
    const remote = story(heading("h", "Intro"), draft("a", "Theirs."), recorded("b", "Two, as rewritten.", [0, 2000]), draft("c", "Three."));

    expect(mergeStory(base, local, remote)).toEqual(
      story(heading("h", "Intro"), draft("a", "Mine."), recorded("b", "Two, as rewritten.", [0, 1500]), draft("c", "Three."))
    );
  });

  test("keeps a removal, unless the other side changed what was removed", () => {
    const without = (id: string) => story(...base.blocks.filter((block) => block.id !== id));

    expect(ids(mergeStory(base, without("c"), base))).toEqual(["h", "a", "b"]);
    expect(ids(mergeStory(base, base, without("c")))).toEqual(["h", "a", "b"]);
    // Removed there, retyped here: it stays, after the block it follows here.
    const retyped = story(heading("h", "Intro"), draft("a", "One."), recorded("b", "Two.", [0, 2000]), draft("c", "Three, kept."));
    expect(mergeStory(base, retyped, without("c"))).toEqual(retyped);
    // Removed here, retyped there: it stays too, where the script has it.
    expect(mergeStory(base, without("c"), retyped)).toEqual(retyped);
  });

  test("keeps a paragraph recorded elsewhere while it was removed here", () => {
    const start = story(draft("a", "One."), draft("b", "Two."));
    const removedHere = story(draft("b", "Two."));
    const recordedThere = story(recorded("a", "One.", [0, 2000]), draft("b", "Two."));

    expect(mergeStory(start, removedHere, recordedThere)).toEqual(recordedThere);
  });

  test("merges what a block says on its own when one side changed its kind", () => {
    const start = story(draft("a", "Old."));
    const retypedHere = story(draft("a", "New."));
    const headingThere = story(heading("a", "Old.", 2));

    expect(mergeStory(start, retypedHere, headingThere)).toEqual(story(heading("a", "New.", 2)));
  });

  test("places each side's new blocks after the block they follow there", () => {
    const local = story(heading("h", "Intro"), draft("n1", "New here."), draft("a", "One."), recorded("b", "Two.", [0, 2000]), draft("c", "Three."));
    const remote = story(heading("h", "Intro"), draft("a", "One."), recorded("b", "Two.", [0, 2000]), draft("n2", "New there."), draft("c", "Three."), draft("n3", "Last."));

    expect(ids(mergeStory(base, local, remote))).toEqual(["h", "n1", "a", "b", "n2", "c", "n3"]);
  });

  test("follows the remote order unless the order moved here", () => {
    const moved = story(draft("c", "Three."), heading("h", "Intro"), draft("a", "One."), recorded("b", "Two.", [0, 2000]));
    const other = story(heading("h", "Intro"), recorded("b", "Two.", [0, 2000]), draft("a", "One."), draft("c", "Three."));

    expect(ids(mergeStory(base, base, moved))).toEqual(["c", "h", "a", "b"]);
    expect(ids(mergeStory(base, moved, base))).toEqual(["c", "h", "a", "b"]);
    expect(ids(mergeStory(base, moved, other))).toEqual(["c", "h", "a", "b"]);
  });

  test("a block written on both sides without a common past is the local one", () => {
    expect(mergeStory(story(), story(draft("a", "Mine.")), story(draft("a", "Theirs.")))).toEqual(story(draft("a", "Mine.")));
  });

  test("two stories that are the same merge to that story", () => {
    expect(mergeStory(story(), base, base)).toEqual(base);
    expect(mergeStory(base, base, base)).toEqual(base);
  });
});

describe("a checkout meeting its script for the first time", () => {
  const script = story(heading("h", "Intro"), recorded("a", "As scripted.", [0, 2000]), draft("b", "Not recorded."), recorded("c", "Also scripted.", [5000, 7400]));

  test("finds the script's paragraph for each paragraph cut out of the same footage", () => {
    const cut = story(recorded("x", "", [0, 1800]), recorded("y", "", [1900, 2000]), recorded("z", "", [5000, 7000]), recorded("other", "", [20000, 21000]), draft("note", "Typed."));

    expect(adoptedParagraphs(cut, script)).toEqual({ x: "a", y: "a", z: "c" });
    // A paragraph the script already names is left as it is.
    expect(adoptedParagraphs(story(recorded("a", "", [0, 1800])), script)).toEqual({});
  });

  test("tells the script's story with the footage cut here, and keeps what only the checkout has first", () => {
    const cut = story(recorded("a", "", [0, 1800]), draft("note", "Typed here."), recorded("c", "", [5000, 7000]));

    expect(adoptStory(cut, script)).toEqual(
      story(draft("note", "Typed here."), heading("h", "Intro"), recorded("a", "As scripted.", [0, 1800]), draft("b", "Not recorded."), recorded("c", "Also scripted.", [5000, 7000]))
    );
  });

  test("is the script for an empty checkout, and the checkout for an empty script", () => {
    expect(adoptStory(story(), script)).toEqual(script);
    expect(adoptStory(script, story())).toEqual(script);
  });
});

describe("storyEditsToward", () => {
  test("has nothing to change between a story and itself", () => {
    const told = story(heading("h", "Intro"), recorded("a", "One.", [0, 2000]));

    expect(storyEditsToward(told, told).edits).toEqual([]);
  });

  test("names what to retype, cut, write and take out, and the order to play in", () => {
    const current = story(heading("h", "Intro"), draft("a", "One."), recorded("b", "Two.", [0, 2000]), draft("gone", "Cut."));
    const target = story(draft("n", "New."), recorded("b", "Two.", [0, 1500], [3000, 4000]), heading("h", "Opening"), draft("a", "One, retyped."));

    expect(storyEditsToward(current, target)).toEqual({
      edits: [
        { kind: "remove", block: "gone" },
        { kind: "insert", paragraphs: [{ block: "n", as: "draft", text: "New.", ranges: [] }] },
        { kind: "setRanges", block: "b", ranges: [{ asset: "take", start: 0, end: 1500 }, { asset: "take", start: 3000, end: 4000 }] },
        { kind: "rewrite", paragraph: { block: "h", as: "heading", level: 1, text: "Opening" } },
        { kind: "setText", block: "a", text: "One, retyped." }
      ],
      order: [
        { block: "n", ranges: [] },
        { block: "b", ranges: [{ asset: "take", start: 0, end: 1500 }, { asset: "take", start: 3000, end: 4000 }] },
        { block: "h" },
        { block: "a", ranges: [] }
      ]
    });
  });
});
