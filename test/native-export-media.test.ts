import { SaxesParser } from "saxes";
import { describe, expect, test } from "vitest";
import { compile, exportFcpXml, exportPremiereXml, loadProject, type HostFacts } from "../src/index.js";
import { rational } from "../src/rational.js";
import { memoryHost } from "./helpers.js";

type XmlNode = { name: string; attributes: Record<string, string>; text: string; children: XmlNode[] };
function xmlTree(xml: string) {
  const root: XmlNode = { name: "root", attributes: {}, text: "", children: [] };
  const stack = [root];
  const parser = new SaxesParser();
  parser.on("opentag", tag => {
    const node = { name: tag.name, attributes: tag.attributes, text: "", children: [] };
    stack.at(-1)?.children.push(node);
    stack.push(node);
  });
  parser.on("text", text => { const node = stack.at(-1); if (node) node.text += text; });
  parser.on("closetag", () => { stack.pop(); });
  parser.write(xml).close();
  return root;
}
function children(node: XmlNode, name: string) { return node.children.filter(child => child.name === name); }
function child(node: XmlNode, name: string): XmlNode {
  const found = children(node, name)[0];
  if (!found) throw new Error(`Missing ${name} under ${node.name}`);
  return found;
}
function media(xml: string) { return child(child(child(xmlTree(xml), "xmeml"), "sequence"), "media"); }
function verifyLinks(streams: XmlNode) {
  for (const type of ["video", "audio"]) {
    for (const track of children(child(streams, type), "track")) {
      for (const item of children(track, "clipitem")) {
        for (const link of children(item, "link")) {
          const targetTracks = children(child(streams, child(link, "mediatype").text), "track");
          const targetTrack = targetTracks[Number(child(link, "trackindex").text) - 1];
          if (!targetTrack) throw new Error("Link references an absent track");
          const target = children(targetTrack, "clipitem")[Number(child(link, "clipindex").text) - 1];
          expect(target?.attributes.id).toBe(child(link, "linkclipref").text);
        }
      }
    }
  }
}
function edits(track: XmlNode) {
  return children(track, "clipitem").map(item => ({
    start: Number(child(item, "start").text), end: Number(child(item, "end").text),
    in: Number(child(item, "in").text), out: Number(child(item, "out").text),
  }));
}
const facts = { assets: {
  first: { hasVideo: true, hasAudio: true, duration: "8.755s", width: 320, height: 240,
    videoStreams: [{ index: 0, frameRate: rational(25), width: 320, height: 240, codec: "h264" }],
    audioStreams: [{ index: 1, sampleRate: 48000, channels: 2 }] },
  silent: { hasVideo: true, hasAudio: false, duration: "2s" },
  sound: { hasVideo: false, hasAudio: true, duration: "4s", audioStreams: [{ index: 0, sampleRate: 44100, channels: 1 }] },
} } satisfies HostFacts;
async function plan(body: string) {
  const source = `<Asset id="first" file="First vidéo & take.mp4"/><Asset id="silent" file="silent.mp4"/><Asset id="sound" file="sound.wav"/>${body}`;
  return compile(await loadProject("/project/main.vml", memoryHost({ "/project/main.vml": source })), facts);
}
const options = { mediaRoot: "/Volumes/Edit Drive", assetFacts: facts.assets };

describe("native exports from compiled media", () => {
  test("infers audio-only source duration without video ranges or duration facts", async () => {
    const compiled = compile(await loadProject("/project/main.vml", memoryHost({
      "/project/main.vml": `<Asset id="sound" file="/media/sound.wav"/><Sequence id="main"><Storyline><Gap duration="2s"/></Storyline><Audio ref="sound" role="music" range="1s..3s"/></Sequence>`
    })));
    const result = exportPremiereXml(compiled);
    expect(result.unsupported).toEqual([]);
    const streams = media(result.content);
    const first = child(child(child(streams, "audio"), "track"), "clipitem");
    expect(child(child(first, "file"), "duration").text).toBe("90");
    expect(edits(child(child(streams, "audio"), "track"))).toEqual([{ start: 0, end: 60, in: 30, out: 90 }]);
  });

  test("preserves the guest trim/split, source clock, stereo sound, links and encoded media paths", async () => {
    const compiled = await plan(`<Sequence id="main"><Storyline><Clip ref="first" range="59/30s..3.3s"/><Clip ref="first" range="3.3s..8.755s"/></Storyline></Sequence>`);
    const result = exportPremiereXml(compiled, options);
    expect(result.unsupported).toEqual([]);
    expect(exportFcpXml(compiled, options).unsupported).toEqual([]);
    const streams = media(result.content);
    verifyLinks(streams);
    const video = child(child(streams, "video"), "track"), audio = child(child(streams, "audio"), "track");
    const expected = [{ start: 0, end: 40, in: 49, out: 83 }, { start: 40, end: 204, in: 83, out: 219 }];
    expect(edits(video)).toEqual(expected);
    expect(edits(audio)).toEqual(expected);
    const videoItems = children(video, "clipitem"), audioItems = children(audio, "clipitem");
    for (const [index, item] of videoItems.entries()) {
      expect(child(child(item, "rate"), "timebase").text).toBe("25");
      const reference = child(item, "file");
      const file = child(videoItems[0]!, "file");
      expect(reference.attributes.id).toBe(file.attributes.id);
      expect(child(file, "pathurl").text).toBe("file:///Volumes/Edit%20Drive/First%20vid%C3%A9o%20&%20take.mp4");
      expect(child(child(child(child(file, "media"), "video"), "samplecharacteristics"), "width").text).toBe("320");
      expect(item.children.filter(node => node.name === "filter").map(node => child(node, "effect")).map(node => child(node, "effectid").text)).toContain("basic");
      expect(result.content).toContain("<value>600</value>");
      expect(children(item, "link").map(link => child(link, "linkclipref").text)).toContain(audioItems[index]?.attributes.id);
      expect(children(audioItems[index]!, "link").map(link => child(link, "linkclipref").text)).toContain(item.attributes.id);
    }
    expect(child(child(child(streams, "video"), "format"), "samplecharacteristics").children.map(node => [node.name, node.text])).toContainEqual(["width", "1920"]);
  });

  test("exports a recognized Final Cut sequence format and separately describes the source picture and sound", async () => {
    const compiled = await plan(`<Sequence id="main"><Storyline><Clip ref="first" range="59/30s..3.3s"/><Clip ref="first" range="3.3s..8.755s"/></Storyline></Sequence>`);
    const result = exportFcpXml(compiled, options);
    expect(result.unsupported).toEqual([]);
    const resources = child(child(xmlTree(result.content), "fcpxml"), "resources");
    const format = children(resources, "format").find(node => node.attributes.id === "r0");
    expect(format?.attributes).toEqual({ id: "r0", name: "FFVideoFormat1080p30", frameDuration: "1/30s", width: "1920", height: "1080", colorSpace: "1-1-1 (Rec. 709)" });
    const asset = child(resources, "asset");
    expect(asset.attributes).toMatchObject({ start: "0s", duration: "1751/200s", hasVideo: "1", hasAudio: "1", audioSources: "1", audioChannels: "2", audioRate: "48000" });
    const sourceFormat = children(resources, "format").find(node => node.attributes.id === asset.attributes.format);
    expect(sourceFormat?.attributes).toMatchObject({ frameDuration: "1/25s", width: "320", height: "240" });
    const library = child(child(xmlTree(result.content), "fcpxml"), "library");
    const sequence = child(child(child(library, "event"), "project"), "sequence");
    expect(children(child(sequence, "spine"), "asset-clip").map(clip => clip.attributes.format)).toEqual([asset.attributes.format, asset.attributes.format]);
    const clips = children(child(sequence, "spine"), "asset-clip");
    expect(clips.map(clip => child(clip, "adjust-conform").attributes.type)).toEqual(["fill", "fill"]);
    // FCP's clip container keeps source geometry; its parent sequence owns the edit clock.
    expect(sequence.attributes.duration).toBe("34/5s");
    expect(clips.map(clip => [clip.attributes.offset, clip.attributes.duration, clip.attributes.start])).toEqual([
      ["0s", "4/3s", "59/30s"], ["4/3s", "82/15s", "33/10s"]
    ]);
  });

  test("fills the output canvas for storyline and connected pictures while leaving sound unconformed", async () => {
    const compiled = await plan(`<Sequence id="main"><Storyline><Clip id="spoken" ref="first" range="0s..4s"/></Storyline><Clip ref="first" on="spoken" range="0s..2s"/><Clip ref="sound" on="spoken" offset="2s" range="0s..2s"/></Sequence>`);
    const result = exportFcpXml(compiled, options);
    expect(result.unsupported).toEqual([]);
    const library = child(child(xmlTree(result.content), "fcpxml"), "library");
    const sequence = child(child(child(library, "event"), "project"), "sequence");
    const main = child(child(sequence, "spine"), "asset-clip");
    const connected = children(main, "asset-clip");
    expect(connected).toHaveLength(2);
    expect(child(main, "adjust-conform").attributes.type).toBe("fill");
    for (const clip of connected) {
      if (clip.attributes.format) expect(child(clip, "adjust-conform").attributes.type).toBe("fill");
      else expect(children(clip, "adjust-conform")).toHaveLength(0);
    }
    expect(main.attributes.duration).toBe("4s");
  });

  test("keeps centered contain and uniform scale, and identifies the opacity Premiere loses", async () => {
    const compiled = await plan(`<Sequence id="main"><Storyline><Clip ref="first" range="0s..2s" fit="contain" opacity={0.75}><Transform scale={1.2}/></Clip></Storyline></Sequence>`);
    const fcp = exportFcpXml(compiled, options);
    expect(fcp.unsupported).toEqual([]);
    expect(fcp.content).toContain('<adjust-conform type="fit"/>');
    expect(fcp.content).toContain('<adjust-transform scale="1.2 1.2"/>');
    expect(fcp.content).toContain('<adjust-blend amount="0.75"/>');
    const premiere = exportPremiereXml(compiled, options);
    expect(premiere.content).toContain("<name>Scale</name><value>540</value>");
    expect(premiere.unsupported.join(" ")).toContain("visual placement/style");
    expect(premiere.unsupported.join(" ")).not.toContain("transform");
  });

  test("does not drop audio at a cut between independently rounded shots", async () => {
    const compiled = await plan(`<Sequence id="main"><Storyline><Gap duration="1.01s"/><Gap duration="1.01s"/><Clip ref="first" range="0s..1s"/></Storyline>
      <Audio ref="sound" role="sfx" offset="2.02s" range="0s..0.5s"/>
    </Sequence>`);
    const result = exportFcpXml(compiled, options);
    expect(result.unsupported).toEqual([]);
    expect(result.content).toContain('offset="1s" duration="31/30s"');
    expect(result.content).toContain('offset="51/50s" duration="1/2s" start="0s" srcEnable="audio" audioRole="effects"');
  });

  test("preserves muted audio while reporting the processing that cannot travel", async () => {
    const compiled = await plan(`<Sequence id="main"><Storyline><Gap duration="2s"/></Storyline>
      <Audio ref="sound" role="bed" mute={true} fadeIn="0.5s" autoLevel={0.9} under="dialogue"/>
    </Sequence>`);
    const fcp = exportFcpXml(compiled, options);
    expect(fcp.unsupported).toEqual(["main:audio:0 uses audio auto-leveling, audio ducking that native export does not support yet."]);
    expect(fcp.content).toContain('srcEnable="audio" audioRole="music" enabled="0"');
    expect(fcp.content).toContain('<adjust-volume amount="-20dB"><param name="amount"><fadeIn type="linear" duration="1/2s"/>');
    expect(fcp.content).not.toContain("inf");
    expect(exportPremiereXml(compiled, options).content).toContain("<name>Level</name><value>0</value>");
  });

  test("muting a camera clip disables just its sound and keeps the picture and level", async () => {
    const compiled = await plan(`<Sequence id="main"><Storyline><Clip ref="first" range="1s..3s" gain={0.5} mute={true}/></Storyline></Sequence>`);
    const result = exportFcpXml(compiled, options);
    expect(result.content).toContain('srcEnable="video"');
    expect(result.content).not.toContain('enabled="0"');
    expect(result.content).toContain('<adjust-volume amount="-6.0206dB"/>');
  });

  test("connects a bed and beat effect at the playing shot's local time without rounding sound to video frames", async () => {
    const compiled = await plan(`<Sequence id="main"><Storyline><Gap duration="1s"/><Clip ref="first" range="3s..6s" gain={0.5}/></Storyline>
      <Beat id="hit" at="2s"/>
      <Audio ref="sound" role="music" offset="1s" range="1s..4s" fadeIn="0.25s" fadeOut="0.5s"/>
      <Audio ref="sound" role="sfx" on="hit" offset="0.01s" range="0.125s..0.625s" gain={1}/>
    </Sequence>`);
    const result = exportFcpXml(compiled, options);
    expect(result.unsupported).toEqual([]);
    const library = child(child(xmlTree(result.content), "fcpxml"), "library");
    const sequence = child(child(child(library, "event"), "project"), "sequence");
    const main = child(child(sequence, "spine"), "asset-clip");
    expect(child(main, "adjust-volume").attributes.amount).toBe("-6.0206dB");
    const connected = children(main, "asset-clip");
    expect(connected.map(clip => clip.attributes)).toMatchObject([
      { audioRole: "music", lane: "-1", start: "1s", duration: "3s", offset: "3s", srcEnable: "audio" },
      { audioRole: "effects", lane: "-2", start: "1/8s", duration: "1/2s", offset: "401/100s", srcEnable: "audio" }
    ]);
    const volume = child(connected[0]!, "adjust-volume");
    expect(volume.attributes.amount).toBe("-20dB");
    const param = child(volume, "param");
    expect(child(param, "fadeIn").attributes.duration).toBe("1/4s");
    expect(child(param, "fadeOut").attributes.duration).toBe("1/2s");
  });

  test("keeps silent footage picture-only and standalone sound out of video tracks", async () => {
    const compiled = await plan(`<Sequence id="main"><Storyline><Clip id="spoken" ref="first" range="0s..2s" audio="off"/><Clip ref="silent" range="0s..2s"/></Storyline><Audio ref="sound" role="voiceover" range="1s..3s" gain={1}/></Sequence>`);
    const result = exportPremiereXml(compiled, options);
    expect(result.unsupported).toEqual([]);
    const streams = media(result.content);
    verifyLinks(streams);
    expect(children(child(streams, "video"), "track").flatMap(track => children(track, "clipitem"))).toHaveLength(2);
    const audio = children(child(streams, "audio"), "track").flatMap(track => children(track, "clipitem"));
    expect(audio).toHaveLength(1);
    expect(child(child(audio[0]!, "file"), "pathurl").text).toContain("sound.wav");
    expect(edits(child(child(streams, "audio"), "track"))).toEqual([{ start: 0, end: 60, in: 30, out: 90 }]);
  });

  test("keeps overlapping picture and sound in independent tracks with accurate link positions", async () => {
    const compiled = await plan(`<Sequence id="main"><Storyline><Clip id="spoken" ref="first" range="0s..4s"/></Storyline><Clip ref="first" on="spoken" offset="1s" range="0s..2s"/><Audio ref="sound" role="music" range="0s..4s"/></Sequence>`);
    const result = exportPremiereXml(compiled, options);
    expect(result.unsupported).toEqual([]);
    const streams = media(result.content);
    verifyLinks(streams);
    expect(children(child(streams, "video"), "track")).toHaveLength(2);
    expect(children(child(streams, "audio"), "track")).toHaveLength(2);
    expect(result.content).toContain("<effectid>audiolevels</effectid>");
    expect(result.content).toContain("<value>0.1</value>");
  });

  test("declares the complete referenced source when its first edit is silent and duration facts are absent", async () => {
    const compiled = compile(await loadProject("/project/main.vml", memoryHost({
      "/project/main.vml": `<Asset id="take" file="/media/take.mp4"/><Sequence id="main"><Storyline><Clip ref="take" range="0s..1s" audio="off"/><Clip ref="take" range="3s..4s"/></Storyline></Sequence>`
    })));
    const result = exportPremiereXml(compiled, { mediaRoot: "/wrong-root" });
    expect(result.unsupported).toEqual([]);
    const streams = media(result.content);
    const first = child(child(child(streams, "video"), "track"), "clipitem");
    const file = child(first, "file");
    expect(child(file, "duration").text).toBe("120");
    expect(child(file, "pathurl").text).toBe("file:///media/take.mp4");
    expect(child(child(file, "media"), "audio")).toBeDefined();
    expect(children(child(child(streams, "audio"), "track"), "clipitem")).toHaveLength(1);
    verifyLinks(streams);
  });

  test("continues reporting authored channel/routing and mix controls", async () => {
    const compiled = await plan(`<Sequence id="main"><Bus id="custom"/><Storyline><Clip ref="first" range="0s..2s" bus="custom" channels="1" pan={0.5}/></Storyline><Audio ref="sound" role="music" fadeIn="1s"/></Sequence>`);
    const result = exportPremiereXml(compiled, options);
    expect(result.unsupported.join(" ")).toMatch(/channel selection\/audio routing/);
    expect(result.unsupported.join(" ")).toMatch(/fade|mix/);
  });
});
