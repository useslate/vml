import { evaluateAnimations } from "../src/browser.js";
import { describe, expect, test } from "vitest";
import {
  applySourcePatches,
  compile,
  hostFactsSchema,
  loadProject,
  lowerTimelinePatch,
  toNumber,
  toRenderGraph, sourceAt, rational, layerAnimationContext, projectedLayerLocalTime,
  UnsupportedPatchError,
  type CompiledPlan,
  type CompiledSequence,
  type HostFacts,
  type ProjectGraph,
  type SourcePatch
} from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "transcript.vmlt");
const nestedSequence = projectFile(root, "inserts.vml");

type Fixture = {
  graph: ProjectGraph;
  plan: CompiledPlan;
  facts: HostFacts;
};

async function loadTimelineFixture(source: string, factsInput: unknown = defaultFacts(), extraFiles: Record<string, string> = {}): Promise<Fixture> {
  const facts = hostFactsSchema.parse(factsInput);
  const graph = await loadProject(entry, memoryHost({ [entry]: source, ...extraFiles }, root));
  return { graph, plan: compile(graph, facts), facts };
}

function defaultFacts(): HostFacts {
  return { version: "vml/facts@1", assets: { a: { duration: "5s" } } };
}

function lines(items: string[]): string {
  return items.join("\n");
}

function mainSequence(plan: CompiledPlan): CompiledSequence {
  const sequence = plan.sequences.find((candidate) => candidate.id === "main");
  if (!sequence) throw new Error("missing main sequence");
  return sequence;
}

function operationBySourceStart(sequence: CompiledSequence, start: number) {
  const operation = sequence.operations.find((candidate) => candidate.source?.range?.start.num === start);
  if (!operation) throw new Error(`missing operation with source start ${start}`);
  return operation;
}

function lowerAndApply(fixture: Fixture, patch: Parameters<typeof lowerTimelinePatch>[2]): { patches: SourcePatch[]; text: string } {
  const patches = lowerTimelinePatch(fixture.graph, fixture.plan, patch);
  const result = applySourcePatches(fixture.graph, patches);
  expect(result.diagnostics).toEqual([]);
  return { patches, text: result.files[entry] ?? fixture.graph.documents.get(entry)?.text ?? "" };
}

async function lowerApplyAndReload(
  fixture: Fixture,
  patch: Parameters<typeof lowerTimelinePatch>[2]
): Promise<{ patches: SourcePatch[]; files: Record<string, string>; plan: CompiledPlan }> {
  const patches = lowerTimelinePatch(fixture.graph, fixture.plan, patch);
  const result = applySourcePatches(fixture.graph, patches);
  expect(result.diagnostics).toEqual([]);

  const files = Object.fromEntries([...fixture.graph.documents.entries()].map(([path, document]) => [path, result.files[path] ?? document.text]));
  const graph = await loadProject(entry, memoryHost(files, root));
  expect(graph.diagnostics).toEqual([]);
  const plan = compile(graph, fixture.facts);
  return { patches, files, plan };
}

function storylineClipSource(ranges: string[]): string {
  return lines([
    '<Asset id="a" file="./a.mov" />',
    '<Sequence id="main">',
    '  <Storyline>',
    ...ranges.map((range) => `    <Clip ref="a" range="${range}" />`),
    '  </Storyline>',
    '</Sequence>',
    ''
  ]);
}

function promotedClipTranscriptSource(includeTitle = true): string {
  return lines([
    'import T from "./transcript.vmlt"',
    '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt">',
    '  <Moment id="opening" range="0s..1s">opening shot</Moment>',
    '</Asset>',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Transcript ref={T} />',
    ...(includeTitle ? ['    <Title duration="2s">Outro</Title>'] : []),
    '  </Storyline>',
    '  <Clip ref="a" moment="opening" on="opening" offset="0.25s" class="p-0.2" uid="promo" />',
    '</Sequence>',
    ''
  ]);
}

function promotedClipAuthoredStorylineSource(): string {
  return lines([
    '<Asset id="a" file="./a.mov" />',
    '<Asset id="b" file="./b.mov" />',
    '<Asset id="promo" file="./promo.mov" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Clip ref="a" id="first" range="0s..1s" />',
    '    <Clip ref="b" range="0s..1s" />',
    '  </Storyline>',
    '  <Clip ref="promo" range="0s..1s" on="first" offset="0.25s" class="p-0.2" uid="promo" />',
    '</Sequence>',
    ''
  ]);
}

function promotedNestedSequenceTranscriptSource(): string {
  return lines([
    'import T from "./transcript.vmlt"',
    'import Inserts from "./inserts.vml"',
    '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Transcript ref={T} />',
    '  </Storyline>',
    '  <Inserts on="opening" offset="0.25s" uid="nested" />',
    '</Sequence>',
    ''
  ]);
}

function promotedNestedSequenceAuthoredStorylineSource(): string {
  return lines([
    'import Inserts from "./inserts.vml"',
    '<Asset id="a" file="./a.mov" />',
    '<Asset id="b" file="./b.mov" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Clip ref="a" id="first" range="0s..1s" />',
    '    <Clip ref="b" range="0s..1s" />',
    '  </Storyline>',
    '  <Inserts on="first" offset="0.25s" uid="nested" />',
    '</Sequence>',
    ''
  ]);
}

function demoteNestedSequenceSource(): string {
  return lines([
    'import Inserts from "./inserts.vml"',
    '<Asset id="a" file="./a.mov" />',
    '<Asset id="b" file="./b.mov" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Clip ref="a" id="first" range="0s..2s" />',
    '    <Inserts uid="nested" />',
    '    <Clip ref="b" id="last" range="0s..2s" />',
    '  </Storyline>',
    '</Sequence>',
    ''
  ]);
}

function demotionSource(): string {
  return lines([
    '<Asset id="a" file="./a.mov" />',
    '<Asset id="b" file="./b.mov" />',
    '<Asset id="c" file="./c.mov" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Clip ref="a" id="first" range="0s..2s" />',
    '    <Clip ref="b" uid="middle" range="0s..1s" />',
    '    <Clip ref="c" id="last" range="0s..2s" />',
    '  </Storyline>',
    '</Sequence>',
    ''
  ]);
}

function demotionEdgeSource(): string {
  return lines([
    '<Asset id="a" file="./a.mov" />',
    '<Asset id="b" file="./b.mov" />',
    '<Asset id="c" file="./c.mov" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Gap duration="1s" />',
    '    <Clip ref="a" id="first" range="0s..1s" />',
    '    <Clip ref="b" uid="middle" range="0s..1s" />',
    '    <Clip ref="c" id="last" range="0s..1s" />',
    '  </Storyline>',
    '</Sequence>',
    ''
  ]);
}

function roundTripDemotionSource(): string {
  return lines([
    '<Asset id="a" file="./a.mov" />',
    '<Asset id="promo" file="./promo.mov" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Clip ref="a" id="first" range="0s..2s" />',
    '    <Clip ref="a" id="last" range="2s..4s" />',
    '  </Storyline>',
    '  <Clip ref="promo" uid="promo" range="0s..1s" on="first" offset="0.5s" class="p-0.2" />',
    '</Sequence>',
    ''
  ]);
}

function connectedClipSource(): string {
  return lines([
    'import T from "./transcript.vmlt"',
    '<Asset id="a" file="./a.mov" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Transcript ref={T} />',
    '  </Storyline>',
    '  <Clip ref="a" range="0s..2s" on="first" />',
    '</Sequence>',
    ''
  ]);
}

function momentConnectedClipSource(): string {
  return lines([
    'import T from "./transcript.vmlt"',
    '<Asset id="a" file="./a.mov">',
    '  <Moment id="opening" range="2s..4s">opening shot</Moment>',
    '</Asset>',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Transcript ref={T} />',
    '  </Storyline>',
    '  <Clip ref="a" moment="opening" on="first" />',
    '</Sequence>',
    ''
  ]);
}

const connectedFacts = {
  version: "vml/facts@1",
  assets: { a: { duration: "5s" } },
  transcripts: {
    transcript: {
      words: [
        { text: "one", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
        { text: "two", start: { num: 1, den: 1 }, end: { num: 2, den: 1 } }
      ]
    }
  }
};
const connectedTranscriptSource = '<Segment id="first">one</Segment><Segment id="second">two</Segment>';

const promotedTranscriptSource = lines([
  '<Segment id="opening" class="p-0.1">Opening words</Segment>',
  '<Segment id="timeline" class="p-0.1">Timeline words</Segment>',
  '<Segment id="preview" class="p-0.1">Preview words</Segment>'
]);

const promotedFacts = {
  version: "vml/facts@1",
  assets: {
    a: { duration: "5s" },
    b: { duration: "5s" },
    promo: { duration: "5s" }
  },
  transcripts: {
    transcript: {
      words: [
        { text: "Opening", start: { num: 0, den: 1 }, end: { num: 1, den: 2 } },
        { text: "words", start: { num: 1, den: 2 }, end: { num: 1, den: 1 } },
        { text: "Timeline", start: { num: 1, den: 1 }, end: { num: 3, den: 2 } },
        { text: "words", start: { num: 3, den: 2 }, end: { num: 2, den: 1 } },
        { text: "Preview", start: { num: 2, den: 1 }, end: { num: 5, den: 2 } },
        { text: "words", start: { num: 5, den: 2 }, end: { num: 3, den: 1 } }
      ]
    }
  }
};

const paddedFacts = {
  version: "vml/facts@1",
  assets: { a: { duration: "10s" } },
  transcripts: {
    transcript: {
      words: [
        { text: "one", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } },
        { text: "two", start: { num: 3, den: 1 }, end: { num: 4, den: 1 } }
      ]
    }
  }
};

const paddedTranscriptSource = '<Segment id="seg" class="p-0.5">one two</Segment>';
const unpaddedTranscriptSource = '<Segment id="seg">one two</Segment>';

function paddedClipSource(range: string): string {
  return lines([
    '<Asset id="a" file="./a.mov" />',
    '<Sequence id="main">',
    '  <Storyline>',
    `    <Clip ref="a" range="${range}" class="p-1" />`,
    '  </Storyline>',
    '</Sequence>',
    ''
  ]);
}

function paddedSegmentSource(): string {
  return lines([
    'import T from "./transcript.vmlt"',
    '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Transcript ref={T} />',
    '  </Storyline>',
    '</Sequence>',
    ''
  ]);
}

function paddedSegmentDemotionSource(): string {
  return lines([
    'import T from "./transcript.vmlt"',
    '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Clip ref="a" id="anchor" range="0s..1s" />',
    '    <Transcript ref={T} />',
    '  </Storyline>',
    '</Sequence>',
    ''
  ]);
}

function paddedAuthoredSegmentDemotionSource(): string {
  return lines([
    '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Clip ref="a" id="anchor" range="0s..1s" />',
    '    <Clip ref="a" segment="seg" class="p-0.5" uid="mine" />',
    '  </Storyline>',
    '</Sequence>',
    ''
  ]);
}

const nestedSequenceSource = lines([
  '<Sequence id="inserts">',
  '  <Storyline>',
  '    <Gap duration="1s" />',
  '  </Storyline>',
  '</Sequence>',
  ''
]);

describe("lowerTimelinePatch", () => {
  test.each(['storyline', 'connected'] as const)("edits a split transcript %s clip independently of its sibling", async (track) => {
    const source = lines([
      '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
      '<Sequence id="main"><Storyline>',
      '<Clip ref="a" segment="first" uid="ln_first" range="0s..0.5s" />',
      ...(track === 'storyline' ? ['<Clip ref="a" segment="first" id="first_2" range="0.5s..1s" />'] : []),
      '</Storyline>',
      ...(track === 'connected' ? ['<Clip ref="a" segment="first" id="first_2" range="0.5s..1s" on="first" />'] : []),
      '</Sequence>'
    ]);
    const extra = { [transcript]: '<Segment id="first">one</Segment>two' };
    const fixture = await loadTimelineFixture(source, connectedFacts, extra);
    const [left, right] = mainSequence(fixture.plan).operations;
    if (!left || !right) throw new Error('missing split clips');
    const frame = Math.round(right.start.num / right.start.den * 30) + 3;
    const trimmed = lowerAndApply(fixture, { kind: 'trimItem', sequenceId: 'main', operationId: right.id, edge: 'start', frame });
    expect(trimmed.text).toContain('<Clip ref="a" segment="first" uid="ln_first" range="0s..0.5s" />');
    expect(trimmed.text).toContain('id="first_2" range="0.6s..1s"');
    expect(right.uid).toBeUndefined();
    expect(right.origin?.uid).toBeUndefined();
    if (track === 'storyline') {
      const reloaded = await loadTimelineFixture(trimmed.text, connectedFacts, extra);
      const deleted = lowerAndApply(reloaded, { kind: 'deleteItem', sequenceId: 'main', operationId: left.id });
      const remaining = await loadTimelineFixture(deleted.text, connectedFacts, extra);
      const survivor = mainSequence(remaining.plan).operations[0]!;
      const retrimmed = lowerAndApply(remaining, { kind: 'trimItem', sequenceId: 'main', operationId: survivor.id, edge: 'start', frame: 3 });
      expect(retrimmed.text).toContain('id="first_2" range="0.7s..1s"');
    }
  });

  test("lowers clip trim start and end edits to range attributes", async () => {
    const fixture = await loadTimelineFixture(storylineClipSource(["0s..4s"]));
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing clip");

    const startTrim = lowerAndApply(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "start", frame: 30 });
    expect(startTrim.patches).toEqual([
      { kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "range", value: { kind: "string", value: "1s..4s" } }
    ]);
    expect(startTrim.text).toBe(storylineClipSource(["1s..4s"]));

    const endTrim = lowerAndApply(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "end", frame: 60 });
    expect(endTrim.patches).toEqual([
      { kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "range", value: { kind: "string", value: "0s..2s" } }
    ]);
    expect(endTrim.text).toBe(storylineClipSource(["0s..2s"]));
  });

  test("slips a clip to another part of its footage, as far as that goes, and moves nothing else", async () => {
    const fixture = await loadTimelineFixture(lines([
      '<Asset id="a" file="a.mp4" />',
      '<Sequence id="main" fps={30}>',
      '  <Storyline>',
      '    <Clip id="shot" ref="a" range="1s..2s" speed="2"><Animate property="opacity"><Keyframe at="0.25s" value={0} /><Keyframe at="end" value={1} /></Animate></Clip>',
      '    <Clip ref="a" range="0s..1s" />',
      '  </Storyline>',
      '  <Clip ref="a" on="shot" offset="0.2s" range="0s..0.2s" />',
      '</Sequence>'
    ]));
    const placed = (plan: CompiledPlan) => mainSequence(plan).operations.map(({ start, duration, animations }) => ({ start, duration, animations }));
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing clip");
    for (const [by, range] of [[1500, "2.5s..3.5s"], [-400, "0.6s..1.6s"], [99_000, "4s..5s"], [-99_000, "0s..1s"]] as const) {
      const slipped = await lowerApplyAndReload(fixture, { kind: "slipItem", sequenceId: "main", operationId: operation.id, by: rational(by, 1000) });
      expect(slipped.files[entry]).toBe(fixture.graph.documents.get(entry)?.text.replace("1s..2s", range));
      expect(placed(slipped.plan)).toEqual(placed(fixture.plan));
    }
  });

  test("takes what hangs on a moment with it when a slip leaves the moment out", async () => {
    const fixture = await loadTimelineFixture(lines([
      '<Asset id="a" file="a.mp4"><Moment id="snap" at="1.2s" /></Asset>',
      '<Sequence id="main" fps={30}>',
      '  <Storyline><Clip id="shot" ref="a" range="1s..2s" /></Storyline>',
      '  <Title on="shot.snap" duration="0.2s">Snap</Title>',
      '  <Title on="shot" offset="0.5s" duration="0.2s">Shot</Title>',
      '</Sequence>'
    ]));
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing clip");
    const titles = async (by: number) => mainSequence((await lowerApplyAndReload(fixture, { kind: "slipItem", sequenceId: "main", operationId: operation.id, by: rational(by, 10) })).plan)
      .operations.filter(({ kind }) => kind === "title").map(({ text, start }) => [text, toNumber(start)]);
    expect(await titles(-5)).toEqual([["Snap", 0.7], ["Shot", 0.5]]);
    expect(await titles(5)).toEqual([["Shot", 0.5]]);
    expect(await titles(-9)).toEqual([["Shot", 0.5]]);
  });

  test("gives the first clip back what was trimmed off its start, and the film after it makes room", async () => {
    const fixture = await loadTimelineFixture(storylineClipSource(["1s..4s", "0s..1s"]));
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing clip");

    const back = await lowerApplyAndReload(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "start", frame: -30 });
    expect(back.files[entry]).toBe(storylineClipSource(["0s..4s", "0s..1s"]));
    expect(mainSequence(back.plan).operations.map((item) => toNumber(item.start))).toEqual([0, 4]);
  });

  test("makes a photo that opens the film longer where its start is pulled out, and its keyframes stay at the end they had", async () => {
    const photo = (attributes: string, keys: string) => lines([
      '<Asset id="a" file="./a.jpg" />',
      '<Sequence id="main"><Storyline>',
      `  <Image ref="a" ${attributes}><Animate property="opacity">${keys}</Animate></Image>`,
      '  <Title duration="1s">Next</Title>',
      '</Storyline></Sequence>'
    ]);
    const fixture = await loadTimelineFixture(photo('duration="2s"', '<Keyframe at="0s" value={0} /><Keyframe at="2s" value={1} />'));
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing photo");

    const back = mainSequence((await lowerApplyAndReload(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "start", frame: -30 })).plan).operations;
    expect(back.map((item) => [toNumber(item.start), toNumber(item.duration)])).toEqual([[0, 3], [3, 1]]);
    expect(back[0]?.animations?.[0]?.keys.map((key) => [typeof key.at === "string" ? key.at : toNumber(key.at), key.value])).toEqual([[0, 0], [1, 0], [3, 1]]);
  });

  test("trims an anchored audio track's end and start through its range and offset", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Asset id="bed" file="./bed.mp3" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip id="first" ref="a" range="0s..4s" />',
      '  </Storyline>',
      '  <Audio ref="bed" role="bed" on="first" range="0s..3s" />',
      '</Sequence>'
    ]);
    const fixture = await loadTimelineFixture(source, { version: "vml/facts@1", assets: { a: { duration: "5s" }, bed: { duration: "30s" } } });
    const bed = mainSequence(fixture.plan).operations.find((candidate) => candidate.kind === "audio");
    if (!bed) throw new Error("missing audio");

    const end = await lowerApplyAndReload(fixture, { kind: "trimItem", sequenceId: "main", operationId: bed.id, edge: "end", frame: 60 });
    expect(end.files[entry]).toContain('<Audio ref="bed" role="bed" on="first" range="0s..2s" />');
    expect(toNumber(mainSequence(end.plan).operations.find((candidate) => candidate.kind === "audio")!.duration)).toBe(2);

    const start = await lowerApplyAndReload(fixture, { kind: "trimItem", sequenceId: "main", operationId: bed.id, edge: "start", frame: 30 });
    const trimmed = mainSequence(start.plan).operations.find((candidate) => candidate.kind === "audio")!;
    expect([toNumber(trimmed.start), toNumber(trimmed.duration)]).toEqual([1, 2]);
  });

  test("trims a bed start with its sequence-relative offset", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Asset id="bed" file="./bed.mp3" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip ref="a" range="0s..4s" />',
      '  </Storyline>',
      '  <Audio ref="bed" role="bed" range="0s..4s" />',
      '</Sequence>'
    ]);
    const fixture = await loadTimelineFixture(source, { version: "vml/facts@1", assets: { a: { duration: "5s" }, bed: { duration: "30s" } } });
    const bed = mainSequence(fixture.plan).operations.find((candidate) => candidate.kind === "audio");
    if (!bed) throw new Error("missing audio");
    const result = await lowerApplyAndReload(fixture, { kind: "trimItem", sequenceId: "main", operationId: bed.id, edge: "start", frame: 30 });
    const trimmed = mainSequence(result.plan).operations.find((candidate) => candidate.kind === "audio")!;
    expect([toNumber(trimmed.start), toNumber(trimmed.duration)]).toEqual([1, 3]);
    expect(result.files[entry]).not.toContain(" on=");
  });

  test("lowers connected clip start trim to range plus offset", async () => {
    const fixture = await loadTimelineFixture(connectedClipSource(), connectedFacts, { [transcript]: '<Segment id="first">one</Segment><Segment id="second">two</Segment>' });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.track === "connected");
    if (!operation) throw new Error("missing connected clip");

    const result = lowerAndApply(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "start", frame: 15 });
    expect(result.patches).toEqual([
      { kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "range", value: { kind: "string", value: "0.5s..2s" } },
      { kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "offset", value: { kind: "string", value: "0.5s" } }
    ]);
    expect(result.text).toBe(lines([
      'import T from "./transcript.vmlt"',
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={T} />',
      '  </Storyline>',
      '  <Clip ref="a" range="0.5s..2s" on="first" offset="0.5s" />',
      '</Sequence>',
      ''
    ]));
  });

  test("removes moment when trimming a moment-backed connected clip end to an explicit range", async () => {
    const fixture = await loadTimelineFixture(momentConnectedClipSource(), connectedFacts, { [transcript]: connectedTranscriptSource });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.track === "connected");
    if (!operation) throw new Error("missing connected clip");

    const result = lowerAndApply(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "end", frame: 30 });
    expect(result.patches).toEqual([
      { kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "range", value: { kind: "string", value: "2s..3s" } },
      { kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "moment", value: null }
    ]);
    expect(result.text).not.toContain("moment=");
    expect(result.text).toContain('<Clip ref="a" on="first" range="2s..3s" />');

    const recompiled = await loadTimelineFixture(result.text, connectedFacts, { [transcript]: connectedTranscriptSource });
    const trimmed = mainSequence(recompiled.plan).operations.find((candidate) => candidate.track === "connected");
    expect(trimmed?.source?.range).toEqual({ start: { num: 2, den: 1 }, end: { num: 3, den: 1 } });
    expect(trimmed?.duration).toEqual({ num: 1, den: 1 });
  });

  test("removes moment when trimming a moment-backed connected clip start to an explicit range", async () => {
    const fixture = await loadTimelineFixture(momentConnectedClipSource(), connectedFacts, { [transcript]: connectedTranscriptSource });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.track === "connected");
    if (!operation) throw new Error("missing connected clip");

    const result = lowerAndApply(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "start", frame: 15 });
    expect(result.patches).toEqual([
      { kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "range", value: { kind: "string", value: "2.5s..4s" } },
      { kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "moment", value: null },
      { kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "offset", value: { kind: "string", value: "0.5s" } }
    ]);
    expect(result.text).not.toContain("moment=");
    expect(result.text).toContain('range="2.5s..4s"');
    expect(result.text).toContain('offset="0.5s"');

    const recompiled = await loadTimelineFixture(result.text, connectedFacts, { [transcript]: connectedTranscriptSource });
    const trimmed = mainSequence(recompiled.plan).operations.find((candidate) => candidate.track === "connected");
    expect(trimmed?.source?.range).toEqual({ start: { num: 5, den: 2 }, end: { num: 4, den: 1 } });
    expect(trimmed?.start).toEqual({ num: 1, den: 2 });
    expect(trimmed?.duration).toEqual({ num: 3, den: 2 });
  });

  test("lowers gap and title duration trims", async () => {
    const gapFixture = await loadTimelineFixture(lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Gap duration="4s" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]), { version: "vml/facts@1", assets: {} });
    const gap = mainSequence(gapFixture.plan).operations[0];
    if (!gap) throw new Error("missing gap");

    const gapTrim = lowerAndApply(gapFixture, { kind: "trimItem", sequenceId: "main", operationId: gap.id, edge: "end", frame: 60 });
    expect(gapTrim.patches).toEqual([
      { kind: "setAttribute", target: { sourceRange: gap.sourceMap }, name: "duration", value: { kind: "string", value: "2s" } }
    ]);
    expect(gapTrim.text).toContain('<Gap duration="2s" />');

    const titleFixture = await loadTimelineFixture(lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Title duration="4s">Hello</Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]), { version: "vml/facts@1", assets: {} });
    const title = mainSequence(titleFixture.plan).operations[0];
    if (!title) throw new Error("missing title");

    const titleTrim = lowerAndApply(titleFixture, { kind: "trimItem", sequenceId: "main", operationId: title.id, edge: "start", frame: 30 });
    expect(titleTrim.patches).toEqual([
      { kind: "setAttribute", target: { sourceRange: title.sourceMap }, name: "duration", value: { kind: "string", value: "3s" } }
    ]);
    expect(titleTrim.text).toContain('<Title duration="3s">Hello</Title>');
  });

  test("lowers clip split to a replaceText with two sibling clips", async () => {
    const fixture = await loadTimelineFixture(storylineClipSource(["0s..4s"]));
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing clip");

    const result = lowerAndApply(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 30 });
    expect(result.patches).toEqual([
      {
        kind: "replaceText",
        range: operation.sourceMap,
        text: '<Clip ref="a" range="0s..1s" />\n<Clip ref="a" range="1s..4s" />'
      }
    ]);
    expect(result.text).toBe(lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip ref="a" range="0s..1s" />',
      '<Clip ref="a" range="1s..4s" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]));
  });

  test("removes moment from both clips when splitting a moment-backed connected clip to explicit ranges", async () => {
    const fixture = await loadTimelineFixture(momentConnectedClipSource(), connectedFacts, { [transcript]: connectedTranscriptSource });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.track === "connected");
    if (!operation) throw new Error("missing connected clip");

    const result = lowerAndApply(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 30 });
    expect(result.patches).toEqual([
      {
        kind: "replaceText",
        range: operation.sourceMap,
        text: '<Clip ref="a" on="first" range="2s..3s" />\n<Clip ref="a" on="first" range="3s..4s" offset="1s" />'
      }
    ]);
    expect(result.text).not.toContain("moment=");
    expect(result.text).toContain('<Clip ref="a" on="first" range="2s..3s" />');
    expect(result.text).toContain('<Clip ref="a" on="first" range="3s..4s" offset="1s" />');

    const recompiled = await loadTimelineFixture(result.text, connectedFacts, { [transcript]: connectedTranscriptSource });
    const splitClips = mainSequence(recompiled.plan).operations.filter((candidate) => candidate.track === "connected");
    expect(splitClips.map((clip) => clip.source?.range)).toEqual([
      { start: { num: 2, den: 1 }, end: { num: 3, den: 1 } },
      { start: { num: 3, den: 1 }, end: { num: 4, den: 1 } }
    ]);
    expect(splitClips.map((clip) => clip.duration)).toEqual([
      { num: 1, den: 1 },
      { num: 1, den: 1 }
    ]);
    expect(splitClips.reduce((total, clip) => total + clip.duration.num / clip.duration.den, 0)).toBe(operation.duration.num / operation.duration.den);
  });

  test("lowers storyline moves with the same midpoint rule as the preview", async () => {
    const source = storylineClipSource(["0s..1s", "1s..2s", "2s..3s"]);

    for (const { draggedRangeStart, dropFrame, expectedOrder } of [
      { draggedRangeStart: 2, dropFrame: 0, expectedOrder: [2, 0, 1] },
      { draggedRangeStart: 0, dropFrame: 60, expectedOrder: [1, 0, 2] },
      { draggedRangeStart: 0, dropFrame: 90, expectedOrder: [1, 2, 0] }
    ]) {
      const fixture = await loadTimelineFixture(source);
      const sequence = mainSequence(fixture.plan);
      const dragged = operationBySourceStart(sequence, draggedRangeStart);
      const result = lowerAndApply(fixture, { kind: "moveItem", sequenceId: "main", operationId: dragged.id, frame: dropFrame });

      expect(result.patches).toEqual([
        { kind: "moveElement", target: { sourceRange: dragged.sourceMap }, destinationOffset: expect.any(Number) }
      ]);

      const moved = await loadTimelineFixture(result.text);
      expect(storylineRangeOrder(mainSequence(moved.plan))).toEqual(expectedOrder);
    }
  });

  test("lowers connected moves by re-anchoring on the nearest hook", async () => {
    const fixture = await loadTimelineFixture(connectedClipSource(), connectedFacts, { [transcript]: '<Segment id="first">one</Segment><Segment id="second">two</Segment>' });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.track === "connected");
    if (!operation) throw new Error("missing connected clip");

    const result = lowerAndApply(fixture, { kind: "moveItem", sequenceId: "main", operationId: operation.id, frame: 45 });
    expect(result.patches).toEqual([
      { kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "on", value: { kind: "string", value: "second" } },
      { kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "offset", value: { kind: "string", value: "0.5s" } }
    ]);
    expect(result.text).toContain('<Clip ref="a" range="0s..2s" on="second" offset="0.5s" />');
  });

  test("promotes a connected clip after the first transcript segment", async () => {
    const fixture = await loadTimelineFixture(promotedClipTranscriptSource(), promotedFacts, { [transcript]: promotedTranscriptSource });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "promo");
    if (!operation) throw new Error("missing connected clip");

    const result = await lowerApplyAndReload(fixture, { kind: "moveItem", sequenceId: "main", operationId: operation.id, frame: 30, toTrack: "storyline" });

    expect(result.patches).toEqual([
      { kind: "removeElement", target: expect.objectContaining({ uid: "promo" }) },
      {
        kind: "replaceText",
        range: expect.objectContaining({ file: entry }),
        text: [
          '<Clip ref="a" segment="opening" uid="ln_opening" />',
          '    <Clip ref="a" moment="opening" class="p-0.2" uid="promo" />',
          '    <Clip ref="a" segment="timeline" uid="ln_timeline" />',
          '    <Clip ref="a" segment="preview" uid="ln_preview" />'
        ].join("\n")
      }
    ]);
    expect(result.files[entry].match(/uid="promo"/g)).toHaveLength(1);
    expect(result.files[entry]).not.toContain('on="opening"');
    expect(result.files[entry]).not.toContain("offset=");
    expect(storylineOperationOrder(mainSequence(result.plan))).toEqual(["opening", "promo", "timeline", "preview", "title:Outro"]);
  });

  test("promotes a connected clip after the last transcript segment before the next authored spine item", async () => {
    const fixture = await loadTimelineFixture(promotedClipTranscriptSource(), promotedFacts, { [transcript]: promotedTranscriptSource });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "promo");
    if (!operation) throw new Error("missing connected clip");

    const result = await lowerApplyAndReload(fixture, { kind: "moveItem", sequenceId: "main", operationId: operation.id, frame: 90, toTrack: "storyline" });

    expect(result.patches).toEqual([
      { kind: "removeElement", target: expect.objectContaining({ uid: "promo" }) },
      {
        kind: "replaceText",
        range: expect.objectContaining({ file: entry }),
        text: [
          '<Clip ref="a" segment="opening" uid="ln_opening" />',
          '    <Clip ref="a" segment="timeline" uid="ln_timeline" />',
          '    <Clip ref="a" segment="preview" uid="ln_preview" />',
          '    <Clip ref="a" moment="opening" class="p-0.2" uid="promo" />'
        ].join("\n")
      }
    ]);
    expect(result.files[entry].match(/uid="promo"/g)).toHaveLength(1);
    expect(result.files[entry]).not.toContain('on="opening"');
    expect(result.files[entry]).not.toContain("offset=");
    expect(storylineOperationOrder(mainSequence(result.plan))).toEqual(["opening", "timeline", "preview", "promo", "title:Outro"]);
  });

  test("promotes a connected clip between two authored non-transcript storyline clips", async () => {
    const fixture = await loadTimelineFixture(promotedClipAuthoredStorylineSource(), promotedFacts);
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "promo");
    if (!operation) throw new Error("missing connected clip");

    const result = await lowerApplyAndReload(fixture, { kind: "moveItem", sequenceId: "main", operationId: operation.id, frame: 30, toTrack: "storyline" });

    expect(result.patches).toEqual([
      { kind: "removeElement", target: expect.objectContaining({ uid: "promo" }) },
      { kind: "replaceText", range: expect.objectContaining({ file: entry }), text: '    <Clip ref="promo" range="0s..1s" class="p-0.2" uid="promo" />\n' }
    ]);
    expect(result.files[entry].match(/uid="promo"/g)).toHaveLength(1);
    expect(result.files[entry]).not.toContain('on="first"');
    expect(result.files[entry]).not.toContain("offset=");
    expect(storylineOperationOrder(mainSequence(result.plan))).toEqual(["first", "promo", "b"]);
  });

  test("promotes a connected nested sequence between transcript shorthand cuts", async () => {
    const fixture = await loadTimelineFixture(promotedNestedSequenceTranscriptSource(), promotedFacts, {
      [transcript]: promotedTranscriptSource,
      [nestedSequence]: nestedSequenceSource
    });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "nested");
    if (!operation) throw new Error("missing connected nested sequence");

    const result = await lowerApplyAndReload(fixture, { kind: "moveItem", sequenceId: "main", operationId: operation.id, frame: 30, toTrack: "storyline" });

    expect(result.files[entry]).toBe(lines([
      'import T from "./transcript.vmlt"',
      'import Inserts from "./inserts.vml"',
      '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip ref="a" segment="opening" uid="ln_opening" />',
      '    <Inserts uid="nested" />',
      '    <Clip ref="a" segment="timeline" uid="ln_timeline" />',
      '    <Clip ref="a" segment="preview" uid="ln_preview" />',
      '  </Storyline>',
      '  ',
      '</Sequence>',
      ''
    ]));
    expect(storylineOperationOrder(mainSequence(result.plan))).toEqual(["opening", "nested", "timeline", "preview"]);
  });

  test("promotes a connected nested sequence between authored storyline clips", async () => {
    const fixture = await loadTimelineFixture(promotedNestedSequenceAuthoredStorylineSource(), promotedFacts, { [nestedSequence]: nestedSequenceSource });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "nested");
    if (!operation) throw new Error("missing connected nested sequence");

    const result = await lowerApplyAndReload(fixture, { kind: "moveItem", sequenceId: "main", operationId: operation.id, frame: 30, toTrack: "storyline" });

    expect(result.patches).toEqual([
      { kind: "removeElement", target: expect.objectContaining({ uid: "nested" }) },
      { kind: "replaceText", range: expect.objectContaining({ file: entry }), text: '    <Inserts uid="nested" />\n' }
    ]);
    expect(result.files[entry]).not.toContain('on="first"');
    expect(result.files[entry]).not.toContain("offset=");
    expect(storylineOperationOrder(mainSequence(result.plan))).toEqual(["first", "nested", "b"]);
  });

  test("promotes a connected clip before the first spine item", async () => {
    const fixture = await loadTimelineFixture(promotedClipTranscriptSource(), promotedFacts, { [transcript]: promotedTranscriptSource });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "promo");
    if (!operation) throw new Error("missing connected clip");

    const result = await lowerApplyAndReload(fixture, { kind: "moveItem", sequenceId: "main", operationId: operation.id, frame: 0, toTrack: "storyline" });

    expect(result.patches).toEqual([
      { kind: "removeElement", target: expect.objectContaining({ uid: "promo" }) },
      {
        kind: "replaceText",
        range: expect.objectContaining({ file: entry }),
        text: [
          '<Clip ref="a" moment="opening" class="p-0.2" uid="promo" />',
          '    <Clip ref="a" segment="opening" uid="ln_opening" />',
          '    <Clip ref="a" segment="timeline" uid="ln_timeline" />',
          '    <Clip ref="a" segment="preview" uid="ln_preview" />'
        ].join("\n")
      }
    ]);
    expect(result.files[entry].match(/uid="promo"/g)).toHaveLength(1);
    expect(result.files[entry]).toContain('<Storyline>\n    <Clip ref="a" moment="opening" class="p-0.2" uid="promo" />\n    <Clip ref="a" segment="opening" uid="ln_opening" />');
    expect(result.files[entry]).not.toContain('on="opening"');
    expect(result.files[entry]).not.toContain("offset=");
    expect(storylineOperationOrder(mainSequence(result.plan))).toEqual(["promo", "opening", "timeline", "preview", "title:Outro"]);
  });

  test("promotes a connected clip to the spine end", async () => {
    const fixture = await loadTimelineFixture(promotedClipTranscriptSource(), promotedFacts, { [transcript]: promotedTranscriptSource });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "promo");
    if (!operation) throw new Error("missing connected clip");

    const result = await lowerApplyAndReload(fixture, { kind: "moveItem", sequenceId: "main", operationId: operation.id, frame: 150, toTrack: "storyline" });

    expect(result.patches).toEqual([
      { kind: "removeElement", target: expect.objectContaining({ uid: "promo" }) },
      { kind: "replaceText", range: expect.objectContaining({ file: entry }), text: '    <Clip ref="a" moment="opening" class="p-0.2" uid="promo" />\n' }
    ]);
    expect(result.files[entry].match(/uid="promo"/g)).toHaveLength(1);
    expect(result.files[entry]).toContain('    <Title duration="2s">Outro</Title>\n    <Clip ref="a" moment="opening" class="p-0.2" uid="promo" />\n  </Storyline>');
    expect(result.files[entry]).not.toContain('on="opening"');
    expect(result.files[entry]).not.toContain("offset=");
    expect(storylineOperationOrder(mainSequence(result.plan))).toEqual(["opening", "timeline", "preview", "title:Outro", "promo"]);
  });

  test("demotes a storyline clip between hooks to a connected item", async () => {
    const fixture = await loadTimelineFixture(demotionSource(), {
      version: "vml/facts@1",
      assets: { a: { duration: "5s" }, b: { duration: "5s" }, c: { duration: "5s" } }
    });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "middle");
    if (!operation) throw new Error("missing storyline clip");

    const result = await lowerApplyAndReload(fixture, { kind: "moveItem", sequenceId: "main", operationId: operation.id, frame: 105, toTrack: "connected" });

    expect(result.patches).toEqual([
      { kind: "removeElement", target: expect.objectContaining({ uid: "middle" }) },
      { kind: "replaceText", range: expect.objectContaining({ file: entry }), text: '  <Clip ref="b" uid="middle" range="0s..1s" on="last" offset="0.5s" />\n' }
    ]);
    expect(result.files[entry]).toContain('  </Storyline>\n  <Clip ref="b" uid="middle" range="0s..1s" on="last" offset="0.5s" />');

    const sequence = mainSequence(result.plan);
    expect(storylineOperationOrder(sequence)).toEqual(["first", "last"]);
    expect(sequence.operations.filter((candidate) => candidate.track === "storyline").map((candidate) => candidate.start)).toEqual([
      { num: 0, den: 1 },
      { num: 2, den: 1 }
    ]);

    const demoted = sequence.operations.find((candidate) => candidate.uid === "middle");
    expect(demoted?.track).toBe("connected");
    expect(demoted?.anchorId).toBe("main:last");
    expect(demoted?.start).toEqual({ num: 5, den: 2 });
  });

  test("demotes a storyline nested sequence to connected", async () => {
    const fixture = await loadTimelineFixture(demoteNestedSequenceSource(), {
      version: "vml/facts@1",
      assets: { a: { duration: "5s" }, b: { duration: "5s" } }
    }, { [nestedSequence]: nestedSequenceSource });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "nested");
    if (!operation) throw new Error("missing storyline nested sequence");

    const result = await lowerApplyAndReload(fixture, { kind: "moveItem", sequenceId: "main", operationId: operation.id, frame: 105, toTrack: "connected" });

    expect(result.patches).toEqual([
      { kind: "removeElement", target: expect.objectContaining({ uid: "nested" }) },
      { kind: "replaceText", range: expect.objectContaining({ file: entry }), text: '  <Inserts uid="nested" on="last" offset="0.5s" />\n' }
    ]);
    expect(result.files[entry]).not.toContain("duration=");
    const demoted = mainSequence(result.plan).operations.find((candidate) => candidate.uid === "nested");
    expect(demoted?.track).toBe("connected");
    expect(demoted?.anchorId).toBe("main:last");
    expect(demoted?.start).toEqual({ num: 5, den: 2 });
  });

  test("demotes before the first hook and after the last hook using the nearest anchor", async () => {
    const facts = {
      version: "vml/facts@1",
      assets: { a: { duration: "5s" }, b: { duration: "5s" }, c: { duration: "5s" } }
    };

    const beforeFixture = await loadTimelineFixture(demotionEdgeSource(), facts);
    const beforeOperation = mainSequence(beforeFixture.plan).operations.find((candidate) => candidate.uid === "middle");
    if (!beforeOperation) throw new Error("missing storyline clip");
    const before = await lowerApplyAndReload(beforeFixture, {
      kind: "moveItem",
      sequenceId: "main",
      operationId: beforeOperation.id,
      frame: 0,
      toTrack: "connected"
    });
    expect(before.files[entry]).toContain('<Clip ref="b" uid="middle" range="0s..1s" on="first" offset="0s" />');
    expect(mainSequence(before.plan).operations.find((candidate) => candidate.uid === "middle")?.start).toEqual({ num: 1, den: 1 });

    const afterFixture = await loadTimelineFixture(demotionEdgeSource(), facts);
    const afterOperation = mainSequence(afterFixture.plan).operations.find((candidate) => candidate.uid === "middle");
    if (!afterOperation) throw new Error("missing storyline clip");
    const after = await lowerApplyAndReload(afterFixture, {
      kind: "moveItem",
      sequenceId: "main",
      operationId: afterOperation.id,
      frame: 150,
      toTrack: "connected"
    });
    expect(after.files[entry]).toContain('<Clip ref="b" uid="middle" range="0s..1s" on="last" offset="2s" />');
    expect(mainSequence(after.plan).operations.find((candidate) => candidate.uid === "middle")?.start).toEqual({ num: 4, den: 1 });
  });

  test("demotes a shorthand segment by materializing and pinning range without segment provenance", async () => {
    const fixture = await loadTimelineFixture(lines([
      'import T from "./transcript.vmlt"',
      '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={T} />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]), connectedFacts, { [transcript]: '<Segment id="anchor">one</Segment><Segment id="seg">two</Segment>' });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.transcript?.segment === "seg");
    if (!operation) throw new Error("missing shorthand segment operation");

    const result = lowerTimelinePatch(fixture.graph, fixture.plan, {
      kind: "moveItem",
      sequenceId: "main",
      operationId: operation.id,
      frame: 15,
      toTrack: "connected"
    });

    expect(result).toEqual([
      {
        kind: "replaceText",
        range: expect.objectContaining({ file: entry }),
        text: '<Clip ref="a" segment="anchor" uid="ln_anchor" />'
      },
      {
        kind: "replaceText",
        range: expect.objectContaining({ file: entry }),
        text: expect.stringContaining('<Clip ref="a" uid="ln_seg" on="anchor" offset="0.5s" range="1s..2s" />')
      }
    ]);
  });

  test("demotion never anchors to the demoted item's own hook", async () => {
    const fixture = await loadTimelineFixture(lines([
      '<Asset id="a" file="./a.mov" />',
      '<Asset id="b" file="./b.mov" />',
      '<Asset id="c" file="./c.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip ref="a" id="first" range="0s..2s" />',
      '    <Clip ref="b" id="middle" uid="middle" range="0s..1s" />',
      '    <Clip ref="c" id="last" range="0s..2s" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]), {
      version: "vml/facts@1",
      assets: { a: { duration: "5s" }, b: { duration: "5s" }, c: { duration: "5s" } }
    });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "middle");
    if (!operation) throw new Error("missing storyline clip");

    const result = lowerTimelinePatch(fixture.graph, fixture.plan, {
      kind: "moveItem",
      sequenceId: "main",
      operationId: operation.id,
      frame: 78,
      toTrack: "connected"
    });

    expect(result[1]).toEqual(expect.objectContaining({ text: expect.stringContaining('on="last" offset="0s"') }));
  });

  test("demoting a shorthand segment at its own position anchors to a sibling hook", async () => {
    const fixture = await loadTimelineFixture(lines([
      'import T from "./transcript.vmlt"',
      '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={T} />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]), connectedFacts, { [transcript]: '<Segment id="anchor">one</Segment><Segment id="seg">two</Segment>' });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.transcript?.segment === "seg");
    if (!operation) throw new Error("missing shorthand segment operation");

    const result = lowerTimelinePatch(fixture.graph, fixture.plan, {
      kind: "moveItem",
      sequenceId: "main",
      operationId: operation.id,
      frame: 45,
      toTrack: "connected"
    });

    expect(result[1]).toEqual(
      expect.objectContaining({ text: expect.stringContaining('on="anchor" offset="1.5s"') })
    );
  });

  test("throws UnsupportedPatchError when demoting without hooks", async () => {
    const fixture = await loadTimelineFixture(lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip ref="a" uid="solo" range="0s..1s" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]));
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "solo");
    if (!operation) throw new Error("missing storyline clip");

    expect(() =>
      lowerTimelinePatch(fixture.graph, fixture.plan, {
        kind: "moveItem",
        sequenceId: "main",
        operationId: operation.id,
        frame: 15,
        toTrack: "connected"
      })
    ).toThrow(UnsupportedPatchError);
    expect(() =>
      lowerTimelinePatch(fixture.graph, fixture.plan, {
        kind: "moveItem",
        sequenceId: "main",
        operationId: operation.id,
        frame: 15,
        toTrack: "connected"
      })
    ).toThrow("no hooks");
  });

  test("round-trips a connected clip through storyline promotion and demotion", async () => {
    const facts = {
      version: "vml/facts@1",
      assets: { a: { duration: "5s" }, promo: { duration: "5s" } }
    };
    const fixture = await loadTimelineFixture(roundTripDemotionSource(), facts);
    const connected = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "promo");
    if (!connected) throw new Error("missing connected clip");

    const promoted = await lowerApplyAndReload(fixture, {
      kind: "moveItem",
      sequenceId: "main",
      operationId: connected.id,
      frame: 45,
      toTrack: "storyline"
    });
    const promotedFixture = await loadTimelineFixture(promoted.files[entry], facts);
    const storyline = mainSequence(promotedFixture.plan).operations.find((candidate) => candidate.uid === "promo");
    if (!storyline) throw new Error("missing promoted clip");

    const demoted = await lowerApplyAndReload(promotedFixture, {
      kind: "moveItem",
      sequenceId: "main",
      operationId: storyline.id,
      frame: 15,
      toTrack: "connected"
    });
    const promoSource = demoted.files[entry].match(/<Clip [^>]*uid="promo"[^>]*\/>/)?.[0];

    expect(promoSource).toBeDefined();
    for (const attr of ['ref="promo"', 'uid="promo"', 'range="0s..1s"', 'class="p-0.2"', 'on="first"', 'offset="0.5s"']) {
      expect(promoSource).toContain(attr);
    }

    const roundTripped = mainSequence(demoted.plan).operations.find((candidate) => candidate.uid === "promo");
    expect(roundTripped?.track).toBe("connected");
    expect(roundTripped?.anchorId).toBe("main:first");
    expect(roundTripped?.start).toEqual(connected.start);
    expect(roundTripped?.source?.range).toEqual(connected.source?.range);
    expect(roundTripped?.duration).toEqual(connected.duration);
  });

  test("throws UnsupportedPatchError when promoting an operation already on the storyline", async () => {
    const storylineFixture = await loadTimelineFixture(storylineClipSource(["0s..1s"]));
    const storylineOperation = mainSequence(storylineFixture.plan).operations[0];
    if (!storylineOperation) throw new Error("missing storyline operation");

    expect(() =>
      lowerTimelinePatch(storylineFixture.graph, storylineFixture.plan, {
        kind: "moveItem",
        sequenceId: "main",
        operationId: storylineOperation.id,
        frame: 30,
        toTrack: "storyline"
      })
    ).toThrow(UnsupportedPatchError);
  });

  test("promotes a duration-less connected title and pins its inherited duration", async () => {
    const fixture = await loadTimelineFixture(lines([
      'import T from "./transcript.vmlt"',
      '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={T} />',
      '  </Storyline>',
      '  <Title on="opening" uid="promo">Overlay</Title>',
      '</Sequence>',
      ''
    ]), promotedFacts, { [transcript]: promotedTranscriptSource });
    const connectedTitle = mainSequence(fixture.plan).operations.find((candidate) => candidate.track === "connected");
    if (!connectedTitle) throw new Error("missing connected title");
    const connectedDuration = connectedTitle.duration;

    const result = await lowerApplyAndReload(fixture, {
      kind: "moveItem",
      sequenceId: "main",
      operationId: connectedTitle.id,
      frame: 30,
      toTrack: "storyline"
    });

    expect(result.files[entry]).toMatch(/<Title (?=[^>]*duration="[^"]+")(?=[^>]*uid="promo")[^>]*>Overlay<\/Title>/);
    expect(result.files[entry]).not.toMatch(/ on="/);
    expect(result.files[entry]).not.toMatch(/ offset="/);
    const promoted = mainSequence(result.plan).operations.find((candidate) => candidate.uid === "promo");
    expect(promoted?.track).toBe("storyline");
    expect(promoted?.duration).toEqual(connectedDuration);
  });

  test("promotes a connected title with an authored duration without duplicating it", async () => {
    const fixture = await loadTimelineFixture(lines([
      'import T from "./transcript.vmlt"',
      '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={T} />',
      '  </Storyline>',
      '  <Title on="opening" duration="1.5s" uid="promo">Overlay</Title>',
      '</Sequence>',
      ''
    ]), promotedFacts, { [transcript]: promotedTranscriptSource });
    const connectedTitle = mainSequence(fixture.plan).operations.find((candidate) => candidate.track === "connected");
    if (!connectedTitle) throw new Error("missing connected title");

    const result = await lowerApplyAndReload(fixture, {
      kind: "moveItem",
      sequenceId: "main",
      operationId: connectedTitle.id,
      frame: 30,
      toTrack: "storyline"
    });

    expect(result.files[entry].match(/duration="1\.5s"/g)).toHaveLength(1);
    expect(result.files[entry]).not.toMatch(/ on="/);
    const promoted = mainSequence(result.plan).operations.find((candidate) => candidate.uid === "promo");
    expect(promoted?.track).toBe("storyline");
  });

  test("demotes a duration-less storyline title and pins its default duration", async () => {
    const fixture = await loadTimelineFixture(lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip ref="a" id="first" range="0s..2s" />',
      '    <Title uid="outro">Outro</Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]), { version: "vml/facts@1", assets: { a: { duration: "5s" } } });
    const title = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "outro");
    if (!title) throw new Error("missing storyline title");
    const storylineDuration = title.duration;

    const result = await lowerApplyAndReload(fixture, {
      kind: "moveItem",
      sequenceId: "main",
      operationId: title.id,
      frame: 30,
      toTrack: "connected"
    });

    const demoted = mainSequence(result.plan).operations.find((candidate) => candidate.uid === "outro");
    expect(demoted?.track).toBe("connected");
    expect(demoted?.duration).toEqual(storylineDuration);
    expect(result.files[entry]).toMatch(/<Title (?=[^>]*on="first")(?=[^>]*duration="[^"]+")[^>]*>Outro<\/Title>/);
  });

  test("lowers delete to removeElement", async () => {
    const fixture = await loadTimelineFixture(lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Gap duration="1s" />',
      '    <Title duration="1s">Hello</Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]), { version: "vml/facts@1", assets: {} });
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing operation");

    const result = lowerAndApply(fixture, { kind: "deleteItem", sequenceId: "main", operationId: operation.id });
    expect(result.patches).toEqual([{ kind: "removeElement", target: { sourceRange: operation.sourceMap } }]);
    expect(result.text).toBe(lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    ',
      '    <Title duration="1s">Hello</Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]));
  });

  test("trims a shorthand segment by materializing a ranged segment clip", async () => {
    const fixture = await loadTimelineFixture(lines([
      'import T from "./transcript.vmlt"',
      '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={T} />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]), connectedFacts, { [transcript]: '<Segment id="seg">one two</Segment>' });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.transcript?.segment === "seg");
    if (!operation) throw new Error("missing shorthand operation");

    const result = lowerAndApply(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "end", frame: 15 });
    expect(result.patches).toEqual([
      {
        kind: "replaceText",
        range: operation.sourceMap,
        text: '<Clip ref="a" segment="seg" uid="ln_seg" range="0s..0.5s" />'
      }
    ]);
    expect(result.text).toContain('<Clip ref="a" segment="seg" uid="ln_seg" range="0s..0.5s" />');
  });

  test("splits a flat segment clip with a fresh right uid and retargets later connected items", async () => {
    const fixture = await loadTimelineFixture(lines([
      'import T from "./transcript.vmlt"',
      '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip ref="a" segment="hook" uid="ln_hook" />',
      '  </Storyline>',
      '  <Title on="hook" offset="2.5s" uid="after">After</Title>',
      '</Sequence>',
      ''
    ]), {
      version: "vml/facts@1",
      assets: { a: { duration: "5s" } },
      transcripts: {
        transcript: {
          words: [
            { text: "one", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
            { text: "two", start: { num: 1, den: 1 }, end: { num: 2, den: 1 } },
            { text: "three", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } }
          ]
        }
      }
    }, { [transcript]: '<Segment id="hook">one two three</Segment>' });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "ln_hook");
    if (!operation) throw new Error("missing segment clip");

    const result = lowerAndApply(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 30 });
    expect(result.patches).toEqual([
      {
        kind: "replaceText",
        range: operation.sourceMap,
        text: '<Clip ref="a" segment="hook" uid="ln_hook" range="0s..1s" />\n<Clip ref="a" segment="hook" range="1s..3s" uid="ln_hook_2" id="hook_2" />'
      },
      { kind: "setAttribute", target: expect.objectContaining({ uid: "after" }), name: "on", value: { kind: "string", value: "hook_2" } },
      { kind: "setAttribute", target: expect.objectContaining({ uid: "after" }), name: "offset", value: { kind: "string", value: "1.5s" } },
      { kind: "setAttribute", target: expect.objectContaining({ uid: "after" }), name: "duration", value: { kind: "string", value: "3s" } }
    ]);
    expect(result.text).toContain('uid="ln_hook_2"');
  });

  test("a split's right uid is free across every sequence of the project", async () => {
    const fixture = await loadTimelineFixture(lines([
      'import T from "./transcript.vmlt"',
      '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
      'import Other from "./other.vml"',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip ref="a" segment="hook" uid="ln_hook" />',
      '    <Other />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]), {
      version: "vml/facts@1",
      assets: { a: { duration: "5s" } },
      transcripts: {
        transcript: {
          words: [
            { text: "one", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
            { text: "two", start: { num: 1, den: 1 }, end: { num: 2, den: 1 } },
            { text: "three", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } }
          ]
        }
      }
    }, {
      [transcript]: '<Segment id="hook">one two three</Segment>',
      [projectFile(root, "other.vml")]: '<Sequence id="other"><Storyline><Title uid="ln_hook_2" duration="1s">Elsewhere</Title></Storyline></Sequence>'
    });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "ln_hook");
    if (!operation) throw new Error("missing segment clip");

    const result = lowerAndApply(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 30 });
    expect(result.text).toContain('uid="ln_hook_3"');
  });

  test("deleting a hook-exposing clip removes connected items anchored to it", async () => {
    const fixture = await loadTimelineFixture(lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip ref="a" id="hook" uid="clip_hook" range="0s..2s" />',
      '  </Storyline>',
      '  <Title on="hook" uid="after">After</Title>',
      '</Sequence>',
      ''
    ]), { version: "vml/facts@1", assets: { a: { duration: "5s" } } });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.uid === "clip_hook");
    if (!operation) throw new Error("missing clip");

    expect(lowerTimelinePatch(fixture.graph, fixture.plan, { kind: "deleteItem", sequenceId: "main", operationId: operation.id })).toEqual([
      { kind: "removeElement", target: expect.objectContaining({ uid: "clip_hook" }) },
      { kind: "removeElement", target: expect.objectContaining({ uid: "after" }) }
    ]);
  });

  test("cuts an interior range from a flat segment clip and retargets connected items after the cut", async () => {
    const fixture = await loadTimelineFixture(lines([
      'import T from "./transcript.vmlt"',
      '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip ref="a" segment="hook" />',
      '  </Storyline>',
      '  <Title on="hook" offset="2.5s" uid="after">After</Title>',
      '</Sequence>',
      ''
    ]), {
      version: "vml/facts@1",
      assets: { a: { duration: "5s" } },
      transcripts: {
        transcript: {
          words: [
            { text: "one", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
            { text: "two", start: { num: 1, den: 1 }, end: { num: 2, den: 1 } },
            { text: "three", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } }
          ]
        }
      }
    }, { [transcript]: '<Segment id="hook">one two three</Segment>' });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.transcript?.segment === "hook");
    if (!operation) throw new Error("missing segment clip");

    const patches = lowerTimelinePatch(fixture.graph, fixture.plan, {
      kind: "cutRangeInItem",
      sequenceId: "main",
      operationId: operation.id,
      range: { start: { num: 30, den: 30 }, end: { num: 60, den: 30 } }
    });

    expect(patches).toEqual([
      {
        kind: "replaceText",
        range: operation.sourceMap,
        text: '<Clip ref="a" segment="hook" range="0s..1s" />\n<Clip ref="a" segment="hook" range="2s..3s" id="hook_2" />'
      },
      { kind: "setAttribute", target: expect.objectContaining({ uid: "after" }), name: "on", value: { kind: "string", value: "hook_2" } },
      { kind: "setAttribute", target: expect.objectContaining({ uid: "after" }), name: "offset", value: { kind: "string", value: "0.5s" } },
      { kind: "setAttribute", target: expect.objectContaining({ uid: "after" }), name: "duration", value: { kind: "string", value: "3s" } }
    ]);
  });

  test("cuts an interior range from a shorthand segment by materializing left and right lines", async () => {
    const fixture = await loadTimelineFixture(lines([
      'import T from "./transcript.vmlt"',
      '<Asset id="a" file="./a.mov" transcript="./transcript.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={T} />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]), {
      version: "vml/facts@1",
      assets: { a: { duration: "5s" } },
      transcripts: {
        transcript: {
          words: [
            { text: "one", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
            { text: "two", start: { num: 1, den: 1 }, end: { num: 2, den: 1 } },
            { text: "three", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } }
          ]
        }
      }
    }, { [transcript]: '<Segment id="hook">one two three</Segment>' });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.transcript?.segment === "hook");
    if (!operation) throw new Error("missing shorthand segment");

    const patches = lowerTimelinePatch(fixture.graph, fixture.plan, {
      kind: "cutRangeInItem",
      sequenceId: "main",
      operationId: operation.id,
      range: { start: { num: 30, den: 30 }, end: { num: 60, den: 30 } }
    });

    expect(patches).toEqual([
      {
        kind: "replaceText",
        range: operation.sourceMap,
        text: [
          '<Clip ref="a" segment="hook" uid="ln_hook" range="0s..1s" />',
          '    <Clip ref="a" segment="hook" id="hook_2" range="2s..3s" uid="ln_hook_2" />'
        ].join("\n")
      }
    ]);
  });

  test("structural edits inside sourceless shorthand ask for an asset transcript binding", async () => {
    const fixture = await loadTimelineFixture(lines([
      'import T from "./transcript.vmlt"',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={T} />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]), connectedFacts, { [transcript]: '<Segment id="seg">one two</Segment>' });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.transcript?.segment === "seg");
    if (!operation) throw new Error("missing sourceless shorthand operation");

    expect(() =>
      lowerTimelinePatch(fixture.graph, fixture.plan, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "end", frame: 15 })
    ).toThrow("bind the transcript to an asset with transcript= to edit its cuts");
  });

  test("trimming a padded clip end lands the visible edge on the drop point and never compounds", async () => {
    const fixture = await loadTimelineFixture(paddedClipSource("2s..4s"), paddedFacts);
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing clip");
    expect(operation.source?.range).toEqual({ start: { num: 1, den: 1 }, end: { num: 5, den: 1 } });

    const first = await lowerApplyAndReload(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "end", frame: 90 });
    const trimmed = mainSequence(first.plan).operations[0];
    expect(trimmed?.source?.range).toEqual({ start: { num: 1, den: 1 }, end: { num: 4, den: 1 } });

    const reloaded = await loadTimelineFixture(first.files[entry] ?? "", paddedFacts);
    const again = mainSequence(reloaded.plan).operations[0];
    if (!again) throw new Error("missing trimmed clip");
    const second = await lowerApplyAndReload(reloaded, { kind: "trimItem", sequenceId: "main", operationId: again.id, edge: "end", frame: 75 });
    expect(mainSequence(second.plan).operations[0]?.source?.range).toEqual({ start: { num: 1, den: 1 }, end: { num: 7, den: 2 } });
  });

  test("trimming a padded clip start lands the visible edge on the drop point and never compounds", async () => {
    const fixture = await loadTimelineFixture(paddedClipSource("2s..4s"), paddedFacts);
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing clip");

    const first = await lowerApplyAndReload(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "start", frame: 30 });
    expect(mainSequence(first.plan).operations[0]?.source?.range).toEqual({ start: { num: 2, den: 1 }, end: { num: 5, den: 1 } });

    const reloaded = await loadTimelineFixture(first.files[entry] ?? "", paddedFacts);
    const again = mainSequence(reloaded.plan).operations[0];
    if (!again) throw new Error("missing trimmed clip");
    const second = await lowerApplyAndReload(reloaded, { kind: "trimItem", sequenceId: "main", operationId: again.id, edge: "start", frame: 15 });
    expect(mainSequence(second.plan).operations[0]?.source?.range).toEqual({ start: { num: 5, den: 2 }, end: { num: 5, den: 1 } });
  });

  test("trimming a padded transcript segment clip lands the visible edge on the drop point", async () => {
    const fixture = await loadTimelineFixture(paddedSegmentSource(), paddedFacts, { [transcript]: paddedTranscriptSource });
    const operation = mainSequence(fixture.plan).operations.find((candidate) => candidate.transcript?.segment === "seg");
    if (!operation) throw new Error("missing shorthand operation");
    expect(operation.source?.range).toEqual({ start: { num: 3, den: 2 }, end: { num: 9, den: 2 } });

    const result = await lowerApplyAndReload(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "end", frame: 60 });
    expect(mainSequence(result.plan).operations[0]?.source?.range).toEqual({ start: { num: 3, den: 2 }, end: { num: 7, den: 2 } });
  });

  test("splitting a padded clip leaves the halves meeting exactly at the split point", async () => {
    const fixture = await loadTimelineFixture(paddedClipSource("2s..6s"), paddedFacts);
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing clip");
    expect(operation.source?.range).toEqual({ start: { num: 1, den: 1 }, end: { num: 7, den: 1 } });

    const result = await lowerApplyAndReload(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 90 });
    expect(mainSequence(result.plan).operations.map((candidate) => candidate.source?.range)).toEqual([
      { start: { num: 1, den: 1 }, end: { num: 4, den: 1 } },
      { start: { num: 4, den: 1 }, end: { num: 7, den: 1 } }
    ]);
  });

  test("splitting or cutting inside the padding zone throws instead of writing an inverted range", async () => {
    const fixture = await loadTimelineFixture(paddedClipSource("2s..6s"), paddedFacts);
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing clip");

    // Visible range is 1s..7s (frames 30..210); frame 45 is 0.5s in, inside the 1s padding.
    expect(() =>
      lowerTimelinePatch(fixture.graph, fixture.plan, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 45 })
    ).toThrow("split must stay clear of the clip's padding");
    expect(() =>
      lowerTimelinePatch(fixture.graph, fixture.plan, { kind: "cutRangeInItem", sequenceId: "main", operationId: operation.id, range: { start: { num: 45, den: 30 }, end: { num: 90, den: 30 } } })
    ).toThrow("cut must stay clear of the clip's padding");
  });

  test("cutting an interior range from a padded clip keeps both outer edges and both cut edges exact", async () => {
    const fixture = await loadTimelineFixture(paddedClipSource("2s..8s"), paddedFacts);
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing clip");
    expect(operation.source?.range).toEqual({ start: { num: 1, den: 1 }, end: { num: 9, den: 1 } });

    const result = await lowerApplyAndReload(fixture, { kind: "cutRangeInItem", sequenceId: "main", operationId: operation.id, range: { start: { num: 90, den: 30 }, end: { num: 150, den: 30 } } });
    expect(mainSequence(result.plan).operations.map((candidate) => candidate.source?.range)).toEqual([
      { start: { num: 1, den: 1 }, end: { num: 4, den: 1 } },
      { start: { num: 6, den: 1 }, end: { num: 9, den: 1 } }
    ]);
  });

  test("trimming a padded clip shorter than its padding throws instead of writing an inverted range", async () => {
    const fixture = await loadTimelineFixture(paddedClipSource("2s..4s"), paddedFacts);
    const operation = mainSequence(fixture.plan).operations[0];
    if (!operation) throw new Error("missing clip");

    expect(() =>
      lowerTimelinePatch(fixture.graph, fixture.plan, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "end", frame: 60 })
    ).toThrow("trim end must stay after clip start");
    expect(() =>
      lowerTimelinePatch(fixture.graph, fixture.plan, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "start", frame: 60 })
    ).toThrow("trim start must stay before clip end");
  });

  test("demoting a segment clip keeps its geometry whether the padding dies with segment= or survives on class=", async () => {
    const shorthand = await loadTimelineFixture(paddedSegmentDemotionSource(), paddedFacts, { [transcript]: paddedTranscriptSource });
    const shorthandOperation = mainSequence(shorthand.plan).operations.find((candidate) => candidate.transcript?.segment === "seg");
    if (!shorthandOperation) throw new Error("missing shorthand segment operation");

    const demotedShorthand = await lowerApplyAndReload(shorthand, { kind: "moveItem", sequenceId: "main", operationId: shorthandOperation.id, frame: 30, toTrack: "connected" });
    expect(mainSequence(demotedShorthand.plan).operations.find((candidate) => candidate.track === "connected")?.source?.range).toEqual(shorthandOperation.source?.range);

    const authored = await loadTimelineFixture(paddedAuthoredSegmentDemotionSource(), paddedFacts, { [transcript]: unpaddedTranscriptSource });
    const authoredOperation = mainSequence(authored.plan).operations.find((candidate) => candidate.uid === "mine");
    if (!authoredOperation) throw new Error("missing authored segment operation");

    const demotedAuthored = await lowerApplyAndReload(authored, { kind: "moveItem", sequenceId: "main", operationId: authoredOperation.id, frame: 30, toTrack: "connected" });
    expect(mainSequence(demotedAuthored.plan).operations.find((candidate) => candidate.track === "connected")?.source?.range).toEqual(authoredOperation.source?.range);
  });
});

function storylineRangeOrder(sequence: CompiledSequence): number[] {
  return sequence.operations
    .filter((operation) => operation.track === "storyline" && operation.kind === "clip")
    .map((operation) => operation.source?.range?.start.num ?? -1);
}

function storylineOperationOrder(sequence: CompiledSequence): string[] {
  return sequence.operations
    .filter((operation) => operation.track === "storyline")
    .map((operation) => operation.semanticId ?? operation.uid ?? (operation.kind === "title" ? `title:${operation.text}` : operation.source?.assetId ?? operation.kind));
}

describe("safe authored subtree edits", () => {
  const children = '\n      <Transform x={0.25} />\n      <Style opacity={0.75} />\n    ';
  const source = `<Asset id="a" file="./a.mov" />
<Sequence id="main"><Storyline>
    <Clip ref="a" range="0s..4s" uid="take" id="shot">${children}</Clip>
</Storyline></Sequence>`;

  test("split preserves authored children and assigns a distinct right occurrence", async () => {
    const fixture = await loadTimelineFixture(source);
    const operation = mainSequence(fixture.plan).operations[0]!;
    const result = await lowerApplyAndReload(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 60 });
    expect(result.files[entry]?.split(children)).toHaveLength(3);
    const operations = mainSequence(result.plan).operations;
    expect(operations.map((item) => item.uid)).toEqual(["take", "take_2"]);
    expect(operations.map((item) => item.semanticId)).toEqual(["shot", "shot_2"]);
    expect(operations.map((item) => toNumber(item.duration))).toEqual([2, 2]);
  });

  test("interior cut preserves both surviving child subtrees", async () => {
    const fixture = await loadTimelineFixture(source);
    const operation = mainSequence(fixture.plan).operations[0]!;
    const result = await lowerApplyAndReload(fixture, { kind: "cutRangeInItem", sequenceId: "main", operationId: operation.id, range: { start: { num: 1, den: 1 }, end: { num: 3, den: 1 } } });
    expect(result.files[entry]?.split(children)).toHaveLength(3);
    expect(mainSequence(result.plan).operations.map((item) => item.uid)).toEqual(["take", "take_2"]);
  });

  test("duration splits retain title text and children without duplicating identity", async () => {
    const fixture = await loadTimelineFixture(`<Sequence id="main"><Storyline><Title uid="title" id="intro" duration="4s">Hello${children}</Title></Storyline></Sequence>`, { version: "vml/facts@1", assets: {} });
    const operation = mainSequence(fixture.plan).operations[0]!;
    const result = await lowerApplyAndReload(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 60 });
    expect(result.files[entry]?.split(`Hello${children}`)).toHaveLength(3);
    expect(mainSequence(result.plan).operations.map((item) => item.uid)).toEqual(["title", "title_2"]);
  });
});

describe("rate-aware timeline source boundaries", () => {
  test("split maps local timeline time through the clip speed", async () => {
    const fixture = await loadTimelineFixture(storylineClipSource(["0s..4s"]).replace('range="0s..4s"', 'range="0s..4s" playback="fast"'));
    const operation = mainSequence(fixture.plan).operations[0]!;
    expect(toNumber(operation.duration)).toBe(2);
    const result = await lowerApplyAndReload(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 30 });
    expect(mainSequence(result.plan).operations.map((item) => item.source?.range)).toEqual([
      { start: { num: 0, den: 1 }, end: { num: 2, den: 1 } },
      { start: { num: 2, den: 1 }, end: { num: 4, den: 1 } }
    ]);
  });

  test("trim maps the dragged boundary through clip speed", async () => {
    const fixture = await loadTimelineFixture(storylineClipSource(["0s..4s"]).replace('range="0s..4s"', 'range="0s..4s" playback="fast"'));
    const operation = mainSequence(fixture.plan).operations[0]!;
    const result = await lowerApplyAndReload(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "end", frame: 30 });
    expect(toNumber(mainSequence(result.plan).operations[0]!.duration)).toBe(1);
    expect(result.files[entry]).toContain('range="0s..2s"');
  });
});

test("rate-aware interior cut retains the correct source spans", async () => {
  const fixture = await loadTimelineFixture(storylineClipSource(["0s..4s"]).replace('range="0s..4s"', 'range="0s..4s" playback="fast"'));
  const operation = mainSequence(fixture.plan).operations[0]!;
  const result = await lowerApplyAndReload(fixture, { kind: "cutRangeInItem", sequenceId: "main", operationId: operation.id, range: { start: { num: 1, den: 2 }, end: { num: 3, den: 2 } } });
  expect(mainSequence(result.plan).operations.map((item) => item.source?.range)).toEqual([
    { start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
    { start: { num: 3, den: 1 }, end: { num: 4, den: 1 } }
  ]);
});

test("split audio bed retains its sequence anchor and places the right span after the left", async () => {
  const fixture = await loadTimelineFixture(`<Asset id="a" file="./a.wav" />
<Sequence id="main"><Storyline><Gap duration="4s" /></Storyline><Audio ref="a" role="music" range="0s..4s" /></Sequence>`);
  const operation = mainSequence(fixture.plan).operations.find((item) => item.kind === "audio")!;
  const result = await lowerApplyAndReload(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 60 });
  const tracks = mainSequence(result.plan).operations.filter((item) => item.kind === "audio");
  expect(tracks.map((item) => toNumber(item.start))).toEqual([0, 2]);
  expect(tracks.map((item) => toNumber(item.duration))).toEqual([2, 2]);
  expect(result.files[entry]).not.toContain(' on=');
});

describe("animation-preserving source slices", () => {
  const animatedTitle = `<Sequence id="main"><Storyline><Title duration="4s">Hello
<Transform x={0.25} />
<Animate property="opacity"><Keyframe at="start" value={0} /><Keyframe at="end" value={1} easing="easeIn" /></Animate>
</Title></Storyline></Sequence>`;

  test("split resolves symbolic endpoints before rebasing right local animation", async () => {
    const fixture = await loadTimelineFixture(animatedTitle, { version: "vml/facts@1", assets: {} });
    const operation = mainSequence(fixture.plan).operations[0]!;
    const result = await lowerApplyAndReload(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 60 });
    const operations = mainSequence(result.plan).operations;
    expect(operations[0]?.animations?.[0]?.keys.at(-1)?.value).toBeCloseTo(0.125);
    expect(operations[1]?.animations?.[0]?.keys[0]?.value).toBeCloseTo(0.125);
    expect(result.files[entry]).toContain('controls=');
    expect(result.files[entry]?.split('<Transform x={0.25} />')).toHaveLength(3);
    for (let frame = 0; frame <= 60; frame += 10) {
      const original = evaluateAnimations(operation.animations, frame + 60, 120, fixture.plan.profile);
      const sliced = evaluateAnimations(operations[1]?.animations, frame, 60, fixture.plan.profile);
      expect(sliced.opacity).toBeCloseTo(Number(original.opacity), 8);
    }
  });

  test("start trim preserves the original animation trajectory", async () => {
    const fixture = await loadTimelineFixture(animatedTitle, { version: "vml/facts@1", assets: {} });
    const operation = mainSequence(fixture.plan).operations[0]!;
    const result = await lowerApplyAndReload(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "start", frame: 60 });
    const keys = mainSequence(result.plan).operations[0]?.animations?.[0]?.keys;
    expect(keys?.[0]?.value).toBeCloseTo(0.125);
    expect(keys?.at(-1)?.value).toBe(1);
    expect(result.files[entry]).toContain('<Transform x={0.25} />');
  });
});

test("cut preserves the two surviving portions of a clip's local easing curve", async () => {
  const fixture = await loadTimelineFixture(`<Asset id="a" file="./a.mov" />
<Sequence id="main"><Storyline><Clip ref="a" range="0s..4s">
<Animate property="opacity"><Keyframe at="start" value={0} /><Keyframe at="end" value={1} easing="easeIn" /></Animate>
</Clip></Storyline></Sequence>`);
  const operation = mainSequence(fixture.plan).operations[0]!;
  const result = await lowerApplyAndReload(fixture, { kind: "cutRangeInItem", sequenceId: "main", operationId: operation.id, range: { start: { num: 1, den: 1 }, end: { num: 3, den: 1 } } });
  const [left, right] = mainSequence(result.plan).operations;
  for (let frame = 0; frame <= 30; frame += 5) {
    expect(evaluateAnimations(left?.animations, frame, 30, fixture.plan.profile).opacity).toBeCloseTo(Number(evaluateAnimations(operation.animations, frame, 120, fixture.plan.profile).opacity), 8);
    expect(evaluateAnimations(right?.animations, frame, 30, fixture.plan.profile).opacity).toBeCloseTo(Number(evaluateAnimations(operation.animations, frame + 90, 120, fixture.plan.profile).opacity), 8);
  }
});

test("split preserves source-domain animation authoring verbatim", async () => {
  const animation = '<Animate property="opacity" domain="source"><Keyframe at="0s" value={0} /><Keyframe at="4s" value={1} /></Animate>';
  const fixture = await loadTimelineFixture(`<Asset id="a" file="./a.mov" /><Sequence id="main"><Storyline><Clip ref="a" range="0s..4s">${animation}</Clip></Storyline></Sequence>`);
  const operation = mainSequence(fixture.plan).operations[0]!;
  const result = await lowerApplyAndReload(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 60 });
  expect(result.files[entry]?.split(animation)).toHaveLength(3);
});

test("extending an animated trim holds the old endpoint instead of stretching its curve", async () => {
  const fixture = await loadTimelineFixture(`<Asset id="a" file="./a.mov" />
<Sequence id="main"><Storyline><Clip ref="a" range="0s..4s"><Animate property="opacity"><Keyframe at="start" value={0} /><Keyframe at="end" value={1} /></Animate></Clip></Storyline></Sequence>`);
  const operation = mainSequence(fixture.plan).operations[0]!;
  const result = await lowerApplyAndReload(fixture, { kind: "trimItem", sequenceId: "main", operationId: operation.id, edge: "end", frame: 150 });
  const trimmed = mainSequence(result.plan).operations[0]!;
  expect(evaluateAnimations(trimmed.animations, 60, 150, fixture.plan.profile).opacity).toBeCloseTo(0.5);
  expect(evaluateAnimations(trimmed.animations, 135, 150, fixture.plan.profile).opacity).toBe(1);
});

test.each([
  'easing="easeInOut"',
  'controls={{"time":[0.3333333333333333,0.6666666666666666],"values":[1,-1]}}'
])("authored %s survives split, source save, and recompilation", async (curve) => {
  const lastValue = curve.startsWith("controls") ? 0 : 1;
  const fixture = await loadTimelineFixture(`<Sequence id="main"><Storyline><Title duration="4s">Curve<Animate property="opacity"><Keyframe at="start" value={0} /><Keyframe at="end" value={${lastValue}} ${curve} /></Animate></Title></Storyline></Sequence>`, { version: "vml/facts@1", assets: {} });
  const original = mainSequence(fixture.plan).operations[0]!;
  const result = await lowerApplyAndReload(fixture, { kind: "splitItem", sequenceId: "main", operationId: original.id, frame: 60 });
  const [left, right] = mainSequence(result.plan).operations;
  for (let frame = 0; frame <= 60; frame += 4) {
    expect(evaluateAnimations(left?.animations, frame, 60, fixture.plan.profile).opacity).toBeCloseTo(Number(evaluateAnimations(original.animations, frame, 120, fixture.plan.profile).opacity), 8);
    expect(evaluateAnimations(right?.animations, frame, 60, fixture.plan.profile).opacity).toBeCloseTo(Number(evaluateAnimations(original.animations, frame + 60, 120, fixture.plan.profile).opacity), 8);
  }
});

test("subtree serialization finds the tag boundary after expressions containing greater-than text", async () => {
  const fixture = await loadTimelineFixture('<Sequence id="main"><Storyline><Component name="Title" props={{"label":"A > B"}} duration="4s"><Transform x={0.25} /></Component></Storyline></Sequence>', { version: "vml/facts@1", assets: {} });
  const operation = mainSequence(fixture.plan).operations[0]!;
  const result = await lowerApplyAndReload(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 60 });
  expect(result.files[entry]?.split('props={{"label":"A > B"}}')).toHaveLength(3);
  expect(mainSequence(result.plan).operations.map((item) => toNumber(item.duration))).toEqual([2, 2]);
});


test("off-grid clip split preserves source samples and owning sequence clock", async () => {
  const fixture = await loadTimelineFixture(`<Asset id="a" file="./a.mov"/><Sequence id="main" fps="30"><Storyline><Gap duration="4.005s"/><Clip ref="a" range="0s..1s"><Animate property="opacity" domain="sequence"><Keyframe at="0s" value={0}/><Keyframe at="10s" value={1}/></Animate></Clip></Storyline></Sequence>`, { version: "vml/facts@1", assets: { a: { duration: "2s", videoStreams: [{ index: 0, frameRate: { num: 60, den: 1 } }] } } });
  const operation = mainSequence(fixture.plan).operations.find((op) => op.kind === "clip")!;
  const split = await lowerApplyAndReload(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 137 });
  const graph = toRenderGraph(fixture.plan), after = toRenderGraph(split.plan);
  const before = graph.layers.find((layer) => layer.kind === "video")!;
  const right = after.layers.filter((layer) => layer.kind === "video")[1]!;
  const sample = (layer: typeof before, frame: number) => sourceAt(layer.media!.timeMap!, projectedLayerLocalTime(layer, rational(frame - layer.timeline.startFrame, 30), graph.profile!));
  expect(sample(before, 137)).toEqual(sample(right, 137));
  expect(toNumber(sample(before, 137))).toBeCloseTo(137 / 30 - 4.005, 12);
  for (const layer of [before, right]) {
    const elapsed = projectedLayerLocalTime(layer, rational(137 - layer.timeline.startFrame, 30), graph.profile!);
    expect(layerAnimationContext(layer, elapsed, graph.profile!).context.sequence).toEqual(rational(137, 30));
  }
});


test("splitting at the first off-grid visual sample does not overlap an unsampled left span", async () => {
  const fixture = await loadTimelineFixture(`<Asset id="a" file="a.mov"/><Sequence id="main" fps="30"><Storyline><Gap duration="4.005s"/><Clip ref="a" range="0s..1s"/></Storyline></Sequence>`);
  const operation = mainSequence(fixture.plan).operations.find((op) => op.kind === "clip")!;
  const split = await lowerApplyAndReload(fixture, { kind: "splitItem", sequenceId: "main", operationId: operation.id, frame: 121 });
  const video = toRenderGraph(split.plan).layers.filter((layer) => layer.kind === "video");
  expect(video).toHaveLength(1);
  expect(video[0]?.timeline.startFrame).toBe(121);
  expect(mainSequence(split.plan).operations.filter((op) => op.kind === "clip")).toHaveLength(2);
});

describe("trimming the start of a drawing of several pictures", () => {
  const ink = (frames: number) => `<Drawing size="1080x1920">${'<Frame hold={0.5}><Stroke color="#ff3b30" width={18} points="100,200 100,900"/></Frame>'.repeat(frames)}</Drawing>\n`;
  const drawing = (attributes: string, frames = 3) => loadTimelineFixture(
    `<Asset id="a" file="./a.mov" />\n<Sequence id="main" fps={30}>\n<Storyline><Clip id="clip" ref="a" range="0s..5s" /></Storyline>\n<Component uid="d" name="Drawing" src="drawings/d.vml" on="clip" ${attributes} />\n</Sequence>\n`,
    defaultFacts(), { [projectFile(root, "drawings/d.vml")]: ink(frames) }
  );
  const trimmed = (fixture: Fixture, frame: number, edge: "start" | "end" = "start") => {
    const operationId = mainSequence(fixture.plan).operations.find(({ uid }) => uid === "d")!.id;
    return /<Component .*\/>/.exec(lowerAndApply(fixture, { kind: "trimItem", sequenceId: "main", operationId, edge, frame }).text)![0];
  };

  test("adds what is trimmed away to what is over already, and takes it off again", async () => {
    const line = (attributes: string) => `<Component uid="d" name="Drawing" src="drawings/d.vml" on="clip" ${attributes} />`;
    expect(trimmed(await drawing('offset="0.5s" duration="1.5s"'), 25)).toBe(line('offset="5/6s" duration="7/6s" from="0.333333333333"'));
    expect(trimmed(await drawing('offset="5/6s" duration="7/6s" from="0.333333333333"'), 30)).toBe(line('offset="1s" duration="1s" from="0.5"'));
    expect(trimmed(await drawing('offset="5/6s" duration="7/6s" from="0.333333333333"'), 15)).toBe(line('offset="0.5s" duration="1.5s"'));
    expect(trimmed(await drawing('offset="0.5s" duration="1.5s"'), 40, "end")).not.toContain("from=");
  });

  test("goes no further out than its first picture, but for a start between two video frames", async () => {
    const early = drawing('offset="0.5s" duration="1.5s"').then((fixture) => trimmed(fixture, 14));
    await expect(early).rejects.toThrow("starts with its first picture");
    await expect(drawing('offset="1s" duration="1s" from="0.5"').then((fixture) => trimmed(fixture, 14))).rejects.toThrow("starts with its first picture");
    // 15.4 frames in.
    expect(trimmed(await drawing('offset="77/150s" duration="1.5s"'), 15)).not.toContain("from=");
  });

  test("leaves one that holds a single picture as it was", async () => {
    expect(trimmed(await drawing('offset="1s" duration="1s" draw={1} from="0.5"', 1), 40)).toContain('from="0.5"');
    expect(trimmed(await drawing('offset="1s" duration="1s" draw={1}', 1), 14)).not.toContain("from=");
  });
});
