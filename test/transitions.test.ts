import { describe, expect, test } from "vitest";
import {
  check,
  compile,
  exportFcpXml,
  exportVideoJson,
  loadProject,
  materializationLookupKey,
  nativeCapabilities,
  rational,
  toFrames,
  toRenderGraph,
  unsupportedReasons,
  usedSourceRangeMs,
  VmlCompileError,
  type Diagnostic,
  type HostFacts,
  type PlanOperation
} from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "interview.vmlt");

const baseFacts: HostFacts = {
  assets: {
    a: { duration: "10s" },
    b: { duration: "10s" },
    audio: { duration: "10s" }
  }
};

async function loadSource(source: string, transcriptSource = "") {
  return loadProject(entry, memoryHost({ [entry]: source, ...(transcriptSource ? { [transcript]: transcriptSource } : {}) }, root));
}

function sourceWithStoryline(storyline: string, extra = ""): string {
  return [
    `<Asset id="a" file="./a.mp4" />`,
    `<Asset id="b" file="./b.mp4" />`,
    `<Asset id="audio" file="./audio.mp3" />`,
    `<Sequence id="main">`,
    `  <Storyline>`,
    storyline,
    `  </Storyline>`,
    extra,
    `</Sequence>`
  ].join("\n");
}

function compileDiagnostics(graph: Parameters<typeof compile>[0], facts: HostFacts = baseFacts): Diagnostic[] {
  try {
    compile(graph, facts);
  } catch (cause) {
    if (cause instanceof VmlCompileError) {
      return cause.diagnostics;
    }
    throw cause;
  }
  throw new Error("Expected compile to throw.");
}

function mainOps(plan: ReturnType<typeof compile>): PlanOperation[] {
  return plan.sequences.find((sequence) => sequence.id === "main")?.operations ?? [];
}

describe("clip-to-clip transitions", () => {
  test("parses params with Component prop semantics and pairs a shared spec on neighboring ops", async () => {
    const graph = await loadSource(
      sourceWithStoryline(
        [
          `    <Clip ref="a" range="1s..4s" />`,
          `    <Transition kind="slide" duration="1s" easing="easeInOut" direction="left" amount={0.25} enabled={true} label="3" options={{"axis":"x"}} />`,
          `    <Clip ref="b" range="2s..5s" />`
        ].join("\n")
      )
    );

    expect(check(graph, baseFacts)).toEqual([]);
    const [from, to] = mainOps(compile(graph, baseFacts));

    expect(from?.transitionOut).toEqual(to?.transitionIn);
    expect(from?.transitionOut).toMatchObject({
      id: "main:transition:0",
      kind: "slide",
      duration: rational(1),
      easing: "easeInOut",
      params: { direction: "left", amount: 0.25, enabled: true, label: "3", options: { axis: "x" } }
    });
  });

  test("diagnoses invalid Transition placement and grammar", async () => {
    const sequenceChild = await loadSource(sourceWithStoryline(`    <Clip ref="a" range="1s..3s" />`, `  <Transition kind="crossfade" duration="1s" />`));
    expect(check(sequenceChild, baseFacts).map((diagnostic) => diagnostic.code)).toContain("VML_SEQUENCE_CHILD");

    const invalid = await loadSource(
      sourceWithStoryline(
        [
          `    <Transition kind="crossfade" duration="1s" />`,
          `    <Clip ref="a" range="1s..3s" />`,
          `    <Transition kind="spin" duration="1s" bad={MissingImport}><Text>nope</Text></Transition>`,
          `    <Transition kind="crossfade" />`,
          `    <Clip ref="b" range="3s..5s" />`,
          `    <Transition kind="crossfade" duration="1s" />`
        ].join("\n")
      )
    );

    expect(check(invalid, baseFacts).map((diagnostic) => diagnostic.code)).toEqual(
      expect.arrayContaining(["VML_TRANSITION_KIND", "VML_TRANSITION_PARAM", "VML_TRANSITION_CHILDREN", "VML_REQUIRED_ATTR"])
    );

    const placement = await loadSource(
      sourceWithStoryline(
        [
          `    <Transition kind="crossfade" duration="1s" />`,
          `    <Clip ref="a" range="1s..3s" />`,
          `    <Transition kind="crossfade" duration="1s" />`,
          `    <Transition kind="crossfade" duration="1s" />`,
          `    <Clip ref="b" range="3s..5s" />`,
          `    <Transition kind="crossfade" duration="1s" />`
        ].join("\n")
      )
    );
    expect(compileDiagnostics(placement).map((diagnostic) => diagnostic.code)).toContain("VML_TRANSITION_PLACEMENT");
  });

  test("resolves a transition across a Transcript shorthand boundary", async () => {
    const graph = await loadSource(
      [
        `import Interview from "./interview.vmlt"`,
        `<Asset id="a" file="./a.mp4" transcript="./interview.vmlt" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="1s..3s" />`,
        `    <Transition kind="crossfade" duration="0.5s" />`,
        `    <Transcript ref={Interview} />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n"),
      `<Segment id="hook">hello world</Segment>`
    );
    const facts: HostFacts = {
      assets: { a: { duration: "10s" } },
      transcripts: {
        [transcript]: {
          words: [
            { text: "hello", start: rational(4), end: rational(5) },
            { text: "world", start: rational(5), end: rational(6) }
          ]
        }
      }
    };

    const [first, second] = mainOps(compile(graph, facts));
    expect(first?.transitionOut?.id).toBe("main:transition:0");
    expect(second?.transitionIn?.id).toBe(first?.transitionOut?.id);
  });

  test("rejects invalid neighbors, time remap, overlong windows, and missing handles", async () => {
    const cases = [
      {
        code: "VML_TRANSITION_NEIGHBOR",
        storyline: [`    <Gap duration="2s" />`, `    <Transition kind="crossfade" duration="1s" />`, `    <Clip ref="a" range="2s..4s" />`]
      },
      {
        code: "VML_TRANSITION_NEIGHBOR",
        storyline: [`    <Clip ref="audio" range="1s..3s" />`, `    <Transition kind="crossfade" duration="1s" />`, `    <Clip ref="a" range="2s..4s" />`]
      },
      {
        code: "VML_TRANSITION_NEIGHBOR",
        storyline: [`    <Clip ref="a" range="1s..3s" enabled={false} />`, `    <Transition kind="crossfade" duration="1s" />`, `    <Clip ref="b" range="2s..4s" />`]
      },
      {
        code: "VML_TRANSITION_TIME_REMAP",
        storyline: [`    <Clip ref="a" range="1s..3s" speed="50%" />`, `    <Transition kind="crossfade" duration="1s" />`, `    <Clip ref="b" range="2s..4s" />`]
      },
      {
        code: "VML_TRANSITION_TOO_LONG",
        storyline: [`    <Clip ref="a" range="1s..2s" />`, `    <Transition kind="crossfade" duration="3s" />`, `    <Clip ref="b" range="2s..4s" />`]
      },
      {
        code: "VML_TRANSITION_HANDLES",
        storyline: [`    <Clip ref="a" range="1s..3s" />`, `    <Transition kind="crossfade" duration="1s" />`, `    <Clip ref="b" range="0.25s..2s" />`]
      },
      {
        code: "VML_TRANSITION_HANDLES",
        storyline: [`    <Clip ref="a" range="8s..9.75s" />`, `    <Transition kind="crossfade" duration="1s" />`, `    <Clip ref="b" range="2s..4s" />`]
      }
    ];

    for (const item of cases) {
      const graph = await loadSource(sourceWithStoryline(item.storyline.join("\n")));
      expect(compileDiagnostics(graph).map((diagnostic) => diagnostic.code)).toContain(item.code);
    }
  });

  test("rejects overlapping windows on a middle clip", async () => {
    const graph = await loadSource(
      sourceWithStoryline(
        [
          `    <Clip ref="a" range="1s..3s" />`,
          `    <Transition kind="crossfade" duration="1.5s" />`,
          `    <Clip ref="b" range="2s..3s" />`,
          `    <Transition kind="crossfade" duration="1.5s" />`,
          `    <Clip ref="a" range="5s..7s" />`
        ].join("\n")
      )
    );

    expect(compileDiagnostics(graph).map((diagnostic) => diagnostic.code)).toContain("VML_TRANSITION_TOO_LONG");
  });

  test("allows unknown outgoing asset duration but still checks incoming start handles", async () => {
    const graph = await loadSource(
      sourceWithStoryline(
        [`    <Clip ref="a" range="8s..99s" />`, `    <Transition kind="crossfade" duration="1s" />`, `    <Clip ref="b" range="2s..4s" />`].join("\n")
      )
    );

    expect(check(graph, { assets: { a: {}, b: { duration: "10s" } } })).toEqual([]);
    expect(mainOps(compile(graph, { assets: { a: {}, b: { duration: "10s" } } }))[0]?.transitionOut?.kind).toBe("crossfade");
  });

  test("emits compile warnings for obscured and same-asset ghosted transition windows", async () => {
    const graph = await loadSource(
      sourceWithStoryline(
        [
          `    <Clip id="base" ref="a" range="1s..3s" />`,
          `    <Transition kind="crossfade" duration="1s" />`,
          `    <Clip ref="a" range="3.25s..5s" />`
        ].join("\n"),
        `  <Clip ref="b" on="base" offset="1.75s" range="2s..3s" />`
      )
    );

    const diagnostics = compile(graph, baseFacts).diagnostics ?? [];
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "VML_TRANSITION_OBSCURED", severity: "warning" }),
        expect.objectContaining({ code: "VML_TRANSITION_GHOSTING", severity: "warning" })
      ])
    );
  });

  test("extends only visual render layers without rippling audio, captions, hooks, or graph duration", async () => {
    const graph = await loadSource(
      [
        `import Interview from "./interview.vmlt"`,
        `<Asset id="a" file="./a.mp4" transcript="./interview.vmlt" />`,
        `<Asset id="b" file="./b.mp4" />`,
        `<Sequence id="main">`,
        `  <Captions component="captions" />`,
        `  <Storyline>`,
        `    <Clip id="first" ref="a" range="1s..4s" />`,
        `    <Transition kind="crossfade" duration="1s" />`,
        `    <Clip ref="b" range="2s..5s" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n"),
      `<Segment id="first">hello world</Segment>`
    );
    const facts: HostFacts = {
      assets: { a: { duration: "10s" }, b: { duration: "10s" } },
      transcripts: {
        [transcript]: {
          words: [
            { text: "hello", start: rational(1), end: rational(2) },
            { text: "world", start: rational(2), end: rational(3) }
          ]
        }
      }
    };
    const plan = compile(graph, facts);
    const graphModel = toRenderGraph(plan, { sequenceId: "main" });
    const videoLayers = graphModel.layers.filter((layer) => layer.kind === "video");
    const audioLayers = graphModel.layers.filter((layer) => layer.kind === "audio");
    const [fromLayer, toLayer] = videoLayers;

    expect(graphModel.durationInFrames).toBe(toFrames(plan.sequences[0]?.duration ?? rational(0), plan.profile));
    expect(plan.sequences[0]?.hooks).toHaveLength(1);
    expect(audioLayers[0]?.timeline.startFrame).toBe(0);
    expect(audioLayers[0]?.timeline.durationInFrames).toBe(90);
    expect(fromLayer?.timeline.startFrame).toBe(0);
    expect(fromLayer?.timeline.durationInFrames).toBe(105);
    expect(fromLayer?.media?.trimAfter).toBe(135);
    expect(toLayer?.timeline.startFrame).toBe(75);
    expect(toLayer?.timeline.durationInFrames).toBe(105);
    expect(toLayer?.media?.trimBefore).toBe(45);
    expect(toLayer?.media?.sourceStartFrame).toBe(45);
    expect(fromLayer?.transitionOut).toEqual(toLayer?.transitionIn);
    expect(fromLayer?.transitionOut).toMatchObject({ windowStartFrame: 75, windowDurationInFrames: 30 });
    expect(videoLayers.map((layer) => layer.sourceOperationId)).toEqual(plan.sequences[0]?.operations.slice(0, 2).map((operation) => operation.id));
    expect(graphModel.layers.some((layer) => layer.kind === "caption")).toBe(true);
  });

  test("extends synthetic sides without media trims and supports a middle clip with both transitions", async () => {
    const graph = await loadSource(
      sourceWithStoryline(
        [
          `    <Title duration="2s">Intro</Title>`,
          `    <Transition kind="crossfade" duration="1s" />`,
          `    <Clip ref="a" range="1s..4s" />`,
          `    <Transition kind="crossfade" duration="1s" />`,
          `    <Component name="card" duration="2s" />`
        ].join("\n")
      )
    );
    const graphModel = toRenderGraph(compile(graph, baseFacts), { sequenceId: "main" });
    const title = graphModel.layers.find((layer) => layer.kind === "title");
    const clip = graphModel.layers.find((layer) => layer.kind === "video");
    const component = graphModel.layers.find((layer) => layer.kind === "component");

    expect(title?.timeline.durationInFrames).toBe(75);
    expect(title?.media).toBeUndefined();
    expect(clip?.transitionIn?.id).toBe("main:transition:0");
    expect(clip?.transitionOut?.id).toBe("main:transition:1");
    expect(component?.timeline.startFrame).toBe(135);
    expect(component?.timeline.durationInFrames).toBe(75);
    expect(component?.media).toBeUndefined();
  });

  test("widens rendition source ranges and materialization keys when transitions add handles", async () => {
    const base = await loadSource(sourceWithStoryline(`    <Clip ref="a" range="2s..4s" class="remove-background" />`));
    const transitioned = await loadSource(
      sourceWithStoryline(
        [
          `    <Clip ref="b" range="1s..3s" />`,
          `    <Transition kind="crossfade" duration="1s" />`,
          `    <Clip ref="a" range="2s..4s" class="remove-background" />`
        ].join("\n")
      )
    );
    const baseOp = mainOps(compile(base, baseFacts))[0]!;
    const transitionedOp = mainOps(compile(transitioned, baseFacts))[1]!;
    const baseRange = usedSourceRangeMs(baseOp);
    const transitionedRange = usedSourceRangeMs(transitionedOp);

    expect(baseRange).toEqual({ startMs: 2000, endMs: 4000 });
    expect(transitionedRange).toEqual({ startMs: 1500, endMs: 4000 });
    expect(materializationLookupKey("a", "background-removal", transitionedRange)).not.toBe(materializationLookupKey("a", "background-removal", baseRange));
  });

  test("passes transitions through VideoJSON and reports native unsupported capabilities", async () => {
    const graph = await loadSource(
      sourceWithStoryline(
        [`    <Clip ref="a" range="1s..3s" />`, `    <Transition kind="wipe" duration="1s" />`, `    <Clip ref="b" range="2s..4s" />`].join("\n")
      )
    );
    const plan = compile(graph, baseFacts);
    const json = exportVideoJson(plan);
    const fcp = exportFcpXml(plan, {});
    const firstOp = plan.sequences[0]?.operations[0];

    expect(json.layers.some((layer) => layer.transitionOut?.kind === "wipe")).toBe(true);
    expect(json.unsupported).toEqual([]);
    expect(firstOp ? unsupportedReasons(firstOp, nativeCapabilities) : []).toContain("transition:wipe");
    expect(fcp.unsupported.some((message) => /transitions/.test(message))).toBe(true);
  });
});
