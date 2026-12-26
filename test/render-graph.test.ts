import { describe, expect, test } from "vitest";
import { compile, constantTimeMap, layerAnimationContext, loadProject, playedStretches, sourceAt, toRenderGraph, type CaptionsDeclaration, type CompiledPlan, type PlanOperation, type Rational, type RenderLayer, type SourceRange } from "../src/index.js";
import { add, rational } from "../src/rational.js";
import { memoryHost, projectFile } from "./helpers.js";

const sourceMap: SourceRange = {
  file: "main.vml",
  start: { line: 1, column: 1, offset: 0 },
  end: { line: 1, column: 1, offset: 0 }
};

describe("constant-rate media timing", () => {
  async function renderSource(items: string[]) {
    const entry = projectFile("/project", "main.vml");
    const source = `<Asset id="take" file="./take.mov" /><Sequence id="main"><Storyline>${items.join("\n")}</Storyline></Sequence>`;
    const graph = await loadProject(entry, memoryHost({ [entry]: source }));
    return toRenderGraph(compile(graph, { assets: { take: { duration: "20s" } } }));
  }

  test("four source seconds at half speed play as eight seconds of both picture and sound", async () => {
    const graph = await renderSource(['<Clip ref="take" range="2s..6s" speed="50%" />']);
    const audio = graph.layers.find((layer) => layer.kind === "audio");
    const video = graph.layers.find((layer) => layer.kind === "video");
    expect(audio?.timeline).toMatchObject({ startFrame: 0, durationInFrames: graph.durationInFrames });
    expect(video?.timeline).toMatchObject({ startFrame: 0, durationInFrames: graph.durationInFrames });
    expect(graph.durationInFrames / graph.fps).toBe(8);
    for (const layer of [audio, video]) {
      expect(layer?.media).toMatchObject({ playbackRate: 0.5, trimBefore: 2 * graph.fps, trimAfter: 6 * graph.fps });
    }
  });

  test("a still on a beat, which has no length, can be drawn at any frame it shows", async () => {
    const entry = projectFile("/project", "main.vml");
    const source = `<Asset id="pano" file="./pano.jpg" /><Sequence id="main"><Storyline><Gap duration="3s" /></Storyline><Beat id="start" at="0s" /><Image ref="pano" on="start" duration="3s" /></Sequence>`;
    const plan = compile(await loadProject(entry, memoryHost({ [entry]: source })));
    const layer = toRenderGraph(plan).layers.find(({ kind }) => kind === "image")!;
    expect(layerAnimationContext(layer, rational(2), plan.profile).context.source).toEqual(rational(0));
  });

  test("J/L source extensions are stretched with the clip's rate", async () => {
    const graph = await renderSource(['<Gap duration="3s" />', '<Clip ref="take" range="2s..6s" speed="50%" class="jcut-0.5 lcut-0.25" />']);
    const audio = graph.layers.find((layer) => layer.kind === "audio");
    expect(audio?.timeline.startFrame).toBe(2 * graph.fps);
    expect(audio?.timeline.durationInFrames).toBe(9.5 * graph.fps);
    expect(audio?.media).toMatchObject({ playbackRate: 0.5, trimBefore: Math.round(1.5 * graph.fps), trimAfter: Math.round(6.25 * graph.fps) });
  });

  test("J-cut before timeline zero advances the source trim instead of replaying pre-roll", async () => {
    const graph = await renderSource(['<Clip ref="take" range="2s..6s" speed="50%" class="jcut-0.5" />']);
    const audio = graph.layers.find((layer) => layer.kind === "audio");
    expect(audio?.timeline).toMatchObject({ startFrame: 0, durationInFrames: 8 * graph.fps });
    expect(audio?.media).toMatchObject({ playbackRate: 0.5, trimBefore: 2 * graph.fps, trimAfter: 6 * graph.fps });
  });

  test("sound a reversed clip leads with before timeline zero is cut off the end of the source, which plays first", async () => {
    const graph = await renderSource(['<Clip ref="take" range="2s..4s" playback="reverse" class="lcut-0.5" />']);
    const [audio, video] = ["audio", "video"].map((kind) => graph.layers.find((layer) => layer.kind === kind));
    for (const layer of [audio, video]) {
      expect(layer?.timeline).toMatchObject({ startFrame: 0, durationInFrames: 2 * graph.fps });
      expect(sourceAt(layer!.media!.timeMap!, rational(0))).toEqual(rational(4));
    }
  });
});

describe("sequence and source clocks", () => {
  test("nested audio routes through one scoped mono master with an owning envelope clock", async () => {
    const entry = projectFile("/project", "main.vml");
    const child = projectFile("/project", "child.vml");
    const source = await loadProject(entry, memoryHost({
      [entry]: 'import Child from "./child.vml"\n<Asset id="take" file="./take.mov" /><Sequence id="main"><Storyline><Child range="1s..3s" speed="50%" /></Storyline></Sequence>',
      [child]: '<Sequence id="child" audioChannels={1} sampleRate={44100}><Bus id="master" gain={0.5} limiter={0.8} /><Bus id="speech" route="master" gain={0.75} /><Storyline><Clip ref="take" range="0s..4s" bus="speech" /></Storyline></Sequence>'
    }));
    const plan = compile(source, { assets: { take: { duration: "10s" } } });
    const instance = plan.sequences.find((sequence) => sequence.id === "main")?.operations[0];
    if (!instance) throw new Error("Expected nested instance");
    const graph = toRenderGraph(plan, { sequenceId: "main" });
    const master = graph.audioGraph?.buses.find((bus) => bus.id === `${instance.id}/master`);
    const speech = graph.audioGraph?.buses.find((bus) => bus.id === `${instance.id}/speech`);
    expect(master).toMatchObject({ channels: 1, gain: 0.5, limiter: { ceiling: 0.8 }, clock: { startTime: rational(0), sampleRate: 44100 } });
    expect(speech).toMatchObject({ channels: 1, route: `${instance.id}/master`, gain: 0.75 });
    expect(graph.layers.find((layer) => layer.kind === "audio")?.mix).toMatchObject({ bus: `${instance.id}/speech`, volume: 1 });
    if (!master?.clock) throw new Error("Child master lost its owning clock");
    expect(sourceAt(master.clock.timeMap, rational(0))).toEqual(rational(1));
    expect(sourceAt(master.clock.timeMap, rational(4))).toEqual(rational(3));
  });

  test("nested range and speed compose onto child source and animation clocks", async () => {
    const entry = projectFile("/project", "main.vml");
    const child = projectFile("/project", "child.vml");
    const graph = await loadProject(entry, memoryHost({
      [entry]: 'import Child from "./child.vml"\n<Sequence id="main" fps="24"><Storyline><Child range="1s..3s" speed="50%" /></Storyline></Sequence>',
      [child]: '<Asset id="take" file="./take.mov" /><Sequence id="child" fps="24"><Storyline><Clip ref="take" range="2s..6s" /></Storyline></Sequence>'
    }));
    const rendered = toRenderGraph(compile(graph, { assets: { take: { duration: "10s" } } }), { sequenceId: "main" });
    const video = rendered.layers.find((layer) => layer.kind === "video");
    const audio = rendered.layers.find((layer) => layer.kind === "audio");
    expect(rendered.durationInFrames).toBe(96);
    expect(video?.timeline).toMatchObject({ startFrame: 0, durationInFrames: 96, startTime: rational(0), duration: rational(4) });
    expect(video?.media).toMatchObject({ playbackRate: 0.5, sourceStartTime: rational(3) });
    expect(audio?.timeline.durationInFrames).toBe(96);
    expect(audio?.media).toMatchObject({ playbackRate: 0.5, sourceStartTime: rational(3), trimBefore: 72, trimAfter: 120 });
    expect(audio?.animationContext?.localDuration).toEqual(rational(4));
  });

  test("a nested sequence with another frame rate or canvas is a source error", async () => {
    const entry = projectFile("/project", "main.vml");
    const child = projectFile("/project", "child.vml");
    for (const settings of ['fps="60"', 'size="1280x720"']) {
      const graph = await loadProject(entry, memoryHost({
        [entry]: 'import Child from "./child.vml"\n<Sequence id="main" fps="24" size="1920x1080"><Storyline><Child /></Storyline></Sequence>',
        [child]: `<Sequence id="child" fps="24" size="1920x1080" ${settings.startsWith("fps") ? "" : ""}><Storyline><Gap duration="1s" /></Storyline></Sequence>`.replace('fps="24" size="1920x1080" ', settings.startsWith("fps") ? `${settings} size="1920x1080" ` : `fps="24" ${settings} `)
      }));
      expect(() => compile(graph)).toThrow("A nested sequence shares its parent's frame rate and canvas.");
    }
  });

  test("the selected sequence's output profile controls the render graph", async () => {
    const entry = projectFile("/project", "main.vml");
    const source = '<Asset id="take" file="./take.mov" /><Sequence id="main" fps="24" size="1280x720"><Storyline><Clip ref="take" range="0s..1s" /></Storyline></Sequence>';
    const graph = await loadProject(entry, memoryHost({ [entry]: source }));
    const plan = compile(graph, { assets: { take: { duration: "10s" } } });
    expect(plan.profile.frameRate).toEqual(rational(30));
    const rendered = toRenderGraph(plan);
    expect(rendered).toMatchObject({ fps: 24, width: 1280, height: 720, durationInFrames: 24, profile: { frameRate: rational(24) } });
  });

  test("unknown source frame rate stays unknown even when the sequence has a frame rate", async () => {
    const entry = projectFile("/project", "main.vml");
    const source = '<Asset id="take" file="./take.mov" /><Sequence id="main" fps="24"><Storyline><Clip ref="take" range="0s..1s" /></Storyline></Sequence>';
    const graph = await loadProject(entry, memoryHost({ [entry]: source }));
    const layer = toRenderGraph(compile(graph, { assets: { take: { duration: "10s" } } })).layers.find((candidate) => candidate.kind === "video");
    expect(layer?.media?.sourceFrameRate).toBeUndefined();
  });
});

function captionedClip(id: string, sequenceId: string, start: number, captionStarts: Rational[]): PlanOperation {
  return {
    id,
    kind: "clip",
    sequenceId,
    track: "storyline",
    lane: 0,
    start: rational(start),
    duration: rational(4),
    source: { assetId: "take", file: "./take.mov", range: { start: rational(0), end: rational(4) } },
    media: { video: { start: rational(0), end: rational(4) }, audio: { start: rational(0), end: rational(4) } },
    captions: captionStarts.map((captionStart, index) => ({
      text: `word${index}`,
      start: captionStart,
      duration: rational(1, 2),
      sourceMap
    })),
    effects: [],
    origin: { file: "main.vml", sourceRange: sourceMap, kind: "clip", id },
    sourceMap
  };
}

const captionsDeclaration: CaptionsDeclaration = { component: "captions", wordsPerChunk: 1, defaultOn: true, props: {}, sourceMap };

const nestedSequence: PlanOperation = {
  id: "sequence/child",
  kind: "sequence",
  sequenceId: "main",
  track: "storyline",
  lane: 0,
  refSequenceId: "child",
  start: rational(2),
  duration: rational(7),
  effects: [],
  origin: { file: "main.vml", sourceRange: sourceMap, kind: "sequence", id: "sequence/child" },
  sourceMap
};

const tracks = [
  { id: "storyline", role: "storyline" as const },
  { id: "captions", role: "captions" as const }
];

function planWith(sequences: CompiledPlan["sequences"]): CompiledPlan {
  return {
    version: "vml/plan@3",
    sourceHash: "sha256:source",
    factsHash: "sha256:facts",
    mediaHash: "sha256:media",
    planHash: "sha256:plan",
    profile: { frameRate: rational(24), width: 1920, height: 1080 },
    root: "main",
    sequences
  };
}

function captionLayers(plan: CompiledPlan): RenderLayer[] {
  return toRenderGraph(plan).layers.filter((layer) => layer.kind === "caption");
}

function captionFrames(plan: CompiledPlan): number[] {
  return captionLayers(plan).map((layer) => layer.timeline.startFrame);
}

describe("render graph caption placement", () => {
  test("nested trim and speed map exact caption word edges before quantization", () => {
    const nested = { ...nestedSequence, start: rational(0), duration: rational(2), timeMap: constantTimeMap({ start: rational(1, 4), end: rational(5, 4) }, rational(1, 2)) };
    const clip = captionedClip("child-clip", "child", 0, [rational(0), rational(1, 2), rational(1)]);
    const plan = planWith([
      { id: "main", duration: rational(2), hooks: [], markers: [], tracks, captions: { ...captionsDeclaration, wordsPerChunk: 2 }, operations: [nested] },
      { id: "child", duration: rational(4), hooks: [], markers: [], tracks, operations: [clip] }
    ]);
    const captions = captionLayers(plan);
    expect(captions.map((layer) => [layer.timeline.startFrame, layer.timeline.durationInFrames])).toEqual([[0, 36], [36, 12]]);
    expect(captions[0]?.words).toEqual([
      { text: "word0", startFrame: 0, durationInFrames: 12, startTime: rational(0), duration: rational(1, 2) },
      { text: "word1", startFrame: 12, durationInFrames: 24, startTime: rational(1, 2), duration: rational(1) }
    ]);
  });

  test("places captions at their absolute sequence time, not offset by the operation start", () => {
    const plan = planWith([
      {
        id: "main",
        duration: rational(8),
        hooks: [],
        markers: [],
        tracks,
        captions: captionsDeclaration,
        operations: [captionedClip("clip/one", "main", 4, [rational(9, 2), rational(5)])]
      }
    ]);

    expect(captionFrames(plan)).toEqual([108, 120]);
  });

  test("drops off-sequence caption spans while retaining a visible negative-start fragment", () => {
    const plan = planWith([{ id: "main", duration: rational(8), hooks: [], markers: [], tracks, captions: captionsDeclaration,
      operations: [captionedClip("clip/one", "main", 0, [rational(-1), rational(-1, 8)])] }]);
    const captions = captionLayers(plan);
    expect(captions).toHaveLength(1);
    expect(captions[0]?.timeline.startFrame).toBe(0);
    expect(captions[0]?.timeline.duration?.num).toBeGreaterThan(0);
  });

  test("offsets nested-sequence captions by the parent offset only", () => {
    const plan = planWith([
      { id: "main", duration: rational(9), hooks: [], markers: [], tracks, captions: captionsDeclaration, operations: [nestedSequence] },
      {
        id: "child",
        duration: rational(7),
        hooks: [],
        markers: [],
        tracks,
        operations: [captionedClip("clip/child", "child", 3, [rational(7, 2)])]
      }
    ]);

    expect(captionFrames(plan)).toEqual([132]);
  });

  test("emits no caption layers when the target sequence declares no <Captions>", () => {
    const plan = planWith([
      {
        id: "main",
        duration: rational(8),
        hooks: [],
        markers: [],
        tracks,
        operations: [captionedClip("clip/one", "main", 4, [rational(9, 2), rational(5)])]
      }
    ]);

    expect(captionLayers(plan)).toEqual([]);
  });

  test("chunks by the declared wordsPerChunk and carries component + relative word frames", () => {
    const [first, second] = captionLayers(chunkedPlan());

    expect(first?.text).toBe("word0 word1");
    expect(first?.component).toEqual({ name: "creator-bold", props: { accent: "#fff" } });
    expect(first?.timeline.startFrame).toBe(108);
    expect(first?.words).toEqual([
      { text: "word0", startFrame: 0, durationInFrames: 12, startTime: rational(0), duration: rational(1, 2) },
      { text: "word1", startFrame: 12, durationInFrames: 12, startTime: rational(1, 2), duration: rational(1, 2) }
    ]);
    expect(second?.timeline.startFrame).toBe(132);
    expect(second?.words).toEqual([{ text: "word2", startFrame: 0, durationInFrames: 12, startTime: rational(0), duration: rational(1, 2) }]);
  });

  test("caption layer ids are chunk-indexed", () => {
    expect(captionLayers(chunkedPlan()).map((layer) => layer.id)).toEqual(["clip/one:caption:0", "clip/one:caption:1"]);
  });

  test("nested sequence captions follow the root declaration", () => {
    const child = {
      id: "child",
      duration: rational(7),
      hooks: [],
      markers: [],
      tracks,
      captions: { component: "child-captions", wordsPerChunk: 3, defaultOn: true, props: {}, sourceMap },
      operations: [captionedClip("clip/child", "child", 3, [rational(7, 2), rational(4), rational(9, 2)])]
    };
    const declared = planWith([
      { id: "main", duration: rational(9), hooks: [], markers: [], tracks, captions: captionsDeclaration, operations: [nestedSequence] },
      child
    ]);
    const undeclared = planWith([
      { id: "main", duration: rational(9), hooks: [], markers: [], tracks, operations: [nestedSequence] },
      child
    ]);

    expect(captionLayers(declared).map((layer) => layer.component?.name)).toEqual(["captions", "captions", "captions"]);
    expect(captionLayers(undeclared)).toEqual([]);
  });
});

/** 24 fps, three half-second words at 4.5s / 5s / 5.5s, grouped two per caption. */
function chunkedPlan(): CompiledPlan {
  return planWith([
    {
      id: "main",
      duration: rational(8),
      hooks: [],
      markers: [],
      tracks,
      captions: { component: "creator-bold", wordsPerChunk: 2, defaultOn: true, props: { accent: "#fff" }, sourceMap },
      operations: [captionedClip("clip/one", "main", 4, [rational(9, 2), rational(5), rational(11, 2)])]
    }
  ]);
}

function storylineClip(index: number, start: Rational, duration: Rational): PlanOperation {
  const id = `clip/${index}`;
  return {
    id,
    kind: "clip",
    sequenceId: "main",
    track: "storyline",
    lane: 0,
    start,
    duration,
    source: { assetId: "take", file: "./take.mov", range: { start: rational(0), end: duration } },
    effects: [],
    origin: { file: "main.vml", sourceRange: sourceMap, kind: "clip", id },
    sourceMap
  };
}

/** A storyline whose clips abut exactly in rational time, at an arbitrary frame rate. */
function storylinePlan(frameRate: Rational, durations: Rational[], offset = rational(0)): CompiledPlan {
  let cursor = offset;
  const operations = durations.map((duration, index) => {
    const operation = storylineClip(index, cursor, duration);
    cursor = add(cursor, duration);
    return operation;
  });
  return {
    ...planWith([{ id: "main", duration: cursor, hooks: [], markers: [], tracks, operations }]),
    profile: { frameRate, width: 1920, height: 1080 }
  };
}

function storylineFrames(plan: CompiledPlan): Array<{ startFrame: number; endFrame: number }> {
  return toRenderGraph(plan)
    .layers.filter((layer) => layer.timeline.trackId === "storyline")
    .map((layer) => ({
      startFrame: layer.timeline.startFrame,
      endFrame: layer.timeline.startFrame + layer.timeline.durationInFrames
    }));
}

describe("render graph frame quantization", () => {
  test("abutting operations abut in frames instead of leaving a one-frame black gap", () => {
    // Half-open sample spans begin at ceil(6.18 * 30) and meet at ceil(7.22 * 30).
    const [first, second] = storylineFrames(
      storylinePlan(rational(30), [rational(26, 25), rational(1)], rational(309, 50))
    );
    expect(first?.startFrame).toBe(186);
    expect(second?.startFrame).toBe(217);
    expect(first?.endFrame).toBe(second?.startFrame);
  });

  test("a clip's source window spans as many frames as its timeline layer", () => {
    // Half-open timeline samples cover frames111..503. Legacy trim projections retain the same span.
    const clip = storylineClip(0, rational(92, 25), rational(13107, 1000));
    const plan: CompiledPlan = {
      ...planWith([{ id: "main", duration: rational(16787, 1000), hooks: [], markers: [], tracks, operations: [{ ...clip, source: { assetId: "take", file: "./take.mov", range: { start: rational(6222, 125), end: rational(62883, 1000) } } }] }]),
      profile: { frameRate: rational(30), width: 1920, height: 1080 }
    };
    const [layer] = toRenderGraph(plan).layers.filter((candidate) => candidate.timeline.trackId === "storyline");
    expect(layer?.timeline.durationInFrames).toBe(393);
    expect(layer?.media).toMatchObject({ trimBefore: 1493, trimAfter: 1886 });
  });

  test("a storyline of awkward rational durations has no gaps, no overlaps, and ends on the graph duration", () => {
    const durations = [rational(26, 25), rational(37, 50), rational(111, 100), rational(49, 25), rational(83, 50)];
    for (const frameRate of [rational(30), rational(24000, 1001)]) {
      const plan = storylinePlan(frameRate, durations);
      const frames = storylineFrames(plan);
      expect(frames).toHaveLength(durations.length);
      for (const [index, frame] of frames.entries()) {
        if (index === 0) continue;
        expect(frame.startFrame).toBe(frames[index - 1]?.endFrame);
      }
      expect(frames.at(-1)?.endFrame).toBe(toRenderGraph(plan).durationInFrames);
    }
  });
});

describe("a file that holds a stretch of its source", () => {
  async function graphs(items: string[]) {
    const entry = projectFile("/project", "main.vml");
    const source = `<Asset id="take" file="./take.mov" /><Sequence id="main"><Storyline>${items.join("\n")}</Storyline></Sequence>`;
    const plan = compile(await loadProject(entry, memoryHost({ [entry]: source })), { assets: { take: { duration: "60s" } } });
    return { whole: toRenderGraph(plan), stretch: toRenderGraph(plan, { fileStretches: { take: [{ file: "./take.40.mp4", start: rational(40), end: rational(55) }] } }) };
  }

  test("picture and sound read the file that much earlier, and animation keeps the source clock", async () => {
    const { whole, stretch } = await graphs(['<Clip ref="take" range="42s..45s" />', '<Clip ref="take" range="50s..51s" speed="50%" />']);
    expect(stretch.layers).toHaveLength(whole.layers.length);
    for (const [index, layer] of stretch.layers.entries()) {
      const before = whole.layers[index]!;
      if (!before.media || !layer.media) throw new Error("Expected media layers");
      expect(layer.timeline).toEqual(before.timeline);
      expect(layer.media.file).toBe("./take.40.mp4");
      expect(layer.media.stretch).toBe("./take.40.mp4");
      expect(layer.media.trimBefore).toBe(before.media.trimBefore - 40 * whole.fps);
      expect(layer.media.trimAfter).toBe(before.media.trimAfter! - 40 * whole.fps);
      const map = layer.media.timeMap!;
      expect(sourceAt(map, rational(0))).toEqual(add(sourceAt(before.media.timeMap!, rational(0)), rational(-40)));
      expect(layer.animationContext?.sourceTimeMap).toEqual(before.animationContext?.sourceTimeMap ?? before.media.timeMap);
    }
  });

  test("other assets are read as they are", async () => {
    const entry = projectFile("/project", "main.vml");
    const source = '<Asset id="take" file="./take.mov" /><Asset id="other" file="./other.mov" /><Sequence id="main"><Storyline><Clip ref="take" range="42s..45s" /><Clip ref="other" range="2s..3s" /></Storyline></Sequence>';
    const plan = compile(await loadProject(entry, memoryHost({ [entry]: source })), { assets: { take: { duration: "60s" }, other: { duration: "10s" } } });
    const whole = toRenderGraph(plan);
    const stretch = toRenderGraph(plan, { fileStretches: { take: [{ file: "./take.40.mp4", start: rational(40), end: rational(50) }] } });
    const others = (graph: typeof whole) => graph.layers.filter((layer) => layer.media?.assetId === "other");
    expect(others(stretch)).toEqual(others(whole));
  });

  test("each layer reads the stretch that holds what it plays, and a span no stretch holds is an error", async () => {
    const entry = projectFile("/project", "main.vml");
    const source = '<Asset id="take" file="./take.mov" /><Sequence id="main"><Storyline><Clip ref="take" range="18s..30s" /><Clip ref="take" range="656s..671s" /></Storyline></Sequence>';
    const plan = compile(await loadProject(entry, memoryHost({ [entry]: source })), { assets: { take: { duration: "1423s" } } });
    const early = { file: "./take.early.mp4", start: rational(17), end: rational(31) };
    const late = { file: "./take.late.mp4", start: rational(655), end: rational(672) };

    const graph = toRenderGraph(plan, { fileStretches: { take: [early, late] } });
    const files = graph.layers.filter((layer) => layer.media).map((layer) => [layer.media!.file, layer.media!.trimBefore]);
    expect(new Set(files.map(([file]) => file))).toEqual(new Set(["./take.early.mp4", "./take.late.mp4"]));
    // Each clip starts a second into its stretch.
    for (const [, trimBefore] of files) expect(trimBefore).toBe(graph.fps);

    const faded = compile(await loadProject(entry, memoryHost({ [entry]: source.replace('"18s..30s" />', '"18s..30s" /><Transition kind="crossfade" duration="1s" />') })), { assets: { take: { duration: "1423s" } } });
    const pictures = toRenderGraph(faded, { fileStretches: { take: [early, late] } }).layers.filter((layer) => layer.media?.stream === "visual");
    // The second clip's transition starts half a second before it.
    expect(pictures.map((layer) => layer.media?.timeMap && sourceAt(layer.media.timeMap, rational(0)))).toEqual([rational(1), rational(1, 2)]);

    expect(() => toRenderGraph(plan, { fileStretches: { take: [early] } })).toThrow(/plays 656s–671s of asset "take", which none of its stretches holds/);
  });
});

describe("the stretches a graph plays", () => {
  test("every span of each asset, widened by the handle and merged when close", async () => {
    const entry = projectFile("/project", "main.vml");
    const source = '<Asset id="take" file="./take.mov" /><Asset id="shot" file="./shot.mov" /><Sequence id="main"><Storyline><Clip ref="take" range="18s..30s" /><Clip ref="take" range="33s..40s" /><Clip ref="shot" range="0.5s..2s" /><Clip ref="take" range="656s..671s" /></Storyline></Sequence>';
    const plan = compile(await loadProject(entry, memoryHost({ [entry]: source })), { assets: { take: { duration: "1423s" }, shot: { duration: "10s" } } });

    expect(playedStretches(toRenderGraph(plan), { handle: 1, join: 5, lead: () => 0 })).toEqual({
      take: [{ start: 17, end: 41 }, { start: 655, end: 672 }],
      shot: [{ start: 0, end: 3 }],
    });
  });

  test("gives the handles only what the longest stretch leaves, and keeps apart what would be longer together", async () => {
    const entry = projectFile("/project", "main.vml");
    const played = async (...ranges: string[]) => {
      const source = `<Asset id="take" file="./take.mov" /><Sequence id="main"><Storyline>${ranges.map((range) => `<Clip ref="take" range="${range}" />`).join("")}</Storyline></Sequence>`;
      const plan = compile(await loadProject(entry, memoryHost({ [entry]: source })), { assets: { take: { duration: "1423s" } } });
      return playedStretches(toRenderGraph(plan), { handle: 0.5, join: 5, lead: () => 14, longest: 300 }).take;
    };
    expect(await played("30s..320s")).toEqual([{ start: 21, end: 320.5 }]);
    expect(await played("30s..330s")).toEqual([{ start: 30, end: 330 }]);
    expect(await played("30.5s..329.75s")).toEqual([{ start: 30, end: 330 }]);
    expect(await played("30s..40s")).toEqual([{ start: 15.5, end: 40.5 }]);
    expect(await played("30s..200s", "202s..400s")).toEqual([{ start: 15.5, end: 200.5 }, { start: 187.5, end: 400.5 }]);
  });

  test("excludes Image layers from playedStretches and fileStretch rewriting so still photos are never excerpted", async () => {
    const entry = projectFile("/project", "main.vml");
    const source = [
      '<Output profile="portrait-4x5-1080p30" />',
      '<Asset id="photo" file="./media/photo.jpg" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Image ref="photo" duration="3s" />',
      '  </Storyline>',
      '</Sequence>',
    ].join("\n");
    const plan = compile(await loadProject(entry, memoryHost({ [entry]: source })), {
      assets: { photo: { hasVideo: true, hasAudio: false, width: 1080, height: 1350 } },
    });

    const graph = toRenderGraph(plan);
    expect(playedStretches(graph, { handle: 1, join: 5, lead: () => 0 })).toEqual({});
    // Passing fileStretches for another asset leaves the Image layer untouched.
    const withStretches = toRenderGraph(plan, { fileStretches: { photo: [] } });
    const imageLayer = withStretches.layers.find((layer) => layer.kind === "image");
    expect(imageLayer?.media?.file).toBe("./media/photo.jpg");
  });
});
