import { describe, expect, it } from 'vitest';
import { check, compile, hostFactsSchema, loadProject, setMarkupAttributes, standaloneItemMarkup, toRenderGraph } from '../src/index.js';
import { memoryHost } from './helpers.js';

const entry = '/project/main.vml';
const words = ['hello', 'there', 'and', 'the', 'rest'];
const facts = {
  version: 'vml/facts@1',
  assets: { take: { duration: '8s', audio: true, hasVideo: true, hasAudio: true } },
  transcripts: { take: { words: words.map((text, index) => ({ text, start: { num: index, den: 1 }, end: { num: index + 1, den: 1 } })) } },
};

async function compiled(files: Record<string, string>) {
  const graph = await loadProject(entry, memoryHost(files));
  expect(graph.diagnostics).toEqual([]);
  const parsed = hostFactsSchema.parse(facts);
  expect(check(graph, parsed).filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
  const plan = compile(graph, parsed);
  return { graph, plan };
}

// What the item with `uid` plays and looks like, without who it is or where its source is written.
function resolved(plan: Awaited<ReturnType<typeof compiled>>['plan'], uid: string) {
  const operation = plan.sequences[0]!.operations.find((candidate) => candidate.uid === uid)!;
  const strip = (value: unknown): unknown => Array.isArray(value) ? value.map(strip)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)
      .filter(([key]) => !['id', 'sourceOperationId', 'sourceMap', 'origin'].includes(key)).map(([key, item]) => [key, strip(item)]))
    : value;
  return strip(toRenderGraph(plan).layers.filter((layer) => layer.sourceOperationId === operation.id));
}

// The item `uid` copied from `files` and pasted alone into a project that has only its footage.
async function pastedElsewhere(files: Record<string, string>, uid: string) {
  const { graph, plan } = await compiled(files);
  const operation = plan.sequences[0]!.operations.find((candidate) => candidate.uid === uid)!;
  const { portable } = standaloneItemMarkup(graph, plan, 'main', operation.id);
  const destination = await compiled({ [entry]: `<Asset id="take" file="./take.mp4"/><Sequence id="main"><Storyline>
${setMarkupAttributes(portable, [['uid', 'pasted']])}
</Storyline></Sequence>` });
  return { portable, original: resolved(plan, uid), pasted: resolved(destination.plan, 'pasted') };
}

const segmented = (segment: string, clip: string) => ({
  [entry]: `import Take from "./take.vmlt"
<Asset id="take" file="./take.mp4" transcript="./take.vmlt"/>
<Sequence id="main"><Storyline>
${clip}
</Storyline></Sequence>`,
  '/project/take.vmlt': `${segment} and the rest`,
});

const look = `<Segment id="hello" class="enter-fade p-0.5" opacity={0.5} edit="warmer">
  <Transform scale={1.2} x={40} />
  <Effects><Blur radius={4} /></Effects>
  <Animate property="y"><Keyframe at="0s" value={0} /><Keyframe at="1s" value={20} /></Animate>
  hello there
</Segment>`;

describe('a copied item placed in another project', () => {
  it('plays a segment clip by range with the presentation and classes it takes from its segment', async () => {
    const { portable, original, pasted } = await pastedElsewhere(segmented(look, '<Clip ref="take" segment="hello" uid="one" class="exit-fade" />'), 'one');
    expect(portable).not.toMatch(/segment=/);
    expect(pasted).toEqual(original);
  });

  it('keeps what the clip sets over its segment, and takes the rest from the segment', async () => {
    const clip = `<Clip ref="take" segment="hello" uid="one">
  <Transform rotation={5} />
  <Effects><Color exposure={0.3} /></Effects>
</Clip>`;
    const { pasted, original } = await pastedElsewhere(segmented(look, clip), 'one');
    expect(pasted).toEqual(original);
  });

  it('plays a line of a transcript shorthand by range with its segment presentation', async () => {
    const files = segmented(look, '<Transcript ref={Take} />');
    const { pasted, original } = await pastedElsewhere(files, 'ln_hello');
    expect(pasted).toEqual(original);
  });

  it('stays switched off when its segment switches it off', async () => {
    const { portable } = await pastedElsewhere(segmented('<Segment id="hello" enabled={false}>hello there</Segment>', '<Clip ref="take" segment="hello" uid="one" />'), 'one');
    expect(portable).toMatch(/enabled=\{false\}/);
  });

  // Padding stops at the footage's start and end, so a short moment there plays less than twice its padding wider.
  it.each(['2s..5s', '0s..0.2s', '7.8s..8s'])('plays a clip of a moment by the range the moment names (%s)', async (range) => {
    const files = { [entry]: `<Asset id="take" file="./take.mp4"><Moment id="intro" range="${range}" /></Asset>
<Sequence id="main"><Storyline><Clip ref="take" moment="intro" uid="one" class="p-0.5" /></Storyline></Sequence>` };
    const { portable, original, pasted } = await pastedElsewhere(files, 'one');
    expect(portable).not.toMatch(/moment=/);
    expect(pasted).toEqual(original);
  });
});

describe('a copied connected item that took its length from what it hung on', () => {
  const files = { [entry]: `<Asset id="take" file="./take.mp4"/>
<Sequence id="main">
  <Storyline>
    <Clip ref="take" id="short" range="0s..2s" />
    <Clip ref="take" id="long" range="2s..7s" />
  </Storyline>
  <Title uid="title" on="short" offset="0.5s">two systems</Title>
  <Clip ref="take" uid="broll" on="short" class="p-0.25" />
</Sequence>` };

  // `files` with `markup` hung on the longer storyline clip, and the length the item takes there.
  async function pastedOverLong(source: Record<string, string>, markup: string) {
    const placed = setMarkupAttributes(markup, [['uid', 'pasted'], ['on', 'long']]);
    const { plan } = await compiled({ [entry]: source[entry]!.replace('</Sequence>', `  ${placed}\n</Sequence>`) });
    return plan.sequences[0]!.operations.find((candidate) => candidate.uid === 'pasted')!.duration;
  }

  // Footage hung on a clip plays from its start as long as that clip, unpadded, even on a clip shorter than its padding.
  it.each(['p-0.5', 'p-0.5 remove-background'])('keeps the stretch footage with class "%s" played over a short clip', async (className) => {
    const source = { [entry]: `<Asset id="take" file="./take.mp4"/>
<Sequence id="main">
  <Storyline><Clip ref="take" id="blip" range="0s..0.2s" /><Clip ref="take" id="long" range="2s..7s" /></Storyline>
  <Clip ref="take" uid="tiny" on="blip" class="${className}" />
</Sequence>` };
    const { graph, plan } = await compiled(source);
    const operation = plan.sequences[0]!.operations.find((candidate) => candidate.uid === 'tiny')!;
    const { markup, portable } = standaloneItemMarkup(graph, plan, 'main', operation.id);
    expect(markup).toContain('range="0s..0.2s"');
    expect(markup).not.toMatch(/p-0\.5/);
    expect(markup.includes('remove-background')).toBe(className.includes('remove-background'));
    expect(await pastedOverLong(source, markup)).toEqual(operation.duration);
    expect(await pastedOverLong(source, portable)).toEqual(operation.duration);
  });

  it('keeps the length of an adjustment that lasts to the end of its sequence, pasted over a shorter clip', async () => {
    const source = { [entry]: files[entry]!.replace('</Sequence>', '  <Adjustment uid="grade"><Effects><Color exposure={1}/></Effects></Adjustment>\n</Sequence>') };
    const { graph, plan } = await compiled(source);
    const operation = plan.sequences[0]!.operations.find((candidate) => candidate.uid === 'grade')!;
    const { markup, portable } = standaloneItemMarkup(graph, plan, 'main', operation.id);
    expect(await pastedOverLong(files, markup)).toEqual(operation.duration);
    expect(await pastedOverLong(files, portable)).toEqual(operation.duration);
  });

  it.each(['title', 'broll'])('keeps the length of %s pasted over a longer clip, here and in another project', async (uid) => {
    const { graph, plan } = await compiled(files);
    const operation = plan.sequences[0]!.operations.find((candidate) => candidate.uid === uid)!;
    expect(operation.durationFromAnchor).toBe(true);
    const { markup, portable } = standaloneItemMarkup(graph, plan, 'main', operation.id);
    expect(await pastedOverLong(files, markup)).toEqual(operation.duration);
    const elsewhere = { [entry]: `<Asset id="take" file="./take.mp4"/>
<Sequence id="main"><Storyline><Clip ref="take" id="long" range="1s..8s" /></Storyline>
</Sequence>` };
    expect(await pastedOverLong(elsewhere, portable)).toEqual(operation.duration);
  });
});

describe('a copied music bed that played to the end of its sequence', () => {
  it('keeps the seconds it played when pasted on a hook, here and in another project', async () => {
    const files = { [entry]: `<Asset id="take" file="./take.mp4"/>
<Sequence id="main">
  <Storyline><Clip ref="take" id="short" range="0s..2s" /><Clip ref="take" id="long" range="2s..5s" /></Storyline>
  <Audio ref="take" role="bed" uid="bed" offset="1s" />
</Sequence>` };
    const { graph, plan } = await compiled(files);
    const operation = plan.sequences[0]!.operations.find((candidate) => candidate.uid === 'bed')!;
    expect(operation.duration).toEqual({ num: 4, den: 1 });
    const { markup, portable } = standaloneItemMarkup(graph, plan, 'main', operation.id);
    for (const [destination, copied] of [[files[entry]!, markup], [`<Asset id="take" file="./take.mp4"/>
<Sequence id="main"><Storyline><Clip ref="take" id="short" range="1s..8s" /></Storyline>
</Sequence>`, portable]] as const) {
      const placed = setMarkupAttributes(copied, [['uid', 'pasted'], ['on', 'short']]);
      const pasted = (await compiled({ [entry]: destination.replace('</Sequence>', `  ${placed}\n</Sequence>`) }))
        .plan.sequences[0]!.operations.find((candidate) => candidate.uid === 'pasted')!;
      expect(pasted.duration).toEqual(operation.duration);
      expect(pasted.media?.audio).toEqual(operation.media?.audio);
    }
  });
});

describe('a copied item timed in frames, placed in a project at another frame rate', () => {
  const files = { [entry]: `<Asset id="take" file="./take.mp4"/>
<Sequence id="main" fps="30"><Storyline>
  <Clip ref="take" uid="clip" range="30f..90f">
    <Animate property="y"><Keyframe at="15f" value={0} /><Keyframe at="45f" value={20} /></Animate>
  </Clip>
  <Title uid="title" duration="45f">two systems</Title>
</Storyline></Sequence>` };

  it.each(['clip', 'title'])('plays %s for the same seconds of the same footage, and keeps its frame timing here', async (uid) => {
    const { graph, plan } = await compiled(files);
    const operation = plan.sequences[0]!.operations.find((candidate) => candidate.uid === uid)!;
    const { markup, portable } = standaloneItemMarkup(graph, plan, 'main', operation.id);
    expect(markup).toMatch(/\d+f"/);
    expect(portable).not.toMatch(/\d+f"/);
    const destination = await compiled({ [entry]: `<Asset id="take" file="./take.mp4"/><Sequence id="main" fps="24"><Storyline>
${setMarkupAttributes(portable, [['uid', 'pasted']])}
</Storyline></Sequence>` });
    const pasted = destination.plan.sequences[0]!.operations.find((candidate) => candidate.uid === 'pasted')!;
    expect(pasted.duration).toEqual(operation.duration);
    expect(pasted.source?.range).toEqual(operation.source?.range);
    // 15f and 45f at 30 fps.
    if (uid === 'clip') expect(pasted.animations?.[0]?.keys.map((key) => key.at)).toEqual([{ num: 1, den: 2 }, { num: 3, den: 2 }]);
  });

  it('leaves a name written like a frame count as it is', async () => {
    const { graph, plan } = await compiled({ [entry]: `<Asset id="take" file="./take.mp4"/>
<Sequence id="main" fps="30"><Bus id="30f"/><Storyline><Clip ref="take" uid="clip" range="30f..90f" bus="30f" /></Storyline></Sequence>` });
    const operation = plan.sequences[0]!.operations.find((candidate) => candidate.uid === 'clip')!;
    const { portable } = standaloneItemMarkup(graph, plan, 'main', operation.id);
    expect(portable).toContain('bus="30f"');
    expect(portable).toContain('range="1s..3s"');
  });
});
