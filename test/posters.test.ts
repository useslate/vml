import { describe, expect, it } from "vitest";
import { buildPosterRenderGraph, isPosterOperation, posterArtifactCacheKey, posterThumbnailSamples, type CompiledPlan, type PlanOperation } from "../src/index.js";

describe("poster timeline artifacts", () => {
  it("builds a single-operation graph with a zeroed start and original duration", () => {
    const graph = buildPosterRenderGraph(planWith(titleOperation({ startFrame: 45, durationFrames: 90 })), "title");

    expect(graph.layers.length).toBeGreaterThan(0);
    expect(graph.durationInFrames).toBe(90);
    expect(graph.layers[0]?.timeline.startFrame).toBe(0);
    expect(graph.layers[0]?.timeline.durationInFrames).toBe(90);
  });

  it("renders sourceless clip captions as poster layers when the sequence declares captions", () => {
    const operation = sourcelessClipOperation("Caption card");
    const graph = buildPosterRenderGraph(planWith(operation, captionsDeclaration()), "clip");

    expect(isPosterOperation(operation)).toBe(true);
    expect(graph.layers.map((layer) => [layer.kind, layer.text])).toContainEqual(["caption", "Caption card"]);
  });

  it("renders no caption layers when the owning sequence declares none", () => {
    const graph = buildPosterRenderGraph(planWith(sourcelessClipOperation("Caption card")), "clip");

    expect(graph.layers.some((layer) => layer.kind === "caption")).toBe(false);
  });

  it("keeps referenced sequences available for sequence posters", () => {
    const graph = buildPosterRenderGraph(nestedSequencePlan(), "sequence");

    expect(graph.layers.length).toBeGreaterThan(0);
    expect(graph.layers.map((layer) => layer.kind)).toContain("video");
  });

  it("keeps the poster key stable for moves and changes it for content edits", () => {
    const base = titleOperation({ startFrame: 0, text: "Poster" });
    const moved = titleOperation({ startFrame: 60, text: "Poster" });
    const edited = titleOperation({ startFrame: 0, text: "Different" });
    const basePlan = planWith(base);
    const movedPlan = planWith(moved);
    const editedPlan = planWith(edited);

    expect(posterArtifactCacheKey(base, basePlan, 3)).toBe(posterArtifactCacheKey(moved, movedPlan, 3));
    expect(posterArtifactCacheKey(base, basePlan, 3)).not.toBe(posterArtifactCacheKey(edited, editedPlan, 3));
  });

  it("includes component fingerprints in component poster keys", () => {
    const operation = componentOperation();
    const plan = planWith(operation);

    expect(posterArtifactCacheKey(operation, plan, 1, [{ fileName: "LowerThird.tsx", hash: "old" }])).not.toBe(
      posterArtifactCacheKey(operation, plan, 1, [{ fileName: "LowerThird.tsx", hash: "new" }])
    );
  });

  it("keys sequence posters from referenced operation content and media identity", () => {
    const base = nestedSequencePlan();
    const same = nestedSequencePlan();
    const ranged = nestedSequencePlan({ sourceEndFrame: 45 });
    const recaptioned = nestedSequencePlan({ captionText: "Different nested caption" });

    const baseOperation = operationById(base, "sequence");
    expect(posterArtifactCacheKey(baseOperation, base, 1)).toBe(posterArtifactCacheKey(operationById(same, "sequence"), same, 1));
    expect(posterArtifactCacheKey(baseOperation, base, 1)).not.toBe(posterArtifactCacheKey(operationById(ranged, "sequence"), ranged, 1));
    expect(posterArtifactCacheKey(baseOperation, base, 1)).not.toBe(
      posterArtifactCacheKey(operationById(recaptioned, "sequence"), recaptioned, 1)
    );
  });

  it("uses the timeline midpoint thumbnail count rule", () => {
    expect(posterThumbnailSamples(5, 30)).toEqual([
      { index: 0, time: 5 / 6, frame: 25 },
      { index: 1, time: 2.5, frame: 75 },
      { index: 2, time: 25 / 6, frame: 125 }
    ]);
  });
});

function captionsDeclaration(): NonNullable<CompiledPlan["sequences"][number]["captions"]> {
  return { component: "captions", wordsPerChunk: 1, defaultOn: true, props: {}, sourceMap: sourceMap(6) };
}

function planWith(operation: PlanOperation, captions?: NonNullable<CompiledPlan["sequences"][number]["captions"]>): CompiledPlan {
  return {
    version: "vml/plan@3",
    root: "main",
    sourceHash: "sha256:source",
    factsHash: "sha256:facts",
    mediaHash: "sha256:media",
    planHash: "sha256:plan",
    profile: { frameRate: { num: 30, den: 1 }, width: 1920, height: 1080 },
    sequences: [
      {
        id: "main",
        duration: operation.duration,
        hooks: [],
        markers: [],
        tracks: [],
        ...(captions ? { captions } : {}),
        operations: [operation]
      }
    ]
  };
}

function titleOperation(options: { startFrame: number; durationFrames?: number; text?: string }): PlanOperation {
  return {
    id: "title",
    kind: "title",
    sequenceId: "main",
    track: "storyline",
    lane: 0,
    start: { num: options.startFrame, den: 30 },
    duration: { num: options.durationFrames ?? 90, den: 30 },
    text: options.text ?? "Poster",
    effects: [],
    origin: { file: "/tmp/main.vml", sourceRange: sourceMap(1), kind: "title", id: "title" },
    sourceMap: sourceMap(1)
  };
}

function componentOperation(): PlanOperation {
  return {
    id: "component",
    kind: "component",
    sequenceId: "main",
    track: "connected",
    lane: 1,
    start: { num: 0, den: 1 },
    duration: { num: 3, den: 1 },
    component: { name: "LowerThird", props: { label: "Hello" } },
    effects: [],
    origin: { file: "/tmp/main.vml", sourceRange: sourceMap(2), kind: "component", id: "component" },
    sourceMap: sourceMap(2)
  };
}

function sourcelessClipOperation(text: string): PlanOperation {
  return {
    id: "clip",
    kind: "clip",
    sequenceId: "main",
    track: "storyline",
    lane: 0,
    start: { num: 0, den: 1 },
    duration: { num: 2, den: 1 },
    text,
    captions: [{ text, start: { num: 0, den: 1 }, duration: { num: 2, den: 1 }, sourceMap: sourceMap(3) }],
    effects: [],
    origin: { file: "/tmp/main.vml", sourceRange: sourceMap(3), kind: "line", id: "clip" },
    sourceMap: sourceMap(3)
  };
}

function nestedSequencePlan(options: { sourceEndFrame?: number; captionText?: string } = {}): CompiledPlan {
  const sequenceOperation: PlanOperation = {
    id: "sequence",
    kind: "sequence",
    sequenceId: "main",
    track: "connected",
    lane: 1,
    refSequenceId: "nested",
    start: { num: 1, den: 1 },
    duration: { num: 2, den: 1 },
    effects: [],
    origin: { file: "/tmp/main.vml", sourceRange: sourceMap(4), kind: "sequence", id: "sequence" },
    sourceMap: sourceMap(4)
  };
  const nestedOperation: PlanOperation = {
    id: "nested-clip",
    kind: "clip",
    sequenceId: "nested",
    track: "storyline",
    lane: 0,
    start: { num: 0, den: 1 },
    duration: { num: 2, den: 1 },
    source: {
      assetId: "nested-asset",
      file: "./nested.mov",
      range: { start: { num: 0, den: 1 }, end: { num: options.sourceEndFrame ?? 60, den: 30 } }
    },
    captions: [
      {
        text: options.captionText ?? "Nested caption",
        start: { num: 0, den: 1 },
        duration: { num: 1, den: 1 },
        sourceMap: sourceMap(5)
      }
    ],
    effects: [],
    origin: { file: "/tmp/main.vml", sourceRange: sourceMap(5), kind: "clip", id: "nested-clip" },
    sourceMap: sourceMap(5)
  };

  return {
    version: "vml/plan@3",
    root: "main",
    sourceHash: "sha256:source",
    factsHash: "sha256:facts",
    mediaHash: "sha256:media",
    planHash: "sha256:plan",
    profile: { frameRate: { num: 30, den: 1 }, width: 1920, height: 1080 },
    sequences: [
      {
        id: "main",
        duration: { num: 3, den: 1 },
        hooks: [],
        markers: [],
        tracks: [],
        operations: [sequenceOperation]
      },
      {
        id: "nested",
        duration: { num: 2, den: 1 },
        hooks: [],
        markers: [],
        tracks: [],
        operations: [nestedOperation]
      }
    ]
  };
}

function operationById(plan: CompiledPlan, operationId: string): PlanOperation {
  const operation = plan.sequences.flatMap((sequence) => sequence.operations).find((candidate) => candidate.id === operationId);
  if (!operation) {
    throw new Error(`Fixture operation "${operationId}" is missing.`);
  }
  return operation;
}

function sourceMap(line: number) {
  return {
    file: "/tmp/main.vml",
    start: { line, column: 1, offset: line * 10 },
    end: { line, column: 10, offset: line * 10 + 9 }
  };
}
