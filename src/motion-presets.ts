import type { JsonValue, MotionStyle, RenderEffectNode } from "./types.js";

export type MotionPresetWindow = "start" | "end" | "full";

export interface MotionPresetKey {
  at: number;
  value: JsonValue;
  easing?: string;
}

export interface MotionPresetTrack {
  property: string;
  keys: readonly MotionPresetKey[];
}

export interface MotionPreset {
  token: string;
  effect: {
    kind: RenderEffectNode["kind"];
    style?: MotionStyle;
  };
  window: MotionPresetWindow;
  durationSeconds?: number;
  tracks: readonly MotionPresetTrack[];
}

export const MOTION_PRESETS: readonly MotionPreset[] = [
  {
    token: "enter-fade",
    effect: { kind: "enter", style: "fade" },
    window: "start",
    durationSeconds: 0.5,
    tracks: [{ property: "opacity", keys: [{ at: 0, value: 0 }, { at: 1, value: 1, easing: "easeOut" }] }]
  },
  {
    token: "enter-slide-up",
    effect: { kind: "enter", style: "slide-up" },
    window: "start",
    durationSeconds: 0.5,
    tracks: [
      { property: "transform.y", keys: [{ at: 0, value: 0.04 }, { at: 1, value: 0, easing: "easeOut" }] },
      { property: "opacity", keys: [{ at: 0, value: 0 }, { at: 1, value: 1, easing: "easeOut" }] }
    ]
  },
  {
    token: "enter-pop",
    effect: { kind: "enter", style: "pop" },
    window: "start",
    durationSeconds: 0.35,
    tracks: [
      { property: "transform.scale", keys: [{ at: 0, value: 0.92 }, { at: 1, value: 1, easing: "easeOut" }] },
      { property: "opacity", keys: [{ at: 0, value: 0 }, { at: 1, value: 1, easing: "easeOut" }] }
    ]
  },
  {
    token: "exit-fade",
    effect: { kind: "exit", style: "fade" },
    window: "end",
    durationSeconds: 0.5,
    tracks: [{ property: "opacity", keys: [{ at: 0, value: 1 }, { at: 1, value: 0, easing: "easeIn" }] }]
  },
  {
    token: "exit-slide-down",
    effect: { kind: "exit", style: "slide-down" },
    window: "end",
    durationSeconds: 0.5,
    tracks: [
      { property: "transform.y", keys: [{ at: 0, value: 0 }, { at: 1, value: 0.04, easing: "easeIn" }] },
      { property: "opacity", keys: [{ at: 0, value: 1 }, { at: 1, value: 0, easing: "easeIn" }] }
    ]
  },
  {
    token: "push-in",
    effect: { kind: "motion", style: "push-in" },
    window: "full",
    tracks: [{ property: "transform.scale", keys: [{ at: 0, value: 1 }, { at: 1, value: 1.06, easing: "linear" }] }]
  },
  {
    token: "push-out",
    effect: { kind: "motion", style: "push-out" },
    window: "full",
    tracks: [{ property: "transform.scale", keys: [{ at: 0, value: 1.06 }, { at: 1, value: 1, easing: "linear" }] }]
  },
  {
    token: "emphasis-punch",
    effect: { kind: "emphasis", style: "punch" },
    window: "start",
    durationSeconds: 0.4,
    tracks: [
      {
        property: "transform.scale",
        keys: [{ at: 0, value: 1 }, { at: 0.5, value: 1.12, easing: "easeInOut" }, { at: 1, value: 1, easing: "easeInOut" }]
      }
    ]
  },
  {
    token: "zoom-to-face",
    effect: { kind: "framing" },
    window: "full",
    tracks: [{ property: "transform.scale", keys: [{ at: 0, value: 1.08 }, { at: 1, value: 1.08, easing: "step" }] }]
  }
];

export function motionPresetForEffect(effect: RenderEffectNode): MotionPreset | undefined {
  return MOTION_PRESETS.find((preset) => preset.effect.kind === effect.kind && preset.effect.style === effect.style);
}

