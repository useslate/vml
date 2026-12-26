import { describe, expect, test } from "vitest";
import { compile, hostFactsSchema, loadProject, toRenderGraph, type HostFacts, type PlanOperation } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

// Take: intro [0,1] · hello [2,3] world [3,4] · outro [5,6]
const WORDS = [
  { text: "intro", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
  { text: "hello", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } },
  { text: "world", start: { num: 3, den: 1 }, end: { num: 4, den: 1 } },
  { text: "outro", start: { num: 5, den: 1 }, end: { num: 6, den: 1 } }
];

async function compileCut(silences: Array<{ start: [number, number]; end: [number, number] }> | undefined, markup = `intro <Segment id="hook">hello world</Segment> outro`) {
  const entry = projectFile(root, "main.vml");
  const transcript = projectFile(root, "interview.vmlt");
  const graph = await loadProject(entry, memoryHost({
    [entry]: `import Interview from "./interview.vmlt"\n<Asset id="aroll" file="./media/aroll.mp4" transcript="./interview.vmlt" /><Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
    [transcript]: markup
  }, root));
  const facts: HostFacts = {
    ...(silences
      ? { assets: { aroll: { silences: silences.map((s) => ({ start: { num: s.start[0], den: s.start[1] }, end: { num: s.end[0], den: s.end[1] } })) } } }
      : {}),
    transcripts: { interview: { words: WORDS } }
  };
  return compile(graph, facts);
}

function clips(plan: { sequences: Array<{ operations: PlanOperation[] }> }): PlanOperation[] {
  return plan.sequences[0]!.operations.filter((operation) => operation.kind === "clip");
}

describe("cut-boundary refinement from silences", () => {
  test("snaps each boundary to the speech edge of the neighboring silence (onset/offset)", async () => {
    // start gap [1,2] holds silence [1.8,2.0]: cut start → silence end − 50ms roll = 1.95.
    // end gap [4,5] holds [4.0,4.2]: cut end → silence start + 50ms roll = 4.05.
    const plan = await compileCut([
      { start: [18, 10], end: [2, 1] },
      { start: [4, 1], end: [42, 10] }
    ]);
    const operation = clips(plan)[0]!;
    expect(operation.source?.range).toEqual({ start: { num: 39, den: 20 }, end: { num: 81, den: 20 } });
    expect(operation.duration).toEqual({ num: 21, den: 10 });
  });

  test("reaches the speech edge even when the silence is far from the reported boundary", async () => {
    // start gap silence [1,2]: onset edge is silence end (2.0) − roll → 1.95 (no tolerance cap).
    // end gap [4,5]: offset edge is silence start (4.0) + roll → 4.05.
    const plan = await compileCut([
      { start: [1, 1], end: [2, 1] },
      { start: [4, 1], end: [5, 1] }
    ]);
    expect(clips(plan)[0]!.source?.range).toEqual({ start: { num: 39, den: 20 }, end: { num: 81, den: 20 } });
  });

  test("tightens both boundaries when the reported word timings reach into the silences", async () => {
    // start gap [1,2] holds silence [1.5,2.5]: the true onset is its end, so the cut start moves
    // FORWARD to 2.5 − 0.05 roll = 2.45. end gap [4,5] holds [3.5,4.5]: the true offset is its
    // start, so the cut end pulls BACK to 3.5 + 0.05 roll = 3.55.
    const plan = await compileCut([
      { start: [3, 2], end: [5, 2] },
      { start: [7, 2], end: [9, 2] }
    ]);
    expect(clips(plan)[0]!.source?.range).toEqual({ start: { num: 49, den: 20 }, end: { num: 71, den: 20 } });
  });

  test("ignores a silence that swallows the whole segment", async () => {
    // [1.5,4.5] covers the segment [2,4] end to end: no usable onset or offset inside it.
    const plan = await compileCut([{ start: [3, 2], end: [9, 2] }]);
    expect(clips(plan)[0]!.source?.range).toEqual({ start: { num: 2, den: 1 }, end: { num: 4, den: 1 } });
  });

  test("keeps boundaries when no silence intersects the gaps, and without silences the plan is unchanged", async () => {
    const raw = { start: { num: 2, den: 1 }, end: { num: 4, den: 1 } };
    expect(clips(await compileCut([{ start: [10, 1], end: [11, 1] }]))[0]!.source?.range).toEqual(raw);
    expect(clips(await compileCut([]))[0]!.source?.range).toEqual(raw);
    expect(clips(await compileCut(undefined))[0]!.source?.range).toEqual(raw);
  });

  test("re-origins captions to the refined start so words play at their caption instant", async () => {
    const plan = await compileCut([{ start: [18, 10], end: [2, 1] }]);
    const operation = clips(plan)[0]!;
    // refined start 1.95: "hello" (source 2..3) captions at timeline 0.05, "world" at 1.05
    expect(operation.captions).toEqual([
      { text: "hello", start: { num: 1, den: 20 }, duration: { num: 1, den: 1 }, sourceMap: expect.any(Object) },
      { text: "world", start: { num: 21, den: 20 }, duration: { num: 1, den: 1 }, sourceMap: expect.any(Object) }
    ]);
  });

  test("computes jcut audio regions from the refined range", async () => {
    const plan = await compileCut(
      [{ start: [18, 10], end: [2, 1] }],
      `intro <Segment id="hook" class="jcut-0.5">hello world</Segment> outro`
    );
    const operation = clips(plan)[0]!;
    // refined video start 1.95; jcut-0.5 → audio leads by 0.5 → 1.45.
    expect(operation.media?.audio.start).toEqual({ num: 29, den: 20 });
    expect(operation.media?.video.start).toEqual({ num: 39, den: 20 });
  });

  test("renders J/L cuts as separate visual and audio layers", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({
      [entry]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="1s" />`,
        `    <Clip ref="a" range="2s..4s" class="jcut-0.5 lcut-0.25" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    }, root));
    const plan = compile(graph, { assets: { a: { duration: "6s" } } });
    const renderGraph = toRenderGraph(plan, { sequenceId: "main" });

    const videoLayer = renderGraph.layers.find((layer) => layer.kind === "video");
    const audioLayer = renderGraph.layers.find((layer) => layer.kind === "audio");

    expect(videoLayer?.timeline).toMatchObject({ startFrame: 30, durationInFrames: 60, trackId: "storyline" });
    expect(videoLayer?.media).toMatchObject({ stream: "visual", trimBefore: 60, trimAfter: 120 });
    expect(audioLayer?.timeline).toMatchObject({ startFrame: 15, durationInFrames: 83, trackId: "audio" });
    expect(audioLayer?.media).toMatchObject({ stream: "audio", trimBefore: 45, trimAfter: 128 });
  });

  test("shifts downstream operations by the refined duration", async () => {
    const markup = `intro <Segment id="one">hello</Segment> <Segment id="two">world</Segment> outro`;
    const noSnap = clips(await compileCut(undefined, markup));
    const snapped = clips(await compileCut([{ start: [4, 1], end: [42, 10] }], markup));
    // segment "two" range [3,4] gains an end snap to silence start 4.0 + 0.05 roll → +0.05 duration
    expect(noSnap[1]!.duration).toEqual({ num: 1, den: 1 });
    expect(snapped[1]!.duration).toEqual({ num: 21, den: 20 });
  });

  test("adjacent segments sharing a gap meet at the same snap point and never overlap", async () => {
    // words: hello [2,3], world [3,4] — the silence [2.9,3.1] straddles the boundary both
    // words report at 3.0, so "one" tightens its end to 2.9 + 0.05 and "two" tightens its
    // start to 3.1 − 0.05: each rolls at most half the silence, so they can meet but not cross.
    const markup = `intro <Segment id="one">hello</Segment><Segment id="two">world</Segment> outro`;
    const operations = clips(await compileCut([{ start: [29, 10], end: [31, 10] }], markup));
    const oneEnd = operations[0]!.source!.range!.end;
    const twoStart = operations[1]!.source!.range!.start;
    expect(oneEnd).toEqual({ num: 59, den: 20 });
    expect(twoStart).toEqual({ num: 61, den: 20 });
    expect(oneEnd.num / oneEnd.den).toBeLessThanOrEqual(twoStart.num / twoStart.den);
  });

  test("a segment at the take start snaps to the silence edge before its first word", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Asset id="aroll" file="./media/aroll.mp4" transcript="./interview.vmlt" /><Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook">hello</Segment> outro`
    }, root));
    const plan = compile(graph, {
      assets: { aroll: { silences: [{ start: { num: 3, den: 10 }, end: { num: 5, den: 10 } }] } },
      transcripts: {
        interview: {
          words: [
            { text: "hello", start: { num: 5, den: 10 }, end: { num: 1, den: 1 } },
            { text: "outro", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } }
          ]
        }
      }
    });
    // first word, so start gap is [0, 0.5]; silence [0.3,0.5] → onset edge 0.5 − 0.05 roll = 0.45
    expect(clips(plan)[0]!.source?.range.start).toEqual({ num: 9, den: 20 });
  });

  test("facts schema round-trips asset silences", () => {
    const facts = hostFactsSchema.parse({
      version: "vml/facts@1",
      assets: { aroll: { silences: [{ start: { num: 1, den: 2 }, end: { num: 3, den: 4 } }] } }
    });
    expect(facts.assets?.aroll?.silences).toEqual([{ start: { num: 1, den: 2 }, end: { num: 3, den: 4 } }]);
  });
});
