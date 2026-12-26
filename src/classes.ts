import { fromDecimal, seconds } from "./rational.js";
import type { Diagnostic, Effect, MotionStyle, SourceRange } from "./types.js";
import { error } from "./diagnostics.js";

export type ClassTarget = "Segment" | "Clip" | "Title" | "Sequence" | "Gap";

export interface ClassToken {
  effect: Effect["kind"];
  token: string;
  value: "none" | "duration";
}

const EXTENSION_RE = /^([a-z][a-z0-9]*):([A-Za-z][A-Za-z0-9-]*)$/;
const PADDING_RE = /^p-(\d+(?:\.\d+)?)$/;
const JCUT_RE = /^jcut-(\d+(?:\.\d+)?)$/;
const LCUT_RE = /^lcut-(\d+(?:\.\d+)?)$/;

/** Qualitative motion the author directs on a visible layer; valid on Segment/Clip/Title. */
const MOTION_TOKENS: Record<string, { kind: Effect["kind"]; style: MotionStyle }> = {
  "enter-fade": { kind: "enter", style: "fade" },
  "enter-slide-up": { kind: "enter", style: "slide-up" },
  "enter-pop": { kind: "enter", style: "pop" },
  "exit-fade": { kind: "exit", style: "fade" },
  "exit-slide-down": { kind: "exit", style: "slide-down" },
  "push-in": { kind: "motion", style: "push-in" },
  "push-out": { kind: "motion", style: "push-out" },
  "emphasis-punch": { kind: "emphasis", style: "punch" }
};

const MOTION_TARGETS: ClassTarget[] = ["Segment", "Clip", "Title"];

export const classTokens: ClassToken[] = [
  { effect: "framing", token: "zoom-to-face", value: "none" },
  { effect: "background-removal", token: "remove-background", value: "none" },
  { effect: "padding", token: "p-*", value: "duration" },
  { effect: "jcut", token: "jcut-*", value: "duration" },
  { effect: "lcut", token: "lcut-*", value: "duration" },
  ...Object.entries(MOTION_TOKENS).map(([token, { kind }]) => ({ effect: kind, token, value: "none" as const }))
];

export function parseClassName(target: ClassTarget, className: string | undefined, range?: SourceRange): { effects: Effect[]; diagnostics: Diagnostic[] } {
  if (!className) {
    return { effects: [], diagnostics: [] };
  }

  const effects: Effect[] = [];
  const diagnostics: Diagnostic[] = [];

  for (const token of className.split(/\s+/).filter(Boolean)) {
    if (token === "zoom-to-face") {
      if (!supports(target, ["Segment", "Clip"])) {
        diagnostics.push(error("VML_CLASS_TARGET", `Class "${token}" cannot be used on ${target}.`, range));
        continue;
      }
      effects.push({ kind: "framing" });
      continue;
    }

    if (token === "remove-background") {
      if (!supports(target, ["Segment", "Clip"])) {
        diagnostics.push(error("VML_CLASS_TARGET", `Class "${token}" cannot be used on ${target}.`, range));
        continue;
      }
      effects.push({ kind: "background-removal" });
      continue;
    }

    const padding = PADDING_RE.exec(token);
    if (padding) {
      if (!supports(target, ["Segment", "Clip"])) {
        diagnostics.push(error("VML_CLASS_TARGET", `Class "${token}" cannot be used on ${target}.`, range));
        continue;
      }
      effects.push({ kind: "padding", value: fromDecimal(Number(padding[1])) });
      continue;
    }

    const jcut = JCUT_RE.exec(token);
    if (jcut) {
      if (!supports(target, ["Segment", "Clip"])) {
        diagnostics.push(error("VML_CLASS_TARGET", `Class "${token}" cannot be used on ${target}.`, range));
        continue;
      }
      effects.push({ kind: "jcut", value: fromDecimal(Number(jcut[1])) });
      continue;
    }

    const lcut = LCUT_RE.exec(token);
    if (lcut) {
      if (!supports(target, ["Segment", "Clip"])) {
        diagnostics.push(error("VML_CLASS_TARGET", `Class "${token}" cannot be used on ${target}.`, range));
        continue;
      }
      effects.push({ kind: "lcut", value: fromDecimal(Number(lcut[1])) });
      continue;
    }

    const motion = MOTION_TOKENS[token];
    if (motion) {
      if (!supports(target, MOTION_TARGETS)) {
        diagnostics.push(error("VML_CLASS_TARGET", `Class "${token}" cannot be used on ${target}.`, range));
        continue;
      }
      effects.push({ kind: motion.kind, style: motion.style });
      continue;
    }

    // A namespaced class (e.g. "vf:slideUp") is a backend-specific extension: preserved,
    // not resolved here. It survives to the plan and is validated per-target by the
    // capability manifest. Bare unknown tokens still fail loudly.
    const extension = EXTENSION_RE.exec(token);
    if (extension && extension[1] && extension[2]) {
      if (!supports(target, MOTION_TARGETS)) {
        diagnostics.push(error("VML_CLASS_TARGET", `Class "${token}" cannot be used on ${target}.`, range));
        continue;
      }
      effects.push({ kind: "extension", namespace: extension[1], name: extension[2] });
      continue;
    }

    diagnostics.push(error("VML_CLASS_UNKNOWN", `Unknown class "${token}".`, range));
  }

  return { effects, diagnostics };
}

export const compileClasses = parseClassName;

export function serializeClassName(effects: readonly Effect[]): string {
  return effects.map(classTokenForEffect).filter(Boolean).join(" ");
}

function supports(target: ClassTarget, allowed: ClassTarget[]): boolean {
  return allowed.includes(target);
}

function classTokenForEffect(effect: Effect): string {
  if (effect.kind === "framing") {
    return "zoom-to-face";
  }

  if (effect.kind === "background-removal") {
    return "remove-background";
  }

  if (effect.kind === "extension") {
    return effect.namespace && effect.name ? `${effect.namespace}:${effect.name}` : "";
  }

  if (effect.style) {
    const entry = Object.entries(MOTION_TOKENS).find(([, value]) => value.kind === effect.kind && value.style === effect.style);
    return entry ? entry[0] : "";
  }

  if (!effect.value) {
    return "";
  }

  const value = seconds(effect.value).replace(/s$/, "");
  if (effect.kind === "padding") {
    return `p-${value}`;
  }
  if (effect.kind === "jcut") {
    return `jcut-${value}`;
  }
  return `lcut-${value}`;
}
