import { flatEffects, MAX_GRADE_EFFECTS, MAX_GRADE_STAGES } from "./color-grade.js";
import type { AnimationIntent, ColorKey, GradeEffect, MaskIntent, VisualEffect } from "./types.js";

/** One step of a grade once its corrections are laid out: a correction, or the effects written between two. */
export interface GradeStep {
  /** The place in the item's effects of the correction, or of the first effect of the run. */
  entry: number;
  chain: VisualEffect[];
  effectMask?: MaskIntent[];
  key?: ColorKey;
  mix: number;
  mixAnimations?: AnimationIntent[];
}

/**
 * An item's effects as a renderer runs them: `own`, the effects before its first correction, then
 * one step per correction and per run of effects after one, in written order. A correction that is
 * switched off or changes nothing yet runs nothing, and the effects around it join.
 */
export function layGrade(effects: readonly GradeEffect[]): { own: VisualEffect[]; stages: GradeStep[] } {
  const own: VisualEffect[] = [];
  const stages: GradeStep[] = [];
  let run: VisualEffect[] = own;
  effects.forEach((effect, entry) => {
    if (effect.kind !== "correction") {
      if (run !== own && run.length === 0) stages.push({ entry, chain: run, mix: 1 });
      run.push(effect);
      return;
    }
    if (!effect.enabled || effect.effects.length === 0) return;
    const mixAnimations = effect.animations?.map((animation) => ({ ...animation, property: "mix" }));
    stages.push({
      entry,
      chain: effect.effects,
      ...(effect.masks ? { effectMask: effect.masks } : {}),
      ...(effect.key ? { key: effect.key } : {}),
      mix: effect.amount,
      ...(mixAnimations ? { mixAnimations } : {})
    });
    run = [];
  });
  return { own, stages };
}

/** The effects themselves when none is a correction, so an item without one keeps its single chain. */
export function plainChain(effects: readonly GradeEffect[]): VisualEffect[] | undefined {
  const chain = effects.filter((effect): effect is VisualEffect => effect.kind !== "correction");
  return chain.length === effects.length ? chain : undefined;
}

/** The stages a scope (a subcomp placement, an adjustment) pushes onto footage: its whole chain at once, or step by step where it has corrections. */
export function scopeSteps(effects: readonly GradeEffect[] = []): Array<Omit<GradeStep, "entry"> & { entry?: number }> {
  const chain = plainChain(effects);
  if (chain) return chain.length > 0 ? [{ chain, mix: 1 }] : [];
  const { own, stages } = layGrade(effects);
  return [...(own.length > 0 ? [{ entry: 0, chain: own, mix: 1 }] : []), ...stages];
}

/** What a grade comes to in a renderer: its effects, and the steps they are laid out in. */
export interface GradeSize {
  effects: number;
  steps: number;
}

export function gradeSize(effects: readonly GradeEffect[] = []): GradeSize {
  const { own, stages } = layGrade(effects);
  return { effects: own.length + stages.reduce((sum, stage) => sum + stage.chain.length, 0), steps: stages.length + (own.length > 0 ? 1 : 0) };
}

export function gradeOverflows(size: GradeSize): boolean {
  return size.effects > MAX_GRADE_EFFECTS || size.steps > MAX_GRADE_STAGES;
}

/** Said where a grade runs past what every renderer draws. */
export const tooMuchGrade = `A grade holds at most ${MAX_GRADE_EFFECTS} effects and ${MAX_GRADE_STAGES} steps, counting each correction, the effects between corrections, and what adjustments and subcomps add over the clip.`;

/** Uses a tag the limits are an error for. Edits written before them keep compiling, and a renderer that stops short says so. */
export function gradeIsNew(effects: readonly GradeEffect[] = []): boolean {
  return effects.some((effect) => effect.kind === "correction") || flatEffects(effects).some((effect) => effect.kind === "wheels" || effect.kind === "hueCurve");
}

/** Where `layGrade` puts each effect that runs: its entry (and its place inside a correction), and the stage and place it runs at, `own` being the first stage where there is one. */
export function gradePlaces(effects: readonly GradeEffect[]): { entry: number; effect?: number; stage: number; index: number }[] {
  const places: ReturnType<typeof gradePlaces> = [];
  let stages = 0;
  let run: { stage: number; count: number } | undefined;
  effects.forEach((effect, entry) => {
    if (effect.kind !== "correction") {
      run ??= { stage: stages++, count: 0 };
      places.push({ entry, stage: run.stage, index: run.count++ });
      return;
    }
    if (!effect.enabled || effect.effects.length === 0) return;
    const stage = stages++;
    effect.effects.forEach((_, index) => places.push({ entry, effect: index, stage, index }));
    run = undefined;
  });
  return places;
}
