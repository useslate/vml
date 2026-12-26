import { SaxesParser } from "saxes";
import { expect, test } from "vitest";
import {
  animationEditContext,
  applySourcePatches,
  check,
  compile,
  evaluateAnimations,
  exportFcpXml,
  exportPremiereXml,
  isStoryClipOperation,
  keyframeCompositionTime,
  layerAnimationContext,
  loadProject,
  lowerTimelinePatch,
  rational,
  speechSourceOperation,
  toRenderGraph,
  type HostFacts,
} from "../src/index.js";
import { sourceAt } from "../src/time-map.js";
import { memoryHost } from "./helpers.js";

const entry = "/project/main.vml";
const SYNCED = `<Asset id="cam" file="cam.mp4" transcript="./cam.vmlt"><Sound ref="rec" offset="12.3456s"/><Moment id="intro" range="1s..2s">Intro.</Moment></Asset><Asset id="rec" file="rec.m4a"/>`;
const facts = {
  assets: {
    cam: { duration: "20s", hasVideo: true, hasAudio: true, width: 1920, height: 1080, videoStreams: [{ index: 0, frameRate: rational(30), width: 1920, height: 1080, codec: "h264" }], audioStreams: [{ index: 1, sampleRate: 48000, channels: 2 }] },
    rec: { duration: "40s", hasVideo: false, hasAudio: true, audioStreams: [{ index: 0, sampleRate: 48000, channels: 1 }] },
  },
  transcripts: { cam: { words: [{ text: "hello", start: rational(3), end: rational(7, 2) }] } },
} satisfies HostFacts;

function storyline(clips: string, assets = SYNCED, connected = "") {
  return `${assets}<Sequence id="main" fps="30"><Storyline>${clips}</Storyline>${connected}</Sequence>`;
}

function load(source: string) {
  return loadProject(entry, memoryHost({ [entry]: source, "/project/cam.vmlt": "hello" }));
}

async function compiled(source: string, hostFacts: HostFacts = facts) {
  const plan = compile(await load(source), hostFacts);
  const sequence = plan.sequences[0];
  if (!sequence) throw new Error("Missing sequence.");
  const pictures = sequence.operations.filter((operation) => operation.kind === "clip");
  const sounds = sequence.operations.filter((operation) => operation.kind === "audio");
  return { plan, sequence, pictures, sounds, codes: (plan.diagnostics ?? []).map((diagnostic) => diagnostic.code) };
}

async function codes(source: string, hostFacts: HostFacts = facts) {
  return check(await load(source), hostFacts).map((diagnostic) => diagnostic.code);
}

test("a synced clip takes its picture from the camera and its sound from the recording", async () => {
  const { sequence, pictures: [picture], sounds: [sound], codes: warnings } = await compiled(storyline(`<Clip ref="cam" range="2s..6s" uid="take"/>`));
  expect(warnings).toEqual([]);
  expect(picture?.source).toMatchObject({ assetId: "cam", range: { start: rational(2), end: rational(6) } });
  expect(picture?.media).toEqual({ video: { start: rational(2), end: rational(6) } });
  expect(picture?.sound).toEqual({ assetId: "rec", offset: rational(7716, 625) });
  expect(sound).toMatchObject({
    track: "connected",
    trackId: "audio",
    start: rational(0),
    duration: rational(4),
    source: { assetId: "rec", file: "rec.m4a", range: { start: rational(8966, 625), end: rational(11466, 625) } },
    media: { audio: { start: rational(8966, 625), end: rational(11466, 625) } },
    mix: { role: "dialogue", volume: 1, bus: "dialogue" },
  });
  expect(sound?.linkId).toBe(picture?.linkId);
  // The words stay the camera's, on the picture: the story and the speech read it, not the recording.
  expect(picture?.captions?.map((caption) => [caption.text, caption.start])).toEqual([["hello", rational(1)]]);
  expect(sound?.captions).toBeUndefined();
  if (!picture) throw new Error("Missing picture.");
  expect(speechSourceOperation(sequence, picture)).toBe(picture);
  expect(isStoryClipOperation(picture)).toBe(true);
});

test("speed, J/L cuts, moments and gain apply to the recording as to the camera", async () => {
  const { pictures, sounds } = await compiled(storyline(
    `<Clip ref="cam" range="2s..6s" speed="200%" uid="fast"/><Clip ref="cam" range="8s..10s" class="jcut-0.5 lcut-0.25" gain={0.5} uid="cut"/><Clip ref="cam" moment="intro" uid="named"/>`,
  ));
  const [fast, cut, named] = sounds;
  expect(fast?.duration).toEqual(rational(2));
  expect(fast?.timeMap && sourceAt(fast.timeMap, rational(1))).toEqual(rational(10216, 625));
  expect(cut).toMatchObject({ start: rational(3, 2), duration: rational(11, 4), mix: { volume: 0.5 } });
  // The J cut starts the recording half a second before the picture, the L cut runs it a quarter past.
  expect(cut?.source?.range).toEqual({ start: rational(24807, 1250), end: rational(56489, 2500) });
  expect(named?.source?.range).toEqual({ start: rational(8341, 625), end: rational(8966, 625) });
  expect(pictures.map((picture) => picture.media?.audio)).toEqual([undefined, undefined, undefined]);
});

test("a clip plays the stretch the recording covers and warns about the rest", async () => {
  // The recorder started 3s into the camera take.
  const late = await compiled(storyline(`<Clip ref="cam" range="2s..6s" uid="a"/>`, SYNCED.replace("12.3456s", "-3s")));
  expect(late.sounds[0]).toMatchObject({ start: rational(1), duration: rational(3), source: { range: { start: rational(0), end: rational(3) } } });
  expect(late.codes).toEqual(["VML_SOUND_RANGE"]);
  // The recorder stopped 4s after the take began.
  const early = await compiled(storyline(`<Clip ref="cam" range="2s..6s" uid="a"/>`, SYNCED.replace("12.3456s", "36s")));
  expect(early.sounds[0]).toMatchObject({ start: rational(0), duration: rational(2), source: { range: { start: rational(38), end: rational(40) } } });
  expect(early.codes).toEqual(["VML_SOUND_RANGE"]);
  const outside = await compiled(storyline(`<Clip ref="cam" range="2s..6s" uid="a"/>`, SYNCED.replace("12.3456s", "100s")));
  expect(outside.sounds).toEqual([]);
  expect(outside.pictures[0]?.media).toEqual({ video: { start: rational(2), end: rational(6) } });
  expect(outside.pictures[0]?.sound?.assetId).toBe("rec");
  expect(outside.codes).toEqual(["VML_SOUND_RANGE"]);
});

// What the recording's layer is told at its first or a later moment: its clip's clock and the gain there.
function heardAt(plan: ReturnType<typeof compile>, seconds: number) {
  const layer = toRenderGraph(plan).layers.find((candidate) => candidate.kind === "audio");
  if (!layer) throw new Error("Missing the recording's layer.");
  const timing = layerAnimationContext(layer, rational(seconds), plan.profile);
  return {
    source: layer.media?.sourceStartTime,
    local: timing.context.local,
    duration: timing.duration,
    gain: evaluateAnimations(layer.mix?.automation, timing.frame, timing.durationFrames, timing.profile, timing.context).gain,
  };
}

test("a recording that covers part of its clip keeps the clip's clock for its gain automation", async () => {
  const ramp = `<Clip ref="cam" range="2s..6s" uid="a"><Animate property="gain"><Keyframe at="0s" value={0}/><Keyframe at="end" value={1}/></Animate></Clip>`;
  const { plan, sounds: [sound] } = await compiled(storyline(ramp, SYNCED.replace("12.3456s", "-3s")));
  // It joins 1s into the clip, reading the recording from its own first second.
  expect(heardAt(plan, 0)).toEqual({ source: rational(0), local: rational(1), duration: rational(4), gain: 0.25 });
  const early = await compiled(storyline(ramp, SYNCED.replace("12.3456s", "36s")));
  // It stops 2s in, half way up the ramp.
  expect(heardAt(early.plan, 2)).toMatchObject({ local: rational(2), duration: rational(4), gain: 0.5 });
  // The editor places and edits the keys on the same clock.
  const track = sound?.animations?.[0];
  const [first, last] = track?.keys ?? [];
  if (!sound || !track || !first || !last) throw new Error("Missing the recording's automation.");
  expect(keyframeCompositionTime(sound, track, first, plan.profile)).toBeUndefined();
  expect(keyframeCompositionTime(sound, track, last, plan.profile)).toEqual(rational(4));
  expect(animationEditContext(sound, 30, plan.profile, track).at).toEqual(rational(1));
});

test.each([
  { rate: "100%", speed: "", from: 2, later: 3 },
  { rate: "200%", speed: ` speed="200%"`, from: 2, later: 4 },
])("a J lead cut off at the start of the sequence keeps source automation on the camera's clock at $rate", async ({ speed, from, later }) => {
  const keyed = `<Clip ref="cam" range="2s..6s" class="jcut-0.5"${speed}><Animate property="gain" domain="source"><Keyframe at="1s" value={0}/><Keyframe at="5s" value={1}/></Animate></Clip>`;
  const told = async (assets: string) => {
    const layer = toRenderGraph((await compiled(storyline(keyed, assets))).plan).layers.find((candidate) => candidate.kind === "audio");
    if (!layer?.mix) throw new Error("Missing the sound's layer.");
    const { profile, mix } = layer;
    if (!profile) throw new Error("Missing the layer's profile.");
    return [0, 1].map((seconds) => {
      const timing = layerAnimationContext(layer, rational(seconds), profile);
      return { local: timing.context.local, source: timing.context.source, gain: evaluateAnimations(mix.automation, timing.frame, timing.durationFrames, timing.profile, timing.context).gain };
    });
  };
  const synced = await told(SYNCED.replace("12.3456s", "2s"));
  // The sequence starts where the picture does: the half second of lead before it is not heard.
  expect(synced.map((moment) => moment.source)).toEqual([rational(from), rational(later)]);
  expect(synced.map((moment) => moment.gain)).toEqual([(from - 1) / 4, (later - 1) / 4]);
  expect(synced).toEqual(await told(SYNCED.replace(`<Sound ref="rec" offset="12.3456s"/>`, "")));
});

test("a synced clip's recording packs onto audio rows like any other sound", async () => {
  const bed = `<Audio ref="bed" role="music" range="0s..6s"/>`;
  const lanes = async (clips: string) => {
    const { sounds } = await compiled(storyline(clips, `${SYNCED}<Asset id="bed" file="bed.wav"/>`, bed));
    return Object.fromEntries(sounds.map((sound) => [sound.id, sound.lane]));
  };
  // The authored bed keeps its row; the recordings pack around it.
  expect(await lanes(`<Clip ref="cam" range="2s..6s"/><Clip ref="cam" range="8s..10s"/>`)).toEqual({ "main:audio:0": 1, "main:0:sound": 2, "main:1:sound": 2 });
  // A J cut overlaps the recording before it, so it takes a row of its own.
  expect(await lanes(`<Clip ref="cam" range="2s..6s"/><Clip ref="cam" range="8s..10s" class="jcut-0.5"/>`)).toEqual({ "main:audio:0": 1, "main:0:sound": 2, "main:1:sound": 3 });
});

test("a disabled synced clip is silent", async () => {
  const { plan } = await compiled(storyline(`<Clip ref="cam" range="2s..4s" enabled={false}/><Clip ref="cam" range="4s..6s"/>`));
  expect(toRenderGraph(plan).layers.filter((layer) => layer.kind === "audio").map((layer) => layer.media?.sourceStartTime)).toEqual([rational(10216, 625)]);
});

test("<Audio> and a multicam angle on a synced camera play the camera's own sound", async () => {
  const bed = await compiled(storyline(`<Clip ref="cam" range="2s..6s" audio="off"/>`, SYNCED, `<Audio ref="cam" role="ambience" range="2s..4s"/>`));
  expect(bed.sounds.map((sound) => [sound.source?.assetId, sound.source?.range])).toEqual([["cam", { start: rational(2), end: rational(4) }]]);
  const pair = `${SYNCED}<Asset id="side" file="side.mp4"/><Multicam id="pair" sync="manual" audio="front"><Angle id="front" ref="cam" offset="0s"/><Angle id="side" ref="side" offset="0s"/></Multicam>`;
  const multicam = await compiled(storyline(`<Clip ref="pair" angle="side" range="2s..4s"/>`, pair), { ...facts, assets: { ...facts.assets, side: facts.assets.cam } });
  expect(multicam.codes).toEqual([]);
  expect(multicam.sounds.map((sound) => [sound.source?.assetId, sound.source?.range])).toEqual([["cam", { start: rational(2), end: rational(4) }]]);
});

test("channels are checked against the stream that plays", async () => {
  // The camera is stereo and its recording mono.
  expect(await codes(storyline(`<Clip ref="cam" range="0s..1s" channels="2"/>`))).toEqual(["VML_AUDIO_CHANNEL"]);
  expect(await codes(storyline(`<Clip ref="cam" range="0s..1s" audio="off" channels="2"/>`))).toEqual([]);
  expect(await codes(storyline(`<Clip ref="cam" range="0s..1s" id="line"/>`, SYNCED, `<Clip ref="cam" range="1s..2s" on="line" channels="2"/>`))).toEqual([]);
  expect(await codes(storyline(`<Clip ref="cam" range="0s..1s"/>`, SYNCED, `<Audio ref="cam" role="ambience" range="0s..1s" channels="2"/>`))).toEqual([]);
});

test("only a heard clip plays the recording, whether or not the camera recorded sound", async () => {
  const silentCamera = { ...facts, assets: { ...facts.assets, cam: { ...facts.assets.cam, hasAudio: false } } };
  const { pictures, sounds } = await compiled(storyline(
    `<Clip ref="cam" range="2s..4s" uid="line" id="line"/><Clip ref="cam" range="4s..6s" audio="off" uid="mute"/>`,
    SYNCED,
    `<Clip ref="cam" range="6s..7s" on="line" uid="broll"/><Clip ref="cam" range="7s..8s" on="line" audio="on" uid="heard"/>`,
  ), silentCamera);
  expect(sounds.map((sound) => sound.origin.uid)).toEqual(["line", "heard"]);
  expect(pictures.map((picture) => [picture.uid, picture.sound?.assetId, picture.media?.audio])).toEqual([
    ["line", "rec", undefined],
    ["mute", undefined, undefined],
    ["broll", undefined, undefined],
    ["heard", "rec", undefined],
  ]);
  expect(await codes(storyline(`<Clip ref="cam" range="2s..4s" id="line"/>`, SYNCED, `<Clip ref="cam" range="7s..8s" on="line" audio="on"/>`), silentCamera)).toEqual([]);
});

test("splitting a synced clip keeps each half on the recording", async () => {
  const graph = await load(storyline(`<Clip ref="cam" range="2s..6s" uid="take"/>`));
  const plan = compile(graph, facts);
  const picture = plan.sequences[0]?.operations.find((operation) => operation.kind === "clip");
  if (!picture) throw new Error("Missing picture.");
  const text = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId: picture.id, frame: 30 })).files[entry];
  if (!text) throw new Error("The split changed nothing.");
  const { sounds } = await compiled(text);
  expect(sounds.map((sound) => [sound.start, sound.source?.range])).toEqual([
    [rational(0), { start: rational(8966, 625), end: rational(9591, 625) }],
    [rational(1), { start: rational(9591, 625), end: rational(11466, 625) }],
  ]);
});

test.each([
  ["a Sound naming no asset", SYNCED.replace('ref="rec"', 'ref="missing"'), "VML_UNKNOWN_ASSET"],
  ["a Sound that is not audio", `${SYNCED.replace('ref="rec"', 'ref="other"')}<Asset id="other" file="other.mp4"/>`, "VML_SOUND_REF"],
  ["an asset that is its own Sound", SYNCED.replace('ref="rec"', 'ref="cam"'), "VML_SOUND_REF"],
  ["a recording with a Sound of its own", `${SYNCED.replace('<Asset id="rec" file="rec.m4a"/>', '<Asset id="rec" file="rec.m4a"><Sound ref="spare" offset="0s"/></Asset>')}<Asset id="spare" file="spare.wav"/>`, "VML_SOUND_REF"],
  ["a second Sound", SYNCED.replace("<Moment", '<Sound ref="rec" offset="1s"/><Moment'), "VML_DUPLICATE_SOUND"],
  ["a Sound without an offset", SYNCED.replace(' offset="12.3456s"', ""), "VML_REQUIRED_ATTR"],
  ["a Sound with an offset that is no time", SYNCED.replace("12.3456s", "later"), "VML_DURATION"],
])("check refuses %s", async (_name, assets, code) => {
  expect(await codes(storyline(`<Clip ref="cam" range="2s..6s"/>`, assets))).toEqual([code]);
});

test("a heard synced clip cannot play in reverse", async () => {
  expect(await codes(storyline(`<Clip ref="cam" range="2s..6s" playback="reverse"/>`))).toEqual(["VML_SOUND_PLAYBACK"]);
  expect(await codes(storyline(`<Clip ref="cam" range="2s..6s" playback="reverse" audio="off"/>`))).toEqual([]);
});

type XmlNode = { name: string; attributes: Record<string, string>; text: string; children: XmlNode[] };
function xml(source: string) {
  const root: XmlNode = { name: "root", attributes: {}, text: "", children: [] };
  const stack = [root];
  const parser = new SaxesParser();
  parser.on("opentag", (tag) => {
    const node = { name: tag.name, attributes: tag.attributes, text: "", children: [] };
    stack.at(-1)?.children.push(node);
    stack.push(node);
  });
  parser.on("text", (text) => { const node = stack.at(-1); if (node) node.text += text; });
  parser.on("closetag", () => { stack.pop(); });
  parser.write(source).close();
  return root;
}
function all(node: XmlNode, name: string): XmlNode[] {
  return node.children.flatMap((child) => [...(child.name === name ? [child] : []), ...all(child, name)]);
}
function child(node: XmlNode | undefined, name: string): XmlNode {
  const found = node?.children.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing ${name} under ${node?.name ?? "nothing"}`);
  return found;
}

test("Final Cut connects the recording under the camera clip, whose own sound is off", async () => {
  const { plan } = await compiled(storyline(`<Clip ref="cam" range="2s..6s" uid="a"/><Clip ref="cam" range="8s..10s" uid="b"/>`, SYNCED.replace("12.3456s", "-3s")));
  const result = exportFcpXml(plan, { assetFacts: facts.assets, mediaRoot: "/media" });
  expect(result.unsupported).toEqual([]);
  const document = xml(result.content);
  const spine = all(document, "spine")[0];
  const [camera, second] = spine?.children ?? [];
  expect(camera?.attributes).toMatchObject({ name: "main:0", offset: "0s", duration: "4s", start: "2s", srcEnable: "video" });
  // The recorder started 3s into the take: its first frame sits 1s into this clip, on the camera's clock.
  expect(child(camera, "asset-clip").attributes).toMatchObject({ name: "main:0:sound", lane: "-1", offset: "3s", duration: "3s", start: "0s", audioRole: "dialogue" });
  expect(child(second, "asset-clip").attributes).toMatchObject({ offset: "8s", duration: "2s", start: "5s" });
  const resources = all(document, "asset");
  expect(resources.find((asset) => asset.attributes.name === "rec")?.attributes).toMatchObject({ hasVideo: "0", hasAudio: "1" });
});

test("a muted synced clip keeps its camera picture and disables the connected recording", async () => {
  const { plan } = await compiled(storyline(`<Clip ref="cam" range="2s..6s" uid="a" mute={true} gain={0.5}/>`));
  const camera = all(xml(exportFcpXml(plan, { assetFacts: facts.assets, mediaRoot: "/media" }).content), "spine")[0]?.children[0];
  expect(camera?.attributes.srcEnable).toBe("video");
  expect(camera?.attributes.enabled).toBeUndefined();
  const sound = child(camera, "asset-clip");
  expect(sound.attributes).toMatchObject({ srcEnable: "audio", audioRole: "dialogue", enabled: "0", offset: "2s", start: "8966/625s" });
  expect(child(sound, "adjust-volume").attributes.amount).toBe("-6.0206dB");
});

test("Final Cut keeps the recording's offset exact rather than rounding it to frames", async () => {
  const { plan } = await compiled(storyline(`<Clip ref="cam" range="2s..6s" uid="a"/>`));
  const camera = all(xml(exportFcpXml(plan, { assetFacts: facts.assets, mediaRoot: "/media" }).content), "spine")[0]?.children[0];
  expect(child(camera, "asset-clip").attributes).toMatchObject({ offset: "2s", start: "8966/625s" });
});

test("Premiere links the camera picture to its recording and carries no camera sound", async () => {
  const { plan } = await compiled(storyline(`<Clip ref="cam" range="2s..6s" uid="a"/>`));
  const result = exportPremiereXml(plan, { assetFacts: facts.assets, mediaRoot: "/media" });
  expect(result.unsupported).toEqual([]);
  const streams = child(child(child(xml(result.content), "xmeml"), "sequence"), "media");
  const video = all(child(streams, "video"), "clipitem");
  const audio = all(child(streams, "audio"), "clipitem");
  expect(video.map((item) => child(item, "name").text)).toEqual(["main:0"]);
  expect(audio.map((item) => child(item, "name").text)).toEqual(["main:0:sound"]);
  expect(["start", "end", "in", "out"].map((name) => child(audio[0], name).text)).toEqual(["0", "120", "430", "550"]);
  for (const item of [...video, ...audio]) {
    expect(all(item, "linkclipref").map((link) => link.text)).toEqual([video[0]?.attributes.id, audio[0]?.attributes.id]);
  }
});

test("native export writes the recording only inside its file", async () => {
  // The recording ends 10ms after the camera frame it would otherwise be written to.
  const { plan } = await compiled(storyline(`<Clip ref="cam" range="2s..6s" uid="a"/>`, SYNCED.replace("12.3456s", "36.01s")));
  const camera = all(xml(exportFcpXml(plan, { assetFacts: facts.assets, mediaRoot: "/media" }).content), "spine")[0]?.children[0];
  expect(child(camera, "asset-clip").attributes).toMatchObject({ offset: "2s", duration: "59/30s", start: "3801/100s" });
  const premiere = child(child(child(xml(exportPremiereXml(plan, { assetFacts: facts.assets, mediaRoot: "/media" }).content), "xmeml"), "sequence"), "media");
  const audio = all(child(premiere, "audio"), "clipitem")[0];
  // Premiere counts whole frames of the recording, and its 1140..1200 are all inside it.
  expect(["start", "end", "in", "out"].map((name) => child(audio, name).text)).toEqual(["0", "60", "1140", "1200"]);
});

// Both exports of a plan: Final Cut's camera and connected recording, Premiere's picture and sound items.
function written(plan: ReturnType<typeof compile>, assetFacts: HostFacts["assets"]) {
  const fcp = exportFcpXml(plan, { assetFacts, mediaRoot: "/media" });
  const premiere = exportPremiereXml(plan, { assetFacts, mediaRoot: "/media" });
  const camera = all(xml(fcp.content), "spine")[0]?.children[0];
  const streams = child(child(child(xml(premiere.content), "xmeml"), "sequence"), "media");
  const placed = (kind: string) => all(child(streams, kind), "clipitem").map((item) => ["start", "end", "in", "out"].map((name) => child(item, name).text));
  return {
    unsupported: [...fcp.unsupported, ...premiere.unsupported],
    camera: camera?.attributes,
    recording: camera?.children.find((candidate) => candidate.name === "asset-clip")?.attributes,
    video: placed("video"),
    audio: placed("audio")
  };
}

test("native export reads the recording from the camera in point each exporter writes", async () => {
  const film = { ...facts, assets: { ...facts.assets, cam: { ...facts.assets.cam, videoStreams: [{ index: 0, frameRate: rational(24), width: 1920, height: 1080, codec: "h264" }] } } };
  const { plan } = await compiled(storyline(`<Clip ref="cam" range="0.048s..1.048s" uid="a"/>`, SYNCED.replace("12.3456s", "0.014s")), film);
  const result = written(plan, film.assets);
  expect(result.unsupported).toEqual([]);
  // Final Cut writes the camera on the sequence's frames, 1/30s, and the recording 14ms later.
  expect(result.camera).toMatchObject({ start: "1/30s" });
  expect(result.recording).toMatchObject({ offset: "1/30s", duration: "1s", start: "71/1500s" });
  // Premiere writes it on the camera's frames, 1/24s: 14ms later is the recording's frame 2.
  expect(result.video).toEqual([["0", "30", "1", "25"]]);
  expect(result.audio).toEqual([["0", "30", "2", "32"]]);
});

test("native export keeps a recording that holds just a frame of its clip", async () => {
  const short = { ...facts, assets: { ...facts.assets, rec: { ...facts.assets.rec, duration: "0.05s" } } };
  const { plan } = await compiled(storyline(`<Clip ref="cam" range="0s..1s" uid="a"/>`, SYNCED.replace("12.3456s", "0.01s")), short);
  const result = written(plan, short.assets);
  expect(result.unsupported).toEqual([]);
  expect(result.recording).toMatchObject({ offset: "0s", duration: "1/30s", start: "1/100s" });
  expect(result.audio).toEqual([["0", "1", "0", "1"]]);
});

test("native export leaves out a recording that holds less than a frame of its clip, and says so", async () => {
  const short = { ...facts, assets: { ...facts.assets, rec: { ...facts.assets.rec, duration: "0.004s" } } };
  const { plan } = await compiled(storyline(`<Clip ref="cam" range="0s..1s" uid="a"/>`, SYNCED.replace("12.3456s", "-0.01s")), short);
  for (const result of [exportFcpXml(plan, { assetFacts: short.assets, mediaRoot: "/media" }), exportPremiereXml(plan, { assetFacts: short.assets, mediaRoot: "/media" })]) {
    expect(result.content).not.toContain("main:0:sound");
    expect(result.unsupported).toEqual(["main:0:sound holds less than a whole frame of its recording, so it was left out."]);
  }
});

test("native export reports a speed-changed synced recording rather than retiming it", async () => {
  const { plan } = await compiled(storyline(`<Clip ref="cam" range="2s..6s" speed="200%" uid="a"/>`, SYNCED.replace("12.3456s", "-3s")));
  for (const result of [exportFcpXml(plan, { assetFacts: facts.assets, mediaRoot: "/media" }), exportPremiereXml(plan, { assetFacts: facts.assets, mediaRoot: "/media" })]) {
    expect(result.unsupported).toContain("main:0:sound uses time mapping/nested trimming that native export does not support yet.");
  }
});
