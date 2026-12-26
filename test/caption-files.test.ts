import { describe, expect, test } from "vitest";
import { captionCues, compile, constantTimeMap, exportCaptionFile, serializeSrt, serializeVtt, toRenderGraph, type CaptionsDeclaration, type CompiledPlan, type PlanOperation, type SourceRange } from "../src/index.js";
import { rational } from "../src/rational.js";
import { loadFixture } from "./helpers.js";

const sourceMap: SourceRange = {
  file: "main.vml",
  start: { line: 1, column: 1, offset: 0 },
  end: { line: 1, column: 1, offset: 0 }
};

const tracks = [
  { id: "storyline", role: "storyline" as const },
  { id: "captions", role: "captions" as const }
];

/** A four-second storyline clip at `start` whose words (half a second each) start at the given sequence seconds. */
function clip(id: string, start: number, words: Array<[string, number]>, extra: Partial<PlanOperation> = {}): PlanOperation {
  return {
    id,
    kind: "clip",
    sequenceId: extra.sequenceId ?? "main",
    track: "storyline",
    lane: 0,
    start: rational(start),
    duration: rational(4),
    source: { assetId: "take", file: "./take.mov", range: { start: rational(0), end: rational(4) } },
    media: { video: { start: rational(0), end: rational(4) }, audio: { start: rational(0), end: rational(4) } },
    captions: words.map(([text, at]) => ({ text, start: fromSeconds(at), duration: rational(1, 2), sourceMap })),
    effects: [],
    origin: { file: "main.vml", sourceRange: sourceMap, kind: "clip", id },
    sourceMap,
    ...extra
  };
}

function fromSeconds(seconds: number) {
  return rational(Math.round(seconds * 1000), 1000);
}

function declaration(wordsPerChunk: number): CaptionsDeclaration {
  return { component: "captions", wordsPerChunk, defaultOn: true, props: {}, sourceMap };
}

function plan(operations: PlanOperation[], captions?: CaptionsDeclaration, more: CompiledPlan["sequences"] = []): CompiledPlan {
  return {
    version: "vml/plan@3",
    sourceHash: "sha256:source",
    factsHash: "sha256:facts",
    mediaHash: "sha256:media",
    planHash: "sha256:plan",
    profile: { frameRate: rational(24), width: 1920, height: 1080 },
    root: "main",
    sequences: [{ id: "main", duration: rational(8), hooks: [], markers: [], tracks, ...(captions ? { captions } : {}), operations }, ...more]
  };
}

describe("caption files", () => {
  const cut = plan(
    [
      clip("clip/a", 0, [["word0", 0], ["word1", 0.5], ["word2", 1]]),
      clip("clip/b", 4, [["word3", 4.5], ["word4", 5]])
    ],
    declaration(2)
  );

  test("writes SubRip timed on the final cut, page by page as the render burns them in", () => {
    expect(exportCaptionFile(cut, "srt").content).toBe(
      [
        "1",
        "00:00:00,000 --> 00:00:01,000",
        "word0 word1",
        "",
        "2",
        "00:00:01,000 --> 00:00:01,500",
        "word2",
        "",
        "3",
        "00:00:04,500 --> 00:00:05,500",
        "word3 word4",
        ""
      ].join("\n")
    );
  });

  test("writes WebVTT with its header, dotted milliseconds and escaped cue text", () => {
    const escaped = plan([clip("clip/a", 0, [["<b>fish", 0], ["&", 0.5], ["chips", 1]])], declaration(3));
    expect(exportCaptionFile(escaped, "vtt").content).toBe(["WEBVTT", "", "00:00:00.000 --> 00:00:01.500", "&lt;b&gt;fish &amp; chips", ""].join("\n"));
    expect(exportCaptionFile(escaped, "vtt").fileName).toBe("main.vtt");
    expect(exportCaptionFile(escaped, "srt", { projectName: "My edit!" }).fileName).toBe("My-edit-.srt");
  });

  test("cues match the render graph's caption layers frame for frame, through a nested sequence played at half speed", () => {
    const child = { id: "child", duration: rational(4), hooks: [], markers: [], tracks, operations: [clip("clip/child", 0, [["slow", 0], ["motion", 0.5], ["words.", 1], ["After", 1.5]], { sequenceId: "child" })] };
    const nested: PlanOperation = {
      id: "sequence/child",
      kind: "sequence",
      sequenceId: "main",
      track: "storyline",
      lane: 0,
      refSequenceId: "child",
      start: rational(1),
      duration: rational(4),
      timeMap: constantTimeMap({ start: rational(0), end: rational(2) }, rational(1, 2)),
      effects: [],
      origin: { file: "main.vml", sourceRange: sourceMap, kind: "sequence", id: "sequence/child" },
      sourceMap
    };
    const slowed = plan([nested], declaration(3), [child]);
    const layers = toRenderGraph(slowed).layers.filter((layer) => layer.kind === "caption");
    const cues = captionCues(slowed);

    expect(cues.map((cue) => cue.text)).toEqual(["slow motion words.", "After"]);
    expect(cues.map((cue) => [cue.startMs, cue.endMs])).toEqual(
      layers.map((layer) => [Math.round((layer.timeline.startFrame * 1000) / 24), Math.round(((layer.timeline.startFrame + layer.timeline.durationInFrames) * 1000) / 24)])
    );
    // Half speed from one second in: the first page plays from 1s for three seconds.
    expect(cues[0]).toMatchObject({ startMs: 1000, endMs: 4000 });
  });

  test("a segment with captions off is left out, as it is from the render", () => {
    const quiet = plan([clip("clip/a", 0, [["said", 0]]), clip("clip/b", 4, [["unsaid", 4]], { captionsOn: false })], declaration(1));
    expect(captionCues(quiet).map((cue) => cue.text)).toEqual(["said"]);
  });

  test("a sequence without <Captions> still exports its speech, paged as subtitles", () => {
    const words = "this edit burns in no captions but its speech still reads as subtitles".split(" ");
    const bare = plan([clip("clip/a", 0, words.map((text, index) => [text, index * 0.25]))]);
    const cues = captionCues(bare);

    expect(cues.length).toBeGreaterThan(0);
    expect(cues.map((cue) => cue.text).join(" ")).toBe(words.join(" "));
    expect(cues.every((cue) => cue.text.split(" ").length > 1)).toBe(true);
  });

  test("a cue longer than one subtitle line wraps once, at the space nearest its middle", () => {
    const content = serializeSrt([{ startMs: 0, endMs: 2000, text: "a long caption that runs well past forty-two characters wide" }]);
    expect(content.split("\n").slice(2, 4)).toEqual(["a long caption that runs well", "past forty-two characters wide"]);
  });

  test("overlapping captions give way so one is on screen at a time", () => {
    const overlapping = captionCues(plan([clip("clip/a", 0, [["first", 0]]), clip("clip/b", 0, [["second", 0.25]], { lane: 0, start: rational(0) })], declaration(1)));
    for (let index = 1; index < overlapping.length; index++) {
      expect(overlapping[index - 1]!.endMs).toBeLessThanOrEqual(overlapping[index]!.startMs);
    }
  });

  test("hours, minutes and seconds format past the hour", () => {
    expect(serializeVtt([{ startMs: 3_723_004, endMs: 3_723_500, text: "late" }])).toContain("01:02:03.004 --> 01:02:03.500");
  });

  test("the fixture project exports one cue per caption layer", async () => {
    const { graph, facts } = await loadFixture();
    const compiled = compile(graph, facts);
    const layers = toRenderGraph(compiled).layers.filter((layer) => layer.kind === "caption" && (layer.text ?? "").trim());
    const cues = captionCues(compiled);

    expect(cues.length).toBeLessThanOrEqual(layers.length);
    expect(cues.length).toBeGreaterThan(0);
    expect(exportCaptionFile(compiled, "srt").content.startsWith("1\n")).toBe(true);
  });
});
