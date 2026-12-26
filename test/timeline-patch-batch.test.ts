import { describe, expect, it } from 'vitest';
import { applySourcePatches, compile, hostFactsSchema, loadProject, lowerTimelinePatch, toNumber, toRenderGraph, type TimelinePatch } from '../src/index.js';
import { memoryHost } from './helpers.js';

const entry = '/project/main.vml';
const source = `<Asset id="a" file="./a.mov" />
<Sequence id="main"><Storyline>
<Clip ref="a" id="one" uid="one" range="0s..2s" />
<Clip ref="a" id="two" uid="two" range="2s..4s" />
<Clip ref="a" id="three" uid="three" range="0s..2s" />
</Storyline>
<Clip ref="a" on="one" uid="overlay" range="0s..1s" offset="0.5s" />
<Audio role="music" ref="a" on="one" uid="music" range="0s..1s" offset="0.8s" />
</Sequence>`;
async function fixture(text = source) {
  const graph = await loadProject(entry, memoryHost({ [entry]: text }, '/project'));
  const plan = compile(graph, hostFactsSchema.parse({ version: 'vml/facts@1', assets: { a: { duration: '5s', audio: true } } }));
  return { graph, plan, operations: plan.sequences[0]!.operations };
}
async function edit(patch: (operations: Awaited<ReturnType<typeof fixture>>['operations']) => TimelinePatch) {
  const before = await fixture();
  const result = applySourcePatches(before.graph, lowerTimelinePatch(before.graph, before.plan, patch(before.operations)));
  expect(result.diagnostics).toEqual([]);
  const text = result.files[entry] ?? source;
  const after = await fixture(text);
  expect(after.graph.diagnostics).toEqual([]);
  return { ...after, text };
}
const ids = (operations: Awaited<ReturnType<typeof fixture>>['operations'], uids: string[]) => operations.filter((operation) => uids.includes(operation.uid ?? '')).map((operation) => operation.id);

describe('batch timeline patches', () => {
  it('gives a paragraph still to film its uid, and nothing else for it', async () => {
    const story = (uid: string) => `<Asset id="a" file="./a.mov" /><Sequence id="main"><Storyline>
<Clip ref="a" uid="one" range="0s..2s" /><Draft${uid} block="p" duration="3s" text={"What I will say"} /><Clip ref="a" uid="two" range="2s..4s" />
</Storyline></Sequence>`;
    const [named, unnamed] = [await fixture(story(' uid="said"')), await fixture(story(' '.repeat(11)))];
    expect(named.operations[1]).toMatchObject({ kind: 'draft', uid: 'said', origin: { uid: 'said', id: 'p' } });
    expect(unnamed.operations[1]).not.toHaveProperty('uid');
    // The hashes tell two sources apart; all that is played is the same.
    const plain = (made: object) => JSON.parse(JSON.stringify(made, (key, value) =>
      key.endsWith('Hash') || value === 'said' ? undefined : value));
    expect(plain(named.plan)).toEqual(plain(unnamed.plan));
    expect(plain(toRenderGraph(named.plan))).toEqual(plain(toRenderGraph(unnamed.plan)));
  });
  it('deletes every selected occurrence and hook attachments without overlapping removals', async () => {
    const after = await edit((operations) => ({ kind: 'deleteItems', sequenceId: 'main', operationIds: ids(operations, ['one', 'two', 'overlay', 'music']) }));
    expect(after.operations.filter((operation) => operation.track === 'storyline').map((operation) => operation.uid)).toEqual(['three']);
    expect(after.text).not.toContain('on="one"');
  });
  it('splits all intersected selected items and leaves boundary items alone', async () => {
    const after = await edit((operations) => ({ kind: 'splitItems', sequenceId: 'main', operationIds: ids(operations, ['one', 'two', 'overlay', 'music']), frame: 30 }));
    expect(after.text).toContain('uid="one_2"');
    expect(after.text).toContain('uid="overlay_2"');
    expect(after.text).toContain('uid="music_2"');
    expect(after.text).not.toContain('uid="two_2"');
  });
  it('duplicates after originals with new identities and the same connected anchors', async () => {
    const after = await edit((operations) => ({ kind: 'duplicateItems', sequenceId: 'main', operationIds: ids(operations, ['one', 'two', 'overlay', 'music']) }));
    expect(after.operations.filter((operation) => operation.track === 'storyline').map((operation) => operation.uid)).toEqual(['one', 'one_2', 'two', 'two_2', 'three']);
    for (const uid of ['overlay', 'music']) {
      const original = after.operations.find((operation) => operation.uid === uid)!;
      const copy = after.operations.find((operation) => operation.uid === `${uid}_2`)!;
      expect(copy.anchorHook).toBe(original.anchorHook);
      expect(toNumber(copy.start)).toBeCloseTo(toNumber(original.start) + toNumber(original.duration));
    }
  });
  it('moves connected selections by a shared clamped delta and reanchors', async () => {
    const after = await edit((operations) => ({ kind: 'moveItems', sequenceId: 'main', operationIds: ids(operations, ['one', 'overlay', 'music']), deltaFrames: 60 }));
    expect(toNumber(after.operations.find((operation) => operation.uid === 'overlay')!.start)).toBe(2.5);
    expect(toNumber(after.operations.find((operation) => operation.uid === 'music')!.start)).toBe(2.8);
    expect(after.operations.find((operation) => operation.uid === 'overlay')!.anchorHook).toBe('two');
  });
  it('reorders contiguous storyline items as a block', async () => {
    const after = await edit((operations) => ({ kind: 'moveItems', sequenceId: 'main', operationIds: ids(operations, ['one', 'two']), deltaFrames: 0, beforeOperationId: null }));
    expect(after.operations.filter((operation) => operation.track === 'storyline').map((operation) => operation.uid)).toEqual(['three', 'one', 'two']);
  });
  it('rejects noncontiguous storyline groups', async () => {
    const before = await fixture();
    expect(() => lowerTimelinePatch(before.graph, before.plan, { kind: 'moveItems', sequenceId: 'main', operationIds: ids(before.operations, ['one', 'three']), deltaFrames: 0, beforeOperationId: null })).toThrow('contiguous');
  });
});

it.each(['deleteItems', 'splitItems', 'duplicateItems', 'moveItems'] as const)('deduplicates linked picture/audio targets for %s', async (kind) => {
  const text = `<Asset id="a" file="a.mov"/><Asset id="sound" file="sound.wav"/>
<Multicam id="interview" sync="manual" audio="sound"><Angle id="a" ref="a"/><Angle id="sound" ref="sound"/></Multicam>
<Sequence id="main"><Storyline><Clip ref="interview" range="0s..2s" uid="choice"/><Gap duration="1s" uid="gap"/></Storyline></Sequence>`;
  const before = await fixture(text);
  const operations = before.operations.filter((operation) => operation.linkId);
  expect(operations).toHaveLength(2);
  const common = { sequenceId: 'main', operationIds: operations.map((operation) => operation.id) };
  const patch = kind === 'splitItems' ? { ...common, kind, frame: 30 }
    : kind === 'moveItems' ? { ...common, kind, deltaFrames: 0, beforeOperationId: null }
    : { ...common, kind };
  const result = applySourcePatches(before.graph, lowerTimelinePatch(before.graph, before.plan, patch));
  expect(result.diagnostics).toEqual([]);
  const after = await fixture(result.files[entry]);
  const expected = kind === 'deleteItems' ? 0 : kind === 'moveItems' ? 1 : 2;
  expect(after.operations.filter((operation) => operation.kind === 'clip')).toHaveLength(expected);
  expect(after.operations.filter((operation) => operation.kind === 'audio')).toHaveLength(expected);
  if (kind === 'moveItems') expect(toNumber(after.operations.find((operation) => operation.kind === 'clip')!.start)).toBe(1);
});

it.each(['deleteItems', 'splitItems', 'duplicateItems', 'moveItems'] as const)('batches multiple occurrences in the same transcript shorthand for %s', async (kind) => {
  const text = `import T from "./transcript.vmlt"
<Asset id="a" file="a.mov" transcript="./transcript.vmlt"/>
<Sequence id="main"><Storyline><Transcript ref={T}/><Gap duration="1s" uid="tail"/></Storyline></Sequence>`;
  const files = { [entry]: text, '/project/transcript.vmlt': '<Segment id="one">one</Segment><Segment id="two">two</Segment>' };
  const facts = { assets: { a: { duration: '5s' } }, transcripts: { transcript: { words: [
    { text: 'one', start: { num: 0, den: 1 }, end: { num: 2, den: 1 } },
    { text: 'two', start: { num: 2, den: 1 }, end: { num: 4, den: 1 } }
  ] } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const clips = plan.sequences[0]!.operations.filter((operation) => operation.kind === 'clip');
  const common = { sequenceId: 'main', operationIds: clips.map((operation) => operation.id) };
  const patch = kind === 'splitItems' ? { ...common, kind, frame: 30 }
    : kind === 'moveItems' ? { ...common, kind, deltaFrames: 0, beforeOperationId: null }
    : { ...common, kind };
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, patch));
  expect(result.diagnostics).toEqual([]);
  const afterGraph = await loadProject(entry, memoryHost({ ...files, ...result.files }));
  const after = compile(afterGraph, facts).sequences[0]!.operations;
  expect(after.filter((operation) => operation.kind === 'clip')).toHaveLength(kind === 'deleteItems' ? 0 : kind === 'splitItems' ? 3 : kind === 'duplicateItems' ? 4 : 2);
  if (kind === 'moveItems') expect(after[0]!.kind).toBe('gap');
  expect(result.files['/project/transcript.vmlt']).toBeUndefined();
});
