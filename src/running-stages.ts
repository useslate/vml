import { evaluateAnimations } from "./animation.js";
import { cmp } from "./rational.js";
import type { JsonValue, Rational, RenderEffectStage, RenderLayer, VideoProfile } from "./types.js";
import { layerAnimationContext } from "./visual-style.js";

/** A stage a layer's picture passes at one instant, its owner's clock there, and how much of it shows. */
export interface RunningStage {
  stage: RenderEffectStage;
  timing: ReturnType<typeof layerAnimationContext>;
  mix: JsonValue;
}

/**
 * The stages a layer has at `rootLocal` (time since the layer's start on the root clock), each on
 * its owner's clock. One whose owner is outside its window is not there. A correction is there as
 * long as its item plays, even mixed out entirely: an editor addresses it by its place among them.
 */
export function runningStages(layer: Pick<RenderLayer, "stages" | "timeline" | "profile" | "animationContext">, rootLocal: Rational, root: VideoProfile): RunningStage[] {
  return (layer.stages ?? []).flatMap((stage): RunningStage[] => {
    const { clock, window } = stage;
    const timing = layerAnimationContext(clock ? { ...(layer.profile ? { profile: layer.profile } : {}), timeline: layer.timeline, animationContext: clock } : layer, rootLocal, root);
    if (window && (cmp(timing.context.local, window.start) < 0 || cmp(timing.context.local, window.end) >= 0)) return [];
    const mix = evaluateAnimations(stage.mixAnimations, timing.frame, timing.durationFrames, timing.profile, timing.context).mix ?? stage.mix;
    return mix === 0 && stage.entry === undefined ? [] : [{ stage, timing, mix }];
  });
}
