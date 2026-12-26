import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import { compile, exportFcpXml, exportPremiereProject, exportPremiereXml, type CompiledPlan } from "../src/index.js";
import { rational } from "../src/rational.js";
import { loadFixture } from "./helpers.js";

function mediaPlan(): CompiledPlan {
  const sourceMap = { file: "main.vml", start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } };
  return {
    version: "vml/plan@3",
    sourceHash: "sha256:source",
    factsHash: "sha256:facts",
    mediaHash: "sha256:media",
    planHash: "sha256:plan",
    profile: { frameRate: rational(24), width: 1920, height: 1080 },
    root: "main",
    sequences: [
      {
        id: "main",
        duration: rational(6),
        hooks: [],
        markers: [],
        tracks: [
          { id: "storyline", role: "storyline" },
          { id: "graphics", role: "graphics" },
          { id: "captions", role: "captions" },
          { id: "audio", role: "audio" }
        ],
        captions: { component: "captions", wordsPerChunk: 1, defaultOn: true, props: {}, sourceMap },
        operations: [
          {
            id: "clip/main&one",
            kind: "clip",
            sequenceId: "main",
            track: "storyline",
            lane: 0,
            start: rational(0),
            duration: rational(4),
            source: {
              assetId: "take&1",
              file: "./media/take & one.mov",
              range: { start: rational(10), end: rational(14) }
            },
            captions: [
              {
                text: "Caption <one> & \"quoted\"",
                start: rational(1),
                duration: rational(1),
                sourceMap
              }
            ],
            media: { video: { start: rational(10), end: rational(14) }, audio: { start: rational(10), end: rational(14) } },
            effects: [],
            origin: { file: "main.vml", sourceRange: sourceMap, kind: "clip", id: "clip/main&one" },
            sourceMap
          },
          {
            id: "title:two",
            kind: "title",
            sequenceId: "main",
            track: "connected",
            lane: 1,
            anchorId: "clip/main&one",
            start: rational(1),
            duration: rational(2),
            text: "Title & overlay",
            effects: [],
            origin: { file: "main.vml", sourceRange: sourceMap, kind: "title", id: "title:two" },
            sourceMap
          },
          {
            id: "gap:three",
            kind: "gap",
            sequenceId: "main",
            track: "storyline",
            lane: 0,
            start: rational(4),
            duration: rational(2),
            effects: [],
            origin: { file: "main.vml", sourceRange: sourceMap, kind: "gap" },
            sourceMap
          }
        ]
      }
    ]
  };
}

/** The rules of FCPXML 1.10 that this exporter has broken before. */
function fcpxmlStructureErrors(xml: string): string[] {
  const errors: string[] = [];
  const ids = (element: string) => new Set([...xml.matchAll(new RegExp(`<${element} id="([^"]+)"`, "g"))].map((match) => match[1]));
  const refs = (element: string, attribute: string) => [...xml.matchAll(new RegExp(`<${element}\\b([^>]*)>`, "g"))].map((match) => match[1]?.match(new RegExp(`\\b${attribute}="([^"]+)"`))?.[1]);

  for (const [, attributes, body] of xml.matchAll(/<asset\b([^>]*?)(?:\/>|>([\s\S]*?)<\/asset>)/g)) {
    if (/\bsrc=/.test(attributes ?? "")) errors.push("an asset carries src itself; FCPXML 1.10 reads it from a media-rep child");
    if (!/<media-rep\b[^>]*\bsrc="[^"]+"/.test(body ?? "")) errors.push("an asset has no media-rep with a src");
  }
  for (const ref of refs("asset-clip", "ref")) if (!ref || !ids("asset").has(ref)) errors.push(`asset-clip ref "${ref}" is not an asset`);
  for (const ref of refs("title", "ref")) if (!ref || !ids("effect").has(ref)) errors.push(`title ref "${ref}" is not an effect`);
  for (const ref of refs("sequence", "format")) if (!ref || !ids("format").has(ref)) errors.push(`sequence format "${ref}" is not a format`);
  return errors;
}

describe("native exports", () => {
  test("exports the selected sequence clock and reports newly unsupported intent", () => {
    const plan = mediaPlan(), sequence = plan.sequences[0]!;
    sequence.profile = { frameRate: rational(25), width: 1280, height: 720 };
    sequence.timecodeStart = "01:00:00:00";
    sequence.audioGraph = { sampleRate: 48000, channels: 2, buses: [], master: { pan: -1 } };
    const clip = sequence.operations[0]!;
    clip.timeMap = { segments: [{ start: rational(0), end: rational(4), sourceStart: rational(10), sourceEnd: rational(12) }] };
    clip.visualEffects = [{ kind: "blur", radius: 2 }];
    clip.masks = [{ shape: "ellipse", feather: 0, invert: false }];
    const result = exportFcpXml(plan, { assetSrc: { "take&1": "file:///take.mov" } });
    expect(result.content).toContain('frameDuration="1/25s" width="1280" height="720"');
    expect(result.unsupported.join(" ")).toMatch(/start timecode/);
    expect(result.unsupported.join(" ")).toMatch(/audio output\/routing/);
    expect(result.unsupported.join(" ")).toMatch(/time mapping\/nested trimming, ordered visual effects, authored masks/);
  });
  test("exports FCPXML with connected items, frame-rational timing, escaped text, and identity manifests", () => {
    const result = exportFcpXml(mediaPlan(), {
      assetSrc: { "take&1": "file:///Volumes/Edit/take%20%26%20one.mov" },
      projectName: "Project <VML>"
    });

    expect(result.fileName).toBe("Project_VML.fcpxml");
    expect(result.unsupported).toEqual([]);
    expect(result.content).toContain("<!DOCTYPE fcpxml>");
    expect(result.content).toContain('version="1.10"');
    expect(result.content).toContain('name="Project &lt;VML&gt;"');
    expect(result.content).toContain('<media-rep kind="original-media" src="file:///Volumes/Edit/take%20%26%20one.mov"/>');
    expect(result.content).toContain("vml:id=clip/main%26one;");
    expect(result.content).toContain("vml:id=title:two;");
    expect(result.content).toContain("Caption &lt;one&gt; &amp; &quot;quoted&quot;");
    expect(result.content).toContain('offset="11s"');
  });

  test("exports FCPXML that Final Cut can read: assets name their media, titles name their generator", () => {
    const withTitles = exportFcpXml(mediaPlan(), { mediaRoot: "/Volumes/Edit" });
    const withoutMedia = exportFcpXml(mediaPlan());

    expect(fcpxmlStructureErrors(withTitles.content)).toEqual([]);
    expect(fcpxmlStructureErrors(withoutMedia.content)).toEqual([]);
    expect(withoutMedia.unsupported).toContain("take&1 has no media path.");
    // The authored relative path is kept, encoded so nothing in it reads as a query or fragment.
    expect(withoutMedia.content).toContain('src="./media/take%20%26%20one.mov"');
  });

  test("writes a media path as a file URL that leads back to the same file", () => {
    const result = exportFcpXml(mediaPlan(), { mediaRoot: "/Volumes/Edit Drive/Café & Co #1?" });
    const src = result.content.match(/<media-rep kind="original-media" src="([^"]+)"/)?.[1] ?? "";

    expect(src).toMatch(/^file:\/\/\//);
    expect(src).not.toMatch(/[ <>#?]/);
    expect(fileURLToPath(src.replaceAll("&amp;", "&"))).toBe("/Volumes/Edit Drive/Café & Co #1?/media/take & one.mov");
  });

  test("exports footage whose sound is off as picture-only", () => {
    const plan = mediaPlan();
    const sequence = plan.sequences[0]!;
    const aRoll = sequence.operations[0]!;
    sequence.operations.push({
      ...aRoll,
      id: "broll",
      track: "connected",
      lane: 1,
      anchorId: aRoll.id,
      start: rational(1),
      duration: rational(2),
      captions: [],
      media: { video: { start: rational(0), end: rational(2) } }
    });

    const result = exportFcpXml(plan, { assetSrc: { "take&1": "file:///take.mov" } });

    expect(result.content).toMatch(/<asset-clip [^>]*name="broll"[^>]*srcEnable="video">/);
    expect(result.content).not.toMatch(/<asset-clip [^>]*name="clip\/main&amp;one"[^>]*srcEnable/);
  });

  test("groups exported captions into chunks when the declaration sets wordsPerChunk", () => {
    const plan = mediaPlan();
    const sourceMap = { file: "main.vml", start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } };
    const sequence = plan.sequences[0]!;
    sequence.operations[0]!.captions = [
      { text: "alpha", start: rational(1), duration: rational(1), sourceMap },
      { text: "beta", start: rational(2), duration: rational(1), sourceMap },
      { text: "gamma", start: rational(3), duration: rational(1), sourceMap }
    ];
    sequence.captions = { component: "captions", wordsPerChunk: 2, defaultOn: true, props: {}, sourceMap };

    const result = exportFcpXml(plan, { assetSrc: { "take&1": "file:///take.mov" } });

    expect(result.content).toContain("alpha beta");
    expect(result.content).toContain("gamma");
    expect(result.content).toContain("caption:2;");
    expect(result.content).not.toContain("caption:3;");
  });

  test("omits caption items when the sequence declares no <Captions>", () => {
    const plan = mediaPlan();
    delete plan.sequences[0]!.captions;

    const result = exportFcpXml(plan, { assetSrc: { "take&1": "file:///take.mov" } });

    expect(result.content).not.toContain("caption:");
    expect(result.content).not.toContain("Caption &lt;one&gt;");
  });

  test("surfaces source-less transcript clips and connected-to-gap items instead of silently dropping them", async () => {
    const plan = mediaPlan();
    const first = plan.sequences[0]?.operations[0];
    if (first) {
      delete first.source;
    }
    const result = exportFcpXml(plan, { sequenceId: "main", mediaRoot: "/Volumes/Media" });

    expect(result.content).toContain("<gap");
    expect(result.unsupported.some((item) => item.includes("has no media source"))).toBe(true);
    expect(result.unsupported.some((item) => item.includes("connected to a gap"))).toBe(false);
  });

  test("exports Premiere XMEML with deterministic tracks and VML markers", () => {
    const result = exportPremiereXml(mediaPlan(), {
      assetSrc: { "take&1": "file:///Volumes/Edit/take.mov" },
      projectName: "Premiere VML"
    });

    expect(result.fileName).toBe("Premiere_VML.xml");
    expect(result.content).toContain("<!DOCTYPE xmeml>");
    expect(result.content).toContain("<timebase>24</timebase>");
    expect(result.content).toContain("<marker>");
    expect(result.content).toContain("vml:id=clip/main%26one;");
    expect(result.content).toContain("<track>");
    expect(result.content).toContain("<start>24</start>");
    expect(result.unsupported).toEqual([]);
  });

  test("exports a gzipped Premiere project artifact with parseable XML and identity markers", () => {
    const result = exportPremiereProject(mediaPlan(), {
      assetSrc: { "take&1": "file:///Volumes/Edit/take.mov" },
      projectName: "Premiere Project"
    });
    const raw = gunzipSync(result.content).toString("utf8");

    expect(result.fileName).toBe("Premiere_Project.prproj");
    expect(raw).toContain("<premiere");
    expect(raw).toContain("frameRateNum=\"24\"");
    expect(raw).toContain("vml:id=clip/main%26one;");
    expect(raw).toContain("parent=\"clip/main&amp;one\"");
    expect(result.unsupported).toEqual([]);
  });

  test("fails loudly for unknown sequences and preserves repeated nested sequence identities", async () => {
    const { graph, facts } = await loadFixture();
    const plan = compile(graph, facts);

    expect(() => exportFcpXml(plan, { sequenceId: "missing" })).toThrow('Unknown sequence "missing".');

    const result = exportPremiereXml(plan, { sequenceId: "main", mediaRoot: "/Volumes/Media" });
    expect(result.content).toContain("office-cutaways:0");
    expect(result.content).toContain("office-cutaways:2");
  });

  test("reports missing media paths when relative files have no media root", () => {
    const result = exportPremiereXml(mediaPlan(), { projectName: "Missing Media" });

    expect(result.unsupported).toEqual(["take&1 has no media path."]);
    expect(result.content).toContain("vml:id=clip/main%26one;");
  });

  test("reports connected items anchored to actual gaps", () => {
    const plan = mediaPlan();
    const main = plan.sequences[0];
    if (!main) {
      throw new Error("test plan missing main sequence");
    }
    main.operations.push({
      id: "title:on-gap",
      kind: "title",
      sequenceId: "main",
      track: "connected",
      lane: 1,
      anchorId: "gap:three",
      start: rational(4),
      duration: rational(1),
      text: "Cannot anchor here",
      effects: [],
      sourceMap: { file: "main.vml", start: { line: 4, column: 1, offset: 3 }, end: { line: 4, column: 1, offset: 3 } }
    });

    const result = exportFcpXml(plan, { assetSrc: { "take&1": "file:///take.mov" } });

    expect(result.unsupported).toContain("title:on-gap is connected to a gap.");
  });

  test("reports non-default visual placement instead of silently dropping it", () => {
    const plan = mediaPlan();
    const operation = plan.sequences[0]?.operations[0];
    if (!operation) {
      throw new Error("test plan missing operation");
    }
    operation.visual = { region: "right", fit: "contain", opacity: 0.75 };

    const result = exportFcpXml(plan, { assetSrc: { "take&1": "file:///take.mov" } });

    expect(result.unsupported).toContain("clip/main&one uses visual placement/style that native export does not support yet.");
  });

  test("uses exact frame-rational timing for 29.97 fps", () => {
    const plan = mediaPlan();
    plan.profile = { frameRate: rational(30000, 1001), width: 1920, height: 1080 };
    const main = plan.sequences[0];
    if (!main) {
      throw new Error("test plan missing main sequence");
    }
    main.duration = rational(1001, 30000);
    main.operations = [
      {
        id: "one-frame",
        kind: "clip",
        sequenceId: "main",
        track: "storyline",
        lane: 0,
        start: rational(0),
        duration: rational(1001, 30000),
        source: { assetId: "frame", file: "/tmp/frame.mov", range: { start: rational(0), end: rational(1001, 30000) } },
        media: { video: { start: rational(0), end: rational(1001, 30000) }, audio: { start: rational(0), end: rational(1001, 30000) } },
        effects: [],
        sourceMap: { file: "main.vml", start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } }
      }
    ];

    const result = exportFcpXml(plan);

    expect(result.content).toContain('frameDuration="1001/30000s"');
    expect(result.content).toContain('duration="1001/30000s"');
    expect(result.unsupported).toEqual([]);
  });

  test("exports root titles and reports connected clips with missing media sources", () => {
    const plan = mediaPlan();
    const main = plan.sequences[0];
    if (!main) {
      throw new Error("test plan missing main sequence");
    }
    main.operations = [
      {
        id: "root-title",
        kind: "title",
        sequenceId: "main",
        track: "storyline",
        lane: 0,
        start: rational(0),
        duration: rational(1),
        text: "Root title",
        effects: [],
        sourceMap: { file: "main.vml", start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } }
      },
      {
        id: "parent",
        kind: "clip",
        sequenceId: "main",
        track: "storyline",
        lane: 0,
        start: rational(1),
        duration: rational(2),
        source: { assetId: "parent", file: "/tmp/parent.mov", range: { start: rational(0), end: rational(2) } },
        media: { video: { start: rational(0), end: rational(2) }, audio: { start: rational(0), end: rational(2) } },
        effects: [],
        sourceMap: { file: "main.vml", start: { line: 2, column: 1, offset: 1 }, end: { line: 2, column: 1, offset: 1 } }
      },
      {
        id: "missing-child",
        kind: "clip",
        sequenceId: "main",
        track: "connected",
        lane: 1,
        anchorId: "parent",
        start: rational(1),
        duration: rational(1),
        effects: [],
        sourceMap: { file: "main.vml", start: { line: 3, column: 1, offset: 2 }, end: { line: 3, column: 1, offset: 2 } }
      }
    ];

    const result = exportFcpXml(plan);

    expect(result.content).toContain("<title");
    expect(result.content).toContain("Root title");
    expect(result.unsupported).toContain("missing-child has no media source.");
    expect(result.unsupported).toContain("missing-child cannot be exported as a connected clip.");
  });

  test("exports connected media clips and surfaces sequence refs that cannot resolve", () => {
    const plan = mediaPlan();
    const main = plan.sequences[0];
    if (!main) {
      throw new Error("test plan missing main sequence");
    }
    main.operations.push(
      {
        id: "connected-media",
        kind: "clip",
        sequenceId: "main",
        track: "connected",
        lane: 2,
        anchorId: "clip/main&one",
        start: rational(2),
        duration: rational(1),
        source: { assetId: "overlay", file: "/tmp/overlay.mov", range: { start: rational(3), end: rational(4) } },
        media: { video: { start: rational(3), end: rational(4) }, audio: { start: rational(3), end: rational(4) } },
        effects: [],
        sourceMap: { file: "main.vml", start: { line: 4, column: 1, offset: 3 }, end: { line: 4, column: 1, offset: 3 } }
      },
      {
        id: "missing-sequence-ref",
        kind: "sequence",
        sequenceId: "main",
        track: "storyline",
        lane: 0,
        start: rational(6),
        duration: rational(1),
        refSequenceId: "ghost",
        effects: [],
        sourceMap: { file: "main.vml", start: { line: 5, column: 1, offset: 4 }, end: { line: 5, column: 1, offset: 4 } }
      }
    );

    const result = exportFcpXml(plan, { assetSrc: { "take&1": "file:///take.mov", overlay: "file:///overlay.mov" } });

    expect(result.content).toContain("connected-media");
    expect(result.content).toContain('lane="2"');
    expect(result.unsupported).toContain("missing-sequence-ref references an unknown sequence.");
  });

  test("lets connected sequence children inherit the outer anchor when they do not name one", () => {
    const plan = mediaPlan();
    const main = plan.sequences[0];
    if (!main) {
      throw new Error("test plan missing main sequence");
    }
    plan.sequences.push({
      id: "child",
      duration: rational(1),
      hooks: [],
      markers: [],
      operations: [
        {
          id: "child-title",
          kind: "title",
          sequenceId: "child",
          track: "connected",
          lane: 1,
          start: rational(0),
          duration: rational(1),
          text: "Inherited anchor",
          effects: [],
          sourceMap: { file: "child.vml", start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } }
        }
      ]
    });
    main.operations.push({
      id: "connected-child-sequence",
      kind: "sequence",
      sequenceId: "main",
      track: "connected",
      lane: 3,
      anchorId: "clip/main&one",
      start: rational(2),
      duration: rational(1),
      refSequenceId: "child",
      effects: [],
      sourceMap: { file: "main.vml", start: { line: 4, column: 1, offset: 3 }, end: { line: 4, column: 1, offset: 3 } }
    });

    const result = exportFcpXml(plan, { assetSrc: { "take&1": "file:///take.mov" } });

    expect(result.content).toContain("connected-child-sequence/child-title");
    expect(result.content).toContain("Inherited anchor");
  });

  test("reuses FCPXML assets and reports missing media for FCPXML and Premiere project bytes", () => {
    const plan = mediaPlan();
    const main = plan.sequences[0];
    if (!main) {
      throw new Error("test plan missing main sequence");
    }
    main.operations.push({
      id: "second-use",
      kind: "clip",
      sequenceId: "main",
      track: "storyline",
      lane: 0,
      start: rational(6),
      duration: rational(1),
      source: { assetId: "take&1", file: "./media/take & one.mov", range: { start: rational(20), end: rational(21) } },
      media: { video: { start: rational(20), end: rational(21) }, audio: { start: rational(20), end: rational(21) } },
      effects: [],
      sourceMap: { file: "main.vml", start: { line: 4, column: 1, offset: 3 }, end: { line: 4, column: 1, offset: 3 } }
    });

    const fcp = exportFcpXml(plan);
    const premiereProject = exportPremiereProject(plan);

    expect(fcp.content.match(/<asset id=/g)).toHaveLength(1);
    expect(fcp.unsupported).toEqual(["take&1 has no media path."]);
    expect(premiereProject.unsupported).toEqual(["take&1 has no media path.", "take&1 has no media path."]);
  });
});
