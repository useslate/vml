import { sha256Hex } from "./hash.js";
import { rational, toNumber } from "./rational.js";
import { toRenderGraph } from "./render-graph.js";
import type { CompiledPlan, PlanOperation, RenderGraph, VideoProfile } from "./types.js";

const POSTER_OPERATION_KINDS = new Set<PlanOperation["kind"]>(["clip", "image", "title", "text", "sequence", "component", "shape"]);
const IMAGE_SOURCE_PATTERN = /\.(png|jpe?g|webp|avif|gif|svg)$/i;

export type PosterComponentFingerprint = {
  fileName: string;
  hash: string;
  error?: string;
};

export type PosterSample = {
  index: number;
  time: number;
  frame: number;
};

export function isPosterOperation(operation: PlanOperation): boolean {
  if (!POSTER_OPERATION_KINDS.has(operation.kind)) return false;
  if (!operation.source) return true;
  // Image-backed clips render through the poster window too: ffmpeg can't
  // rasterize SVG, while Chromium renders every image kind the preview does.
  return (operation.kind === "clip" || operation.kind === "image") && IMAGE_SOURCE_PATTERN.test(operation.source.file);
}

export function buildPosterRenderGraph(plan: CompiledPlan, operationId: string): RenderGraph {
  const sequence = plan.sequences.find((candidate) => candidate.operations.some((operation) => operation.id === operationId));
  const operation = sequence?.operations.find((candidate) => candidate.id === operationId);
  if (!sequence || !operation) {
    throw new Error(`Unknown timeline operation "${operationId}".`);
  }
  if (!isPosterOperation(operation)) {
    throw new Error(`Operation "${operationId}" cannot produce a poster thumbnail.`);
  }

  const miniSequenceId = `${sequence.id}:poster:${operation.id}`;
  // Transitions are stripped: posters show the raw clip frame, not a half-faded one.
  const { transitionIn: _transitionIn, transitionOut: _transitionOut, ...bareOperation } = operation;
  const miniOperation: PlanOperation = {
    ...bareOperation,
    sequenceId: miniSequenceId,
    start: rational(0)
  };
  const miniPlan: CompiledPlan = {
    ...plan,
    planHash: posterHashKey(["mini-plan", plan.planHash, operation.id, posterOperationCacheContent(operation, plan)]),
    sequences: [
      ...plan.sequences,
      {
        id: miniSequenceId,
        duration: operation.duration,
        hooks: [],
        markers: [],
        tracks: [],
        // Captions are declared per sequence, so the poster inherits the owning
        // sequence's declaration or it would render the clip without them.
        ...(sequence.captions ? { captions: sequence.captions } : {}),
        operations: [miniOperation]
      }
    ]
  };

  return toRenderGraph(miniPlan, { sequenceId: miniSequenceId });
}

export function posterArtifactCacheKey(
  operation: PlanOperation,
  plan: CompiledPlan,
  componentsVersion: number,
  componentFingerprints: readonly PosterComponentFingerprint[] = []
): string {
  const profile = plan.profile;
  return posterHashKey([
    "poster",
    stableStringify(posterOperationCacheContent(operation, plan)),
    profile.width,
    profile.height,
    profile.frameRate,
    componentsVersion,
    componentFingerprints
  ]);
}

export function posterThumbnailSamples(durationSeconds: number, fps: number): PosterSample[] {
  const duration = Math.max(0.001, durationSeconds);
  const frameRate = Math.max(1, fps);
  const durationFrames = Math.max(1, Math.round(duration * frameRate));
  const count = Math.max(1, Math.min(8, Math.ceil(duration / 2)));
  return Array.from({ length: count }, (_item, index) => {
    const time = (duration * (index + 0.5)) / count;
    return {
      index,
      time,
      frame: Math.max(0, Math.min(durationFrames - 1, Math.round(time * frameRate)))
    };
  });
}

export function posterFrameSize(profile: VideoProfile, width = 320): { width: number; height: number } {
  const aspect = profile.width > 0 && profile.height > 0 ? profile.width / profile.height : 16 / 9;
  return {
    width,
    height: Math.max(1, Math.round(width / aspect))
  };
}

function posterOperationContent(operation: PlanOperation) {
  return {
    kind: operation.kind,
    text: operation.text,
    component: operation.component,
    shape: operation.shape,
    visual: operation.visual,
    transform: operation.transform,
    layout: operation.layout,
    style: operation.style,
    typography: operation.typography,
    animations: operation.animations,
    effects: operation.effects,
    captions: operation.captions,
    captionsOn: operation.captionsOn,
    track: operation.track,
    refSequenceId: operation.refSequenceId,
    source: operation.source ? { assetId: operation.source.assetId, file: operation.source.file, range: operation.source.range } : undefined,
    media: operation.media,
    duration: operation.duration
  };
}

function posterOperationCacheContent(operation: PlanOperation, plan: CompiledPlan) {
  const captions = plan.sequences.find((candidate) => candidate.id === operation.sequenceId)?.captions;
  return {
    operation: posterOperationContent(operation),
    captions: captions ? { component: captions.component, wordsPerChunk: captions.wordsPerChunk, maxChars: captions.maxChars, pauseBreak: captions.pauseBreak, ...(captions.breaks ? { breaks: captions.breaks } : {}), defaultOn: captions.defaultOn, ...(captions.offsetY !== undefined ? { offsetY: captions.offsetY } : {}), props: captions.props } : undefined,
    referencedSequence: posterReferencedSequenceContent(operation, plan)
  };
}

function posterReferencedSequenceContent(operation: PlanOperation, plan: CompiledPlan) {
  if (operation.kind !== "sequence" || !operation.refSequenceId) {
    return undefined;
  }

  const sequence = plan.sequences.find((candidate) => candidate.id === operation.refSequenceId);
  return sequence
    ? {
        id: sequence.id,
        operations: sequence.operations.map((nestedOperation) => ({
          content: posterOperationContent(nestedOperation),
          source: posterOperationSourceContent(nestedOperation)
        }))
      }
    : undefined;
}

function posterOperationSourceContent(operation: PlanOperation) {
  return operation.source
    ? {
        assetId: operation.source.assetId,
        range: operation.source.range,
        media: operation.media
      }
    : undefined;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

function posterHashKey(parts: unknown[]) {
  return sha256Hex(stableStringify(parts)).slice(0, 24);
}

export function posterDurationSeconds(operation: PlanOperation): number {
  return toNumber(operation.duration);
}
