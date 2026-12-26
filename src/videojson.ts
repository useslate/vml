import { unsupportedReasons, videoJsonCapabilities } from "./capabilities.js";
import { toRenderGraph, type RenderGraphOptions } from "./render-graph.js";
import type { CompiledPlan, RenderEffectNode, RenderLayer, RenderTransition } from "./types.js";

// VideoJSON is a render/editor interchange format (layers + properties). VML compiles
// TO it — it does not become it. This adapter projects the render graph (already
// frame/render truth) into a VideoJSON-shaped layer list, and reports — never silently
// drops — any authored intent the target can't take, driven by the capability manifest.

export type VideoJsonLayerType = "video" | "audio" | "image" | "text" | "component" | "shape" | "group" | "captions";

export interface VideoJsonEffect {
  kind: string;
  namespace?: string;
  name?: string;
}

export interface VideoJsonLayer {
  id: string;
  type: VideoJsonLayerType;
  track: string;
  startFrame: number;
  durationInFrames: number;
  source?: { assetId: string; file: string };
  text?: string;
  shape?: RenderLayer["shape"];
  animations?: RenderLayer["visual"] extends infer Visual ? Visual extends { animations?: infer Animations } ? Animations : never : never;
  transitionIn?: RenderTransition;
  transitionOut?: RenderTransition;
  volume?: number;
  effects: VideoJsonEffect[];
}

export interface VideoJson {
  version: "vml/videojson@2";
  name?: string;
  width: number;
  height: number;
  fps: number;
  background?: string;
  durationInFrames: number;
  layers: VideoJsonLayer[];
  /** Authored intent that did not fully map to VideoJSON (e.g. unknown backend extensions). */
  unsupported: string[];
}

const LAYER_TYPES: Record<RenderLayer["kind"], VideoJsonLayerType | undefined> = {
  video: "video",
  audio: "audio",
  image: "image",
  component: "component",
  title: "text",
  text: "text",
  caption: "text",
  captions: "captions",
  shape: "shape",
  group: "group",
  gap: undefined
};

export function exportVideoJson(plan: CompiledPlan, options: RenderGraphOptions = {}): VideoJson {
  const graph = toRenderGraph(plan, options);

  const layers: VideoJsonLayer[] = [];
  for (const layer of graph.layers) {
    const type = LAYER_TYPES[layer.kind];
    if (!type) {
      continue;
    }
    layers.push({
      id: layer.id,
      type,
      track: layer.timeline.trackId,
      startFrame: layer.timeline.startFrame,
      durationInFrames: layer.timeline.durationInFrames,
      ...(layer.source ? { source: { assetId: layer.source.assetId, file: layer.source.file } } : {}),
      ...(layer.text !== undefined ? { text: layer.text } : {}),
      ...(layer.shape !== undefined ? { shape: layer.shape } : {}),
      ...(layer.visual?.animations !== undefined ? { animations: layer.visual.animations } : {}),
      ...(layer.transitionIn !== undefined ? { transitionIn: layer.transitionIn } : {}),
      ...(layer.transitionOut !== undefined ? { transitionOut: layer.transitionOut } : {}),
      ...(layer.mix ? { volume: layer.mix.volume } : {}),
      effects: layer.effects.map(videoJsonEffect)
    });
  }

  const sequence = plan.sequences.find((candidate) => candidate.id === graph.sequenceId);
  const unsupported = (sequence?.operations ?? []).flatMap((operation) =>
    unsupportedReasons(operation, videoJsonCapabilities).map((reason) => `${operation.id}: ${reason}`)
  );

  return {
    version: "vml/videojson@2",
    ...(plan.project?.name !== undefined ? { name: plan.project.name } : {}),
    width: graph.width,
    height: graph.height,
    fps: graph.fps,
    ...(graph.background !== undefined ? { background: graph.background } : {}),
    durationInFrames: graph.durationInFrames,
    layers,
    unsupported
  };
}

function videoJsonEffect(node: RenderEffectNode): VideoJsonEffect {
  return {
    kind: node.kind,
    ...(node.namespace !== undefined ? { namespace: node.namespace } : {}),
    ...(node.name !== undefined ? { name: node.name } : {})
  };
}
