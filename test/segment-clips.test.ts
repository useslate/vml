import { describe, expect, test } from "vitest";
import { check, compile, loadProject, type HostFacts, type PlanOperation } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "interview.vmlt");

const words = [
  { text: "intro", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
  { text: "hello", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } },
  { text: "world", start: { num: 3, den: 1 }, end: { num: 4, den: 1 } },
  { text: "outro", start: { num: 5, den: 1 }, end: { num: 6, den: 1 } }
];

const facts: HostFacts = {
  assets: {
    aroll: {
      duration: "8s",
      silences: [
        { start: { num: 18, den: 10 }, end: { num: 2, den: 1 } },
        { start: { num: 4, den: 1 }, end: { num: 42, den: 10 } }
      ]
    },
    broll: { duration: "5s" }
  },
  transcripts: {
    [transcript]: { words }
  }
};

async function load(files: Record<string, string>) {
  return loadProject(entry, memoryHost(files, root));
}

function mainFile(storyline: string, connected = ""): string {
  return [
    `import Interview from "./interview.vmlt"`,
    `<Asset id="aroll" file="./aroll.mov" transcript="./interview.vmlt" />`,
    `<Asset id="broll" file="./broll.mov" />`,
    `<Sequence id="main">`,
    `  <Storyline>`,
    storyline,
    `  </Storyline>`,
    connected,
    `</Sequence>`
  ].join("\n");
}

function segments(markup = ""): string {
  return [
    `<Segment id="intro">intro</Segment>`,
    `<Segment id="hook" uid="seg_hook">hello world</Segment>`,
    `<Segment id="outro">outro</Segment>`,
    markup
  ]
    .filter(Boolean)
    .join("\n");
}

function clipOperations(plan: ReturnType<typeof compile>, sequenceId = "main"): PlanOperation[] {
  return plan.sequences.find((sequence) => sequence.id === sequenceId)?.operations.filter((operation) => operation.kind === "clip") ?? [];
}

describe("segment clips", () => {
  test("asset transcript binding loads the .vmlt and reports unloadable bindings on the Asset", async () => {
    const graph = await load({
      [entry]: [
        `<Asset id="aroll" file="./aroll.mov" transcript="./interview.vmlt" />`,
        `<Sequence id="main"><Storyline><Clip ref="aroll" segment="hook" /></Storyline></Sequence>`
      ].join("\n"),
      [transcript]: segments()
    });

    expect(graph.documents.has(transcript)).toBe(true);
    expect(check(graph, facts)).toEqual([]);

    const missing = await load({
      [entry]: [
        `<Asset id="aroll" file="./aroll.mov" transcript="./missing.vmlt" />`,
        `<Sequence id="main"><Storyline><Clip ref="aroll" segment="hook" /></Storyline></Sequence>`
      ].join("\n")
    });
    expect(check(missing, facts).map((diagnostic) => diagnostic.code)).toContain("VML_ASSET_TRANSCRIPT");
  });

  test("compiles segment clips with the same range, captions, and silence snapping as the equivalent Transcript line", async () => {
    const legacyGraph = await load({
      [entry]: [
        `import Interview from "./interview.vmlt"`,
        `<Asset id="aroll" file="./aroll.mov" transcript="./interview.vmlt" />`,
        `<Sequence id="main">`,
        `  <Storyline><Transcript ref={Interview} /></Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [transcript]: `intro <Segment id="hook" uid="seg_hook">hello world</Segment> outro`
    });
    const clipGraph = await load({
      [entry]: [
        `import Interview from "./interview.vmlt"`,
        `<Asset id="aroll" file="./aroll.mov" transcript="./interview.vmlt" />`,
        `<Sequence id="main">`,
        `  <Storyline><Clip ref="aroll" segment="hook" /></Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [transcript]: `intro <Segment id="hook" uid="seg_hook">hello world</Segment> outro`
    });

    const legacy = clipOperations(compile(legacyGraph, {
      assets: facts.assets,
      transcripts: {
        [transcript]: { words }
      }
    }))[0]!;
    const clipped = clipOperations(compile(clipGraph, {
      assets: facts.assets,
      transcripts: {
        [transcript]: { words }
      }
    }))[0]!;

    expect(clipped.id).toBe("main:hook");
    expect(clipped.uid).toBeUndefined();
    expect(clipped.semanticId).toBe("hook");
    expect(clipped.source?.range).toEqual(legacy.source?.range);
    expect(clipped.source?.range).toEqual({ start: { num: 39, den: 20 }, end: { num: 81, den: 20 } });
    expect(clipped.duration).toEqual(legacy.duration);
    expect(clipped.media).toEqual(legacy.media);
    expect(clipped.text).toBe(legacy.text);
    expect(clipped.captions).toEqual(legacy.captions);
    expect(clipped.transcript).toEqual({ path: transcript, segment: "hook" });
  });

  test("shorthand Transcript emits every asset-bound segment as ordinary segment clips", async () => {
    const shorthandGraph = await load({
      [entry]: [
        `import Interview from "./interview.vmlt"`,
        `<Asset id="aroll" file="./aroll.mov" transcript="./interview.vmlt" />`,
        `<Sequence id="main">`,
        `  <Storyline><Transcript ref={Interview} /></Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [transcript]: segments()
    });
    const flatGraph = await load({
      [entry]: [
        `import Interview from "./interview.vmlt"`,
        `<Asset id="aroll" file="./aroll.mov" transcript="./interview.vmlt" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="aroll" segment="intro" />`,
        `    <Clip ref="aroll" segment="hook" />`,
        `    <Clip ref="aroll" segment="outro" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [transcript]: segments()
    });

    const shorthand = clipOperations(compile(shorthandGraph, facts));
    const flat = clipOperations(compile(flatGraph, facts));

    expect(shorthand).toHaveLength(3);
    expect(shorthand.map((operation) => operation.id)).toEqual(["main:intro", "main:hook", "main:outro"]);
    expect(shorthand.map((operation) => operation.source?.assetId)).toEqual(["aroll", "aroll", "aroll"]);
    expect(shorthand.map((operation) => operation.source?.range)).toEqual(flat.map((operation) => operation.source?.range));
    expect(shorthand.map((operation) => operation.transcript)).toEqual(flat.map((operation) => operation.transcript));
  });

  test("range plus segment warns and keeps the explicit range", async () => {
    const graph = await load({
      [entry]: mainFile(`    <Clip ref="aroll" segment="hook" range="0s..1s" />`),
      [transcript]: segments()
    });

    expect(check(graph, facts)).toContainEqual(expect.objectContaining({ code: "VML_SEGMENT_RANGE_OVERRIDE", severity: "warning" }));
    const operation = clipOperations(compile(graph, facts))[0]!;
    expect(operation.source?.range).toEqual({ start: { num: 0, den: 1 }, end: { num: 1, den: 1 } });
    expect(operation.transcript).toEqual({ path: transcript, segment: "hook" });
  });

  test("lowers edit attrs from clips and transcript segments", async () => {
    const graph = await load({
      [entry]: [
        `import Interview from "./interview.vmlt"`,
        `<Asset id="aroll" file="./aroll.mov" transcript="./interview.vmlt" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="aroll" edit="clip prompt" range="0s..1s" />`,
        `    <Clip ref="aroll" segment="hook" />`,
        `    <Clip ref="aroll" segment="outro" edit="" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [transcript]: [`<Segment id="intro">intro</Segment>`, `<Segment id="hook" edit="segment prompt">hello world</Segment>`, `<Segment id="outro" edit="segment prompt">outro</Segment>`].join("\n")
    });

    const operations = clipOperations(compile(graph, facts));

    expect(operations[0]?.effects).toContainEqual({ kind: "edit", prompt: "clip prompt" });
    expect(operations[1]?.effects).toContainEqual({ kind: "edit", prompt: "segment prompt" });
    expect(operations[2]?.effects).toContainEqual({ kind: "edit", prompt: "" });
  });

  test("Clip edit attrs win over referenced segment attrs", async () => {
    const graph = await load({
      [entry]: mainFile(`    <Clip ref="aroll" segment="hook" edit="clip prompt" />`),
      [transcript]: [`<Segment id="intro">intro</Segment>`, `<Segment id="hook" edit="segment prompt">hello world</Segment>`, `<Segment id="outro">outro</Segment>`].join("\n")
    });

    const operation = clipOperations(compile(graph, facts))[0]!;

    expect(operation.effects).toContainEqual({ kind: "edit", prompt: "clip prompt" });
    expect(operation.effects).not.toContainEqual({ kind: "edit", prompt: "segment prompt" });
  });

  test("validates segment conflicts and references", async () => {
    const graph = await load({
      [entry]: [
        `import Interview from "./interview.vmlt"`,
        `<Asset id="aroll" file="./aroll.mov" transcript="./interview.vmlt">`,
        `  <Moment id="pick" range="0s..1s">pick</Moment>`,
        `</Asset>`,
        `<Asset id="broll" file="./broll.mov" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="aroll" segment="hook" moment="pick" />`,
        `    <Clip ref="aroll" segment="missing" />`,
        `    <Clip ref="broll" segment="hook" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [transcript]: segments()
    });

    const codes = check(graph, facts).map((diagnostic) => diagnostic.code);
    expect(codes).toContain("VML_CLIP_SEGMENT_OR_MOMENT");
    expect(codes).toContain("VML_UNKNOWN_SEGMENT");
    expect(codes).toContain("VML_SEGMENT_WITHOUT_TRANSCRIPT");
  });

  test("exposes implicit segment hooks, respects hook false, lets explicit ids win, and rejects repeated implicit occurrences", async () => {
    const graph = await load({
      [entry]: mainFile(
        [
          `    <Clip ref="aroll" segment="hook" />`,
          `    <Clip ref="aroll" segment="hook" id="hookAgain" />`,
          `    <Clip ref="aroll" segment="quiet" />`,
          `    <Clip ref="aroll" segment="quiet" id="quietHook" />`
        ].join("\n")
      ),
      [transcript]: [`<Segment id="hook">intro hello</Segment>`, `<Segment id="quiet" hook="false">world outro</Segment>`].join("\n")
    });
    const localFacts: HostFacts = {
      assets: facts.assets,
      transcripts: { [transcript]: { words } }
    };

    expect(check(graph, localFacts)).toEqual([]);
    expect(compile(graph, localFacts).sequences[0]?.hooks.map((hook) => [hook.id, hook.text])).toEqual([
      ["hook", "intro hello"],
      ["hookAgain", "intro hello"],
      ["quietHook", "world outro"]
    ]);

    const duplicate = await load({
      [entry]: mainFile([`    <Clip ref="aroll" segment="hook" />`, `    <Clip ref="aroll" segment="hook" />`].join("\n")),
      [transcript]: segments()
    });
    expect(check(duplicate, facts)).toContainEqual(expect.objectContaining({ code: "VML_DUPLICATE_HOOK" }));
  });

  test("connected clips can use segment ranges without deriving captions or hooks", async () => {
    const graph = await load({
      [entry]: mainFile(
        `    <Clip ref="aroll" segment="hook" id="anchor" />`,
        [`  <Clip ref="aroll" segment="outro" on="anchor" />`, `  <Title on="anchor">label</Title>`].join("\n")
      ),
      [transcript]: segments()
    });

    const sequence = compile(graph, facts).sequences[0]!;
    const connected = sequence.operations.find((operation) => operation.track === "connected" && operation.kind === "clip")!;
    // The clip is an anchor under its id and still says its segment under the segment's name.
    expect(sequence.hooks.map((hook) => hook.id)).toEqual(["hook", "anchor"]);
    expect(connected.source?.range).toEqual({ start: { num: 83, den: 20 }, end: { num: 6, den: 1 } });
    expect(connected.transcript).toEqual({ path: transcript, segment: "outro" });
    expect(connected.captions).toBeUndefined();
    expect(connected.text).toBeUndefined();
  });

  test("derives captions for segment-less transcripted clips from words inside the explicit source range", async () => {
    const graph = await load({
      [entry]: mainFile(`    <Clip ref="aroll" range="2.75s..4.25s" />`),
      [transcript]: segments()
    });

    const operation = clipOperations(compile(graph, facts))[0]!;
    expect(operation.transcript).toEqual({ path: transcript });
    expect(operation.text).toBe("world");
    expect(operation.captions).toEqual([
      {
        text: "world",
        start: { num: 1, den: 4 },
        duration: { num: 1, den: 1 },
        sourceMap: expect.any(Object)
      }
    ]);
  });
});

describe("range clips over a transcript without segments", () => {
  const prose = "intro hello world outro";

  async function operations(storyline: string): Promise<PlanOperation[]> {
    const graph = await load({ [entry]: mainFile(storyline), [transcript]: prose });
    expect(check(graph, facts).filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
    return clipOperations(compile(graph, facts));
  }

  test("a range clip carries the words recorded inside its range", async () => {
    const [operation] = await operations(`    <Clip ref="aroll" id="take" range="1.9s..4.1s" />`);

    expect(operation!.transcript).toEqual({ path: transcript });
    expect(operation!.text).toBe("hello world");
    expect(operation!.captions?.map((caption) => [caption.text, caption.start, caption.duration])).toEqual([
      ["hello", { num: 1, den: 10 }, { num: 1, den: 1 }],
      ["world", { num: 11, den: 10 }, { num: 1, den: 1 }]
    ]);
    expect(operation!.captions?.[0]?.sourceMap).toEqual(operation!.sourceMap);
  });

  test("two ranges that meet never both claim a word, and a caption never outlives its clip", async () => {
    // "hello" runs 2s..3s: its midpoint (2.5s) sits exactly on the boundary, so only the
    // range that starts there plays it, and "world" (3s..4s) is cut short at 3.8s.
    const [left, right] = await operations(
      [`    <Clip ref="aroll" range="0s..2.5s" />`, `    <Clip ref="aroll" range="2.5s..3.8s" />`].join("\n")
    );

    expect(left!.text).toBe("intro");
    expect(right!.text).toBe("hello world");
    expect(right!.captions?.map((caption) => [caption.start, caption.duration])).toEqual([
      [{ num: 5, den: 2 }, { num: 1, den: 2 }],
      [{ num: 3, den: 1 }, { num: 4, den: 5 }]
    ]);
  });

  test("a sped-up range clip plays its words faster, and keeps them all", async () => {
    const [operation] = await operations(`    <Clip ref="aroll" id="take" range="2s..4s" speed="2" />`);

    expect(operation!.text).toBe("hello world");
    expect(operation!.captions?.map((caption) => [caption.text, caption.start, caption.duration])).toEqual([
      ["hello", { num: 0, den: 1 }, { num: 1, den: 2 }],
      ["world", { num: 1, den: 2 }, { num: 1, den: 2 }]
    ]);
  });

  test("words= on a range clip rewords what it plays, timed to the recorded words", async () => {
    const [operation] = await operations(`    <Clip ref="aroll" range="1.9s..4.1s" words="Hello, World!" />`);

    expect(operation!.text).toBe("Hello, World!");
    expect(operation!.captions?.map((caption) => [caption.text, caption.start])).toEqual([
      ["Hello,", { num: 1, den: 10 }],
      ["World!", { num: 11, den: 10 }]
    ]);
  });

  test("words= on a segment clip is rejected", async () => {
    const graph = await load({
      [entry]: mainFile(`    <Clip ref="aroll" segment="hook" words="hi" />`),
      [transcript]: segments()
    });

    expect(check(graph, facts)).toContainEqual(expect.objectContaining({ code: "VML_CLIP_WORDS_OR_SEGMENT" }));
  });

  test("a range clip over a transcript with segments keeps each segment's correction", async () => {
    const graph = await load({
      [entry]: mainFile(`    <Clip ref="aroll" range="0s..4.1s" />`),
      [transcript]: [`intro`, `<Segment id="hook" words="Hello there">hello world</Segment>`, `outro`].join("\n")
    });

    expect(clipOperations(compile(graph, facts))[0]!.text).toBe("intro Hello there");
  });
});

describe("a segment after a retake", () => {
  // "hello world" is said twice; the first attempt is left unkept before the segment that keeps the second.
  const retakeWords = ["hello", "world", "hello", "world"].map((text, index) => ({
    text,
    start: { num: index * 2, den: 1 },
    end: { num: index * 2 + 1, den: 1 }
  }));
  const retakeFacts: HostFacts = { assets: { aroll: { duration: "8s" }, broll: { duration: "5s" } }, transcripts: { [transcript]: { words: retakeWords } } };

  test("plays the words at its place in the transcript, not the first ones that read the same", async () => {
    const graph = await load({
      [entry]: mainFile(`    <Clip ref="aroll" segment="keep" />`),
      [transcript]: `hello world\n<Segment id="keep">hello world</Segment>`
    });
    const clip = compile(graph, retakeFacts).sequences[0]?.operations.find((operation: PlanOperation) => operation.kind === "clip");
    expect(clip?.source?.range).toEqual({ start: { num: 4, den: 1 }, end: { num: 7, den: 1 } });
  });
});
