import { expect, test } from "vitest";
import { AUDIO_DUCK_GAIN, compile, loadProject, rational, toRenderGraph, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const main = projectFile(root, "main.vml");
const facts: HostFacts = { assets: { cam: { duration: "20s", hasAudio: true, hasVideo: true }, music: { duration: "60s", hasAudio: true } } };

const cut = ({ voice = "", buses = "" } = {}) => `<Asset id="cam" file="./cam.mp4">${voice}</Asset>
<Asset id="music" file="./music.wav" />
<Sequence id="main" size="1920x1080" fps="30">${buses}<Storyline><Clip ref="cam" range="0s..4s" /></Storyline><Audio role="bed" ref="music" /></Sequence>`;
async function build(source: string, files: Record<string, string> = {}) {
  const project = await loadProject(main, memoryHost({ [main]: source, ...files }, root));
  const plan = compile(project, facts);
  return { graph: toRenderGraph(plan) };
}
const messages = async (source: string) => {
  try { await build(source); return ""; }
  catch (cause) { return cause instanceof Error ? cause.message : String(cause); }
};

test("a recording's voice goes through its processors on every clip of it, and on nothing else", async () => {
  const { graph } = await build(cut({ voice: '<EQ lowCut={78} bands={[["lowShelf",190,-2.5],["bell",420,-3,1.4],["bell",3200,2.5]]} /><DeEsser max={6} /><Compressor threshold={-18} ratio={3} attack="12ms" makeup={5} />' }));
  const sounds = graph.layers.filter((layer) => layer.kind === "audio");
  expect(sounds.find((layer) => layer.media?.assetId === "cam")?.mix?.processors).toEqual({
    eq: { lowCut: 78, bands: [{ kind: "lowShelf", frequency: 190, gain: -2.5, q: Math.SQRT1_2 }, { kind: "bell", frequency: 420, gain: -3, q: 1.4 }, { kind: "bell", frequency: 3200, gain: 2.5, q: 1 }] },
    deEsser: { frequency: 6500, max: 6 },
    compressor: { threshold: -18, ratio: 3, attack: 0.012, release: 0.12, makeup: 5 }
  });
  expect(sounds.find((layer) => layer.media?.assetId === "music")?.mix?.processors).toBeUndefined();
});

test("a bus follows speech with the numbers written on it, and keeps the placement rule without them", async () => {
  const duckOf = async (attributes: string) => (await build(cut({ buses: `<Bus id="music" under="dialogue" ${attributes} />` }))).graph.audioGraph!.buses.find(({ id }) => id.endsWith("music"))!.duck!;
  expect(await duckOf('duck={{ by: 9, follow: "speech", attack: "120ms", release: "650ms" }}')).toMatchObject({ gain: 10 ** (-9 / 20), follow: "speech", attackSamples: 5760, releaseSamples: 31200 });
  const plain = await duckOf("");
  expect(plain.gain).toBe(AUDIO_DUCK_GAIN);
  expect(plain).not.toHaveProperty("follow");
});

test("the delivered master carries loudness and ceiling, and a subcomp's own are left out", async () => {
  const child = projectFile(root, "child.vml");
  const { graph } = await build(`import Child from "./child.vml"
<Sequence id="main" size="1920x1080" fps="30"><Bus id="master" loudness={-14} /><Storyline><Child /></Storyline></Sequence>`, { [child]: '<Asset id="cam" file="./cam.mp4" /><Sequence id="child" size="1920x1080" fps="30"><Bus id="master" gain={0.5} loudness={-20} ceiling={-3} /><Storyline><Clip ref="cam" range="0s..2s" /></Storyline></Sequence>' });
  expect(graph.audioGraph?.master).toMatchObject({ loudness: -14, ceiling: -1 });
  expect(graph.audioGraph!.buses.some(({ id }) => id.includes("child") || id.includes("master"))).toBe(true);
  for (const bus of graph.audioGraph!.buses) for (const target of ["loudness", "ceiling"]) expect(bus).not.toHaveProperty(target);
});

test.each([
  ['<EQ bands={[["notch",400,-3]]} />', /EQ bands must be a list/],
  ['<EQ bands={[["bell",400,-30]]} />', /gain must be within -18\.\.18 dB/],
  ['<EQ lowcut={80} />', /EQ takes lowCut, bands, not lowcut/],
  [`<EQ bands={[${Array.from({ length: 7 }, () => '["bell",400,1]').join(",")}]} />`, /at most 6 bands/],
  ["<EQ /><EQ />", /at most one EQ/],
  ["<DeEsser frequency={200} />", /DeEsser frequency must be within/],
  ["<Compressor ratio={0.5} />", /Compressor ratio must be within 1\.\.20/],
  ["<Compressor attack={12} />", /Compressor attack must be a time/],
  ["<Reverb />", /not Reverb/]
])("%s is refused with a reason", async (voice, message) => {
  expect(await messages(cut({ voice }))).toMatch(message);
});

test.each([
  ["<Bus id=\"music\" duck={{ by: 9 }} />", /needs under/],
  ["<Bus id=\"music\" under=\"dialogue\" duck={9} />", /duck must be an object/],
  ["<Bus id=\"music\" under=\"dialogue\" duck={{ depth: 9 }} />", /duck takes by, follow, attack and release, not depth/],
  ["<Bus id=\"music\" under=\"dialogue\" duck={{ follow: \"voice\" }} />", /must be "speech", .* or "words"/],
  ["<Bus id=\"music\" under=\"dialogue\" duck={{ attack: \"5 minutes\" }} />", /duck attack must be a time/],
  ["<Bus id=\"music\" under=\"master\" duck={{ follow: \"speech\" }} />", /follows what is heard on/],
  ["<Bus id=\"music\" under=\"sfx\" duck={{ follow: \"speech\" }} /><Bus id=\"sfx\" under=\"music\" duck={{ follow: \"speech\" }} />", /follows what is heard on/],
  ["<Bus id=\"music\" loudness={-14} />", /belongs on the master bus/],
  ["<Bus id=\"master\" loudness={14} />", /within -30\.\.-8 LUFS/],
  ["<Bus id=\"master\" ceiling={3} />", /within -9\.\.0 dBTP/]
])("%s is refused with a reason", async (buses, message) => {
  expect(await messages(cut({ buses }))).toMatch(message);
});

const WORDS = '<Bus id="music" under="dialogue" duck={{ by: 12, follow: "words", attack: "250ms", release: "600ms" }} />';
const said = (...spans: [from: number, to: number][]) => spans.map(([from, to], index) => ({ text: `word${index}`, start: rational(Math.round(from * 100), 100), end: rational(Math.round(to * 100), 100) }));

/** Where the music is lowered, in seconds, in a cut of `story` where `cam` says something at 1 to 2, 2.9 to 3.5 and 6 to 7 s and `waves` nothing. */
async function spoken({ story, buses = WORDS, rest = "", files = {}, words = true }: { story: string; buses?: string; rest?: string; files?: Record<string, string>; words?: boolean }) {
  const transcript = words ? 'transcript="./cam.vmlt" ' : "";
  const source = `import Part from "./part.vml"
<Asset id="cam" file="./cam.mp4" ${transcript}/><Asset id="waves" file="./waves.mp4" /><Asset id="music" file="./music.wav" />
<Sequence id="main" size="1920x1080" fps="30">${buses}<Storyline>${story}</Storyline><Audio role="music" ref="music" range="0s..10s" />${rest}</Sequence>`;
  const part = '<Asset id="talk" file="./cam.mp4" transcript="./cam.vmlt" /><Sequence id="part" size="1920x1080" fps="30"><Storyline><Clip ref="talk" range="0s..8s" /></Storyline></Sequence>';
  const project = await loadProject(main, memoryHost({ [main]: source, [projectFile(root, "part.vml")]: part, [projectFile(root, "cam.vmlt")]: "word0 word1 word2 word3", ...files }, root));
  const plan = compile(project, { assets: { ...facts.assets, talk: facts.assets!.cam!, waves: { duration: "20s", hasAudio: true, hasVideo: true } }, transcripts: { [projectFile(root, "cam.vmlt")]: { words: said([1, 1.5], [1.5, 2], [2.9, 3.5], [6, 7]) } } });
  const duck = plan.sequences.find(({ id }) => id === "main")!.audioGraph!.buses.find(({ id }) => id === "music")!.duck!;
  expect(toRenderGraph(plan).audioGraph!.buses.find(({ id }) => id === "music")!.duck).toEqual(duck);
  return { duck, seconds: duck.spoken?.map(({ start, end }) => [start / 48000, end / 48000]) };
}

test("a bus that follows words is lowered where they are said, and through pauses under a second", async () => {
  const { duck, seconds } = await spoken({ story: '<Clip ref="cam" range="0s..8s" />' });
  expect(duck).toMatchObject({ follow: "words", gain: 10 ** (-12 / 20), attackSamples: 12000, releaseSamples: 28800 });
  expect(seconds).toEqual([[1, 3.5], [6, 7]]);
  // A clip that starts later, and cuts the first words off.
  expect((await spoken({ story: '<Clip ref="waves" range="0s..2s" /><Clip ref="cam" range="2.5s..8s" />' })).seconds).toEqual([[2.4, 3], [5.5, 6.5]]);
});

test("what is said in a compound clip counts, and so does what a compound inside it says", async () => {
  expect((await spoken({ story: '<Gap duration="1s" /><Part />' })).seconds).toEqual([[2, 4.5], [7, 8]]);
  const outer = 'import Inner from "./inner.vml"\n<Sequence id="part" size="1920x1080" fps="30"><Storyline><Gap duration="1s" /><Inner /></Storyline></Sequence>';
  const inner = (bus = "") => `<Asset id="talk" file="./cam.mp4" transcript="./cam.vmlt" /><Sequence id="inner" size="1920x1080" fps="30">${bus}<Storyline><Clip ref="talk" range="0s..8s" /></Storyline></Sequence>`;
  const files = (bus?: string) => ({ [projectFile(root, "part.vml")]: outer, [projectFile(root, "inner.vml")]: inner(bus) });
  expect((await spoken({ story: "<Part />", files: files() })).seconds).toEqual([[2, 4.5], [7, 8]]);
  expect((await spoken({ story: "<Part />", files: files('<Bus id="dialogue" mute={true} />') })).seconds).toEqual([]);
});

test.each([
  ["a clip whose words aren't known", { story: '<Clip ref="cam" range="0s..8s" />', words: false }],
  ["a clip that says nothing", { story: '<Clip ref="waves" range="0s..8s" />' }],
  ["a muted clip", { story: '<Clip ref="cam" range="0s..8s" mute={true} />' }],
  ["a clip without its sound", { story: '<Clip ref="cam" range="0s..8s" audio="off" />' }],
  ["a clip at no volume", { story: '<Clip ref="cam" range="0s..8s" gain={0} />' }],
  ["a disabled clip", { story: '<Clip ref="cam" range="0s..8s" enabled={false} /><Clip ref="waves" range="0s..8s" />' }],
  ["words on another bus", { story: '<Clip ref="cam" range="0s..8s" bus="sfx" />' }],
  ["a muted bus", { story: '<Clip ref="cam" range="0s..8s" />', buses: `${WORDS}<Bus id="dialogue" mute={true} />` }]
])("%s doesn't lower a bus that follows words", async (_what, cut) => {
  expect((await spoken(cut)).seconds).toEqual([]);
});

test("only a duck that follows words carries them", async () => {
  for (const buses of ["", '<Bus id="music" under="dialogue" />', '<Bus id="music" under="dialogue" duck={{ by: 9, follow: "speech" }} />']) {
    const source = `<Asset id="cam" file="./cam.mp4" transcript="./cam.vmlt" /><Sequence id="main" size="1920x1080" fps="30">${buses}<Storyline><Clip ref="cam" range="0s..8s" /></Storyline></Sequence>`;
    const plan = compile(await loadProject(main, memoryHost({ [main]: source, [projectFile(root, "cam.vmlt")]: "word0" }, root)), { ...facts, transcripts: { [projectFile(root, "cam.vmlt")]: { words: said([1, 2]) } } });
    expect(JSON.stringify(plan)).not.toContain("spoken");
  }
});

test("a limiter an older Slate holds the peaks with may stay beside a loudness and a ceiling", async () => {
  expect(await messages(cut({ buses: "<Bus id=\"master\" loudness={-14} ceiling={-1} limiter={0.9} />" }))).toBe("");
});
