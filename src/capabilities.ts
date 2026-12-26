import { TRANSITION_KINDS } from "./types.js";
import type { Effect, PlanOperation, TransitionKind } from "./types.js";

// A render target's capability manifest: what authored intent it can actually realize.
// VML stays strict and renderer-agnostic; each target declares what survives, and the
// same manifest drives every "unsupported" report instead of scattered hardcoded checks.
export interface RenderCapabilities {
  target: string;
  /** Effect kinds the target can render. */
  effects: Effect["kind"][];
  /** Extension namespaces the target understands (for kind === "extension"). */
  extensions: string[];
  /** Boundary transition kinds the target can render. */
  transitions: TransitionKind[];
  /** Can render an authored audio mix (volume/fades/ducking). */
  audioMix: boolean;
  /** Can render visual placement/style (region/fit/opacity/blend). */
  visualPlacement: boolean;
}

// Native NLE export (FCPXML/Premiere): editorial cuts survive; motion, time remap,
// audio mixing, visual compositing, and backend extensions do not.
export const nativeCapabilities: RenderCapabilities = {
  target: "native",
  effects: ["framing", "padding", "jcut", "lcut"],
  extensions: [],
  transitions: [],
  audioMix: false,
  visualPlacement: false
};

// A programmatic/web renderer (Remotion, VideoJSON): rich enough to realize the full
// authored vocabulary, and it understands the "vf" backend extension namespace.
export const videoJsonCapabilities: RenderCapabilities = {
  target: "videojson",
  effects: ["framing", "background-removal", "padding", "jcut", "lcut", "enter", "exit", "emphasis", "motion", "speed", "reverse"],
  extensions: ["vf"],
  transitions: [...TRANSITION_KINDS],
  audioMix: true,
  visualPlacement: true
};

/** Effect-level intent on an operation that the target cannot render, as readable labels. */
export function unsupportedEffects(effects: readonly Effect[], capabilities: RenderCapabilities): string[] {
  const reasons: string[] = [];
  for (const effect of effects) {
    if (effect.kind === "extension") {
      if (!capabilities.extensions.includes(effect.namespace ?? "")) {
        reasons.push(`${effect.namespace}:${effect.name}`);
      }
      continue;
    }
    if (!capabilities.effects.includes(effect.kind)) {
      reasons.push(effect.kind);
    }
  }
  return reasons;
}

/** Every reason an operation's authored intent won't fully survive to the target. */
export function unsupportedReasons(operation: PlanOperation, capabilities: RenderCapabilities): string[] {
  const reasons = unsupportedEffects(operation.effects, capabilities);
  for (const transition of [operation.transitionIn, operation.transitionOut]) {
    if (transition && !capabilities.transitions.includes(transition.kind)) {
      const reason = `transition:${transition.kind}`;
      if (!reasons.includes(reason)) {
        reasons.push(reason);
      }
    }
  }
  if (operation.mix && !capabilities.audioMix) {
    reasons.push("audio mix");
  }
  return reasons;
}
