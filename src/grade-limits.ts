import { error, warning } from "./diagnostics.js";
import { gradeIsNew, gradeOverflows, gradeSize, tooMuchGrade, type GradeSize } from "./grade-stages.js";
import { add, frameTime, rangesIntersect, toNumber } from "./rational.js";
import { layerZIndex, toRenderGraph } from "./render-graph.js";
import { runningStages } from "./running-stages.js";
import type { CompiledPlan, CompiledSequence, Diagnostic, PlanOperation, RenderEffectStage, RenderLayer, TimeMap, TimeRange, VideoProfile } from "./types.js";
import { projectedLayerLocalTime } from "./visual-style.js";

/**
 * Footage whose grade runs past what every renderer draws at some frame of the cut: what a renderer
 * is handed there, its own grade with what the adjustments and subcomps running over it add. An
 * error for a grade that uses the newer tags or log footage. An older edit keeps compiling, and is
 * warned of what Slate for Mac leaves out. So is what only shows when a subcomp is opened on its own,
 * where a part the cut trims away plays, or one the cut never places: the cut itself is whole.
 */
export function gradeLimitProblems(plan: CompiledPlan): Diagnostic[] {
  const problems = new Map<string, Diagnostic>();
  // The cut first: what is wrong in it is said once, as it is there.
  for (const { id } of [...plan.sequences].sort((a, b) => Number(b.id === plan.root) - Number(a.id === plan.root))) {
    // Lowering a sequence to find out is for one that could have such a frame.
    if (!mayOverflow(plan, id)) continue;
    const graph = toRenderGraph(plan, { sequenceId: id }), profile = graph.profile ?? plan.profile;
    for (const layer of graph.layers) {
      if ((layer.kind !== "video" && layer.kind !== "image") || problems.has(layer.sourceOperationId) || !overflows(layer, profile)) continue;
      const { stages = [], visualEffects } = layer;
      const isNew = layer.media?.log !== undefined || gradeIsNew(visualEffects) || stages.some(({ entry, chain }) => entry !== undefined || gradeIsNew(chain));
      const drawn = id === plan.root ? "A renderer draws this one" : `Opened on its own, "${id}" shows this one`;
      problems.set(layer.sourceOperationId, isNew && id === plan.root ? error("VML_GRADE_LIMIT", tooMuchGrade, layer.sourceMap) : warning("VML_GRADE_LIMIT", `${tooMuchGrade} ${drawn} without what comes past that.`, layer.sourceMap));
    }
  }
  return [...problems.values()];
}

function overflows(layer: RenderLayer, profile: VideoProfile): boolean {
  const own = layer.visualEffects?.length ?? 0;
  const at = (stages: readonly { chain: readonly unknown[] }[]) => gradeOverflows({ effects: stages.reduce((sum, { chain }) => sum + chain.length, own), steps: stages.length + Number(own > 0) });
  const { stages = [] } = layer;
  if (!at(stages)) return false;
  const running = (of: RenderLayer, frame: number) => runningStages(of, projectedLayerLocalTime(of, frameTime(frame, profile), profile), profile).map(({ stage }) => stage);
  // Every stage as if it showed whole: which of them run then changes only where one starts or ends.
  const whole = { ...layer, stages: stages.map(({ mixAnimations: _mix, ...stage }) => ({ ...stage, mix: 1 })) };
  const changes = framesOfChange(layer, stages, profile);
  return changes.some((start, index) => {
    if (!at(running(whole, start))) return false;
    // How much of a stage shows can be keyframed, and one that shows nothing isn't drawn: that is read frame by frame.
    const end = stages.some(({ mixAnimations }) => mixAnimations?.length) ? changes[index + 1] ?? layer.timeline.durationInFrames : start + 1;
    for (let frame = start; frame < end; frame += 1) if (at(running(layer, frame))) return true;
    return false;
  });
}

/** The frames of a layer where the stages that run on it can change, in order: its first, and those around where one starts or ends. */
function framesOfChange(layer: RenderLayer, stages: readonly RenderEffectStage[], profile: VideoProfile): number[] {
  const first = toNumber(projectedLayerLocalTime(layer, frameTime(0, profile), profile)), rate = toNumber(profile.frameRate);
  const frames = new Set([0]);
  for (const { clock, window } of stages) {
    if (!window) continue;
    const map = clock?.localTimeMap ?? layer.animationContext?.localTimeMap, edges = [toNumber(window.start), toNumber(window.end)];
    for (const time of map ? changesOn(map, edges) : edges) {
      // Found to well within a frame, so the frames on both sides are read, each exactly.
      const near = Math.floor((time - first) * rate);
      for (const frame of [near - 1, near, near + 1, near + 2]) if (frame > 0 && frame < layer.timeline.durationInFrames) frames.add(frame);
    }
  }
  return [...frames].sort((a, b) => a - b);
}

/**
 * The seconds at which a clock changes its pace or jumps, and at which it reads one of `points`. Its first and last
 * stretches run on past their ends, as `sourceAt` reads them: a transition plays a picture on past its item.
 */
function changesOn({ segments, parent }: TimeMap, points: readonly number[]): number[] {
  const read = parent ? changesOn(parent, points) : points;
  return segments.flatMap((segment, index) => {
    const start = toNumber(segment.start), end = toNumber(segment.end), from = toNumber(segment.sourceStart);
    const pace = (toNumber(segment.sourceEnd) - from) / (end - start);
    const times = pace === 0 ? [] : read.map((point) => start + (point - from) / pace);
    return [start, end, ...times.filter((time) => (index === 0 || time > start) && (index === segments.length - 1 || time < end))];
  });
}

/** Whether footage could: its own grade with everything that plays over any of it, wherever a subcomp is trimmed. */
function mayOverflow({ sequences }: CompiledPlan, opened: string): boolean {
  const byId = new Map(sequences.map((sequence) => [sequence.id, sequence]));
  const visit = (sequence: CompiledSequence, inherited: GradeSize): boolean => {
    const playing = sequence.operations.filter((operation) => operation.enabled !== false);
    const adjustments = playing.filter((operation) => operation.kind === "adjustment" && operation.visualEffects?.length);
    // A transition plays a picture on past its item.
    const reaches = playing.some((operation) => operation.transitionIn || operation.transitionOut);
    return playing.some((operation) => {
      const child = operation.refSequenceId === undefined ? undefined : byId.get(operation.refSequenceId);
      if (!child && operation.kind !== "clip" && operation.kind !== "image") return false;
      const cutOut = operation.effects.some((effect) => effect.kind === "background-removal");
      const over = adjustments.filter((adjustment) => (cutOut || layerZIndex(operation) < layerZIndex(adjustment)) && (reaches || rangesIntersect(span(operation), span(adjustment))));
      const size = [operation, ...over].reduce((sum: GradeSize, { visualEffects }) => {
        const { effects, steps } = gradeSize(visualEffects);
        return { effects: sum.effects + effects, steps: sum.steps + steps };
      }, inherited);
      return child ? visit(child, size) : gradeOverflows(size);
    });
  };
  const sequence = byId.get(opened);
  return sequence !== undefined && visit(sequence, { effects: 0, steps: 0 });
}

function span(operation: PlanOperation): TimeRange {
  return { start: operation.start, end: add(operation.start, operation.duration) };
}
