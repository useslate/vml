import { compile, VmlCompileError } from "./compiler.js";
import { renderElement } from "./formatter.js";
import { stableJson } from "./hash.js";
import { relativeImportPath } from "./migration.js";
import { resolveGraph, type BusDefinition } from "./model.js";
import { motionPresetForEffect } from "./motion-presets.js";
import { anchorNames, animatesOnSequenceClock, movedImports, NestRefusal } from "./nest.js";
import { add, cmp, durationOf, frameTime, max, min, mul, rational, seconds, sub } from "./rational.js";
import { compareRenderLayers, toRenderGraph } from "./render-graph.js";
import { applySourcePatches, patchedGraph, sameRange } from "./source-patch.js";
import { composeTimeMaps, nestedOccurrences, operationTimeMap, sourceAt, timeMapBounds, timeMapRate } from "./time-map.js";
import { identityMinter } from "./timeline-patch.js";
import { effectAnimations } from "./color-grade.js";
import type { AttributeValue, CompiledPlan, HostFacts, PlanOperation, ProjectGraph, Rational, RenderGraph, RenderLayer, SourcePatch, VmlElement } from "./types.js";

const zero = rational(0);
const one = rational(1);

function refuse(reason: string): never {
  throw new NestRefusal(reason);
}

const literal = (value: string): AttributeValue => ({ kind: "string", value });

function attributes(element: VmlElement, changes: Record<string, AttributeValue | undefined>) {
  const attrs = element.attrs.filter(attr => !Object.hasOwn(changes, attr.name));
  for (const [name, value] of Object.entries(changes)) {
    if (value !== undefined) attrs.push({ name, range: element.range, value });
  }
  return { ...element, attrs };
}

function hasAnimation(op: PlanOperation) {
  return op.effects.some(motionPresetForEffect) || op.animations?.length || op.mix?.automation?.length || effectAnimations(op.visualEffects).length ||
    op.masks?.some(mask => mask.animations?.length);
}

// The wrapper draws opacity and transforms once, over the finished picture. Pixel effects,
// in contrast, are a stage on each piece of footage. Neither can silently replace a child's.
function presentation(placement: PlanOperation, wrapper: VmlElement, op: PlanOperation, element: VmlElement) {
  if (op.kind === "gap" || op.kind === "audio") return element;
  if (op.kind === "draft" && (placement.visual || placement.transform)) refuse("A written draft can’t take the compound’s picture settings.");
  const opacity = placement.visual?.opacity ?? 1;
  const changes: Record<string, AttributeValue> = {};
  if (opacity !== 1) {
    if (op.style?.opacity !== undefined || hasAnimation(op)) refuse("A part already styles or animates its opacity.");
    changes.opacity = { kind: "literal", value: opacity * (op.visual?.opacity ?? 1) };
  }
  if (placement.transform && (placement.visual?.region || op.transform || op.layout || op.visual?.region || hasAnimation(op))) {
    refuse("The compound’s transform would change a part’s own framing.");
  }
  if (placement.visualEffects?.length && (op.visualEffects?.length || op.masks?.length)) {
    refuse("The compound’s effects would change the order of a part’s effects or masks.");
  }
  for (const attr of wrapper.attrs) {
    if (attr.name === "fit" && op.visual?.fit) continue;
    if (attr.name === "region" && op.visual?.region) refuse("A part already has its own picture region.");
    if (["fit", "region", "lut", "lutIntensity"].includes(attr.name)) changes[attr.name] = attr.value;
  }
  const extra = wrapper.children.filter(node => node.kind === "element" && ["Transform", "Effects"].includes(node.name));
  const part = attributes(element, changes);
  return extra.length ? { ...part, selfClosing: false, children: [...part.children, ...extra] } : part;
}

/** Replace one placement, not the sequence it plays. Project each item's intersection with
 * the placement on the same rational clocks as the renderer, before quantizing any frames. */
export function breakApartPatches(graph: ProjectGraph, plan: CompiledPlan, sequenceId: string, operationId: string, facts: HostFacts = {}): SourcePatch[] {
  const project = resolveGraph(graph, facts, plan.profile);
  const parent = project.sequences.get(sequenceId);
  const compiled = plan.sequences.find(seq => seq.id === sequenceId);
  const placement = compiled?.operations.find(op => op.id === operationId);
  const instance = placement?.timeMap;
  const wrapper = placement && parent?.storyline.find(item => sameRange(item.element.range, placement.sourceMap))?.element;
  const child = plan.sequences.find(seq => seq.id === placement?.refSequenceId);
  const definition = child && project.sequences.get(child.id);
  if (!parent || !compiled || !placement || !instance || !wrapper || !child || !definition) refuse("Select a compound clip on the storyline.");
  if (!child.duration.num) refuse("The compound has no items to break apart.");
  const rate = timeMapRate(instance);
  if (!rate || rate.num <= 0 || placement.enabled === false || placement.locked) refuse("Choose an unlocked, enabled compound clip with forward playback.");
  if (placement.transitionIn || placement.transitionOut) refuse("Remove the transition on the compound’s edge first.");
  if (wrapper.attrs.some(attr => ["gain", "volume", "mute", "audio", "fadeIn", "fadeOut", "pan", "bus", "channels", "autoLevel", "under"].includes(attr.name))) {
    refuse("Compound audio settings can’t be applied to individual clips exactly.");
  }
  // Words lower a bus the same said inside a compound or outside it, so one that only does that matters to the sounds it carries alone.
  const joins = (id: string) => child.operations.some(op => op.media?.audio && op.mix?.bus === id);
  const changesMix = (bus: BusDefinition) => bus.id !== "master" && (bus.duck?.follow !== "words" || bus.route !== undefined || joins(bus.id) || child.operations.some(op => op.kind === "sequence"));
  if (definition.buses.length || parent.buses.some(changesMix) || child.audioGraph?.channels !== compiled.audioGraph?.channels ||
      child.operations.some(op => op.mix?.duck)) refuse("Breaking apart would change the compound’s audio mix.");
  if (placement.layout || placement.style || placement.masks?.length || hasAnimation(placement) || placement.visual?.blendMode === "screen") {
    refuse("A crop, mask, style, blend or animation needs the whole compound picture.");
  }
  const before = toRenderGraph(plan, { sequenceId });
  if (placement.transform || (placement.visual?.opacity ?? 1) !== 1) {
    const pictures = before.layers.filter(layer => layer.groupPath?.includes(placement.id) && layer.kind !== "gap")
      .sort((a, b) => a.timeline.startFrame - b.timeline.startFrame);
    if (pictures.some((a, i) => i > 0 && overlaps(a, pictures[i - 1]!))) {
      refuse("Overlapping pictures need the compound’s transform or opacity as a group.");
    }
  }
  const window = timeMapBounds(instance);
  const retimed = cmp(rate, one) !== 0;
  const trimmed = window.start.num !== 0 || cmp(window.end, child.duration) !== 0;
  const changedClock = retimed || trimmed;
  const mint = identityMinter(graph);
  const reserved = new Set([...anchorNames(parent, project, compiled), ...anchorNames(definition, project, child)]);
  const operation = (element: VmlElement) => child.operations.find(op => sameRange(op.sourceMap, element.range));
  const occurrence = (op: PlanOperation) => nestedOccurrences(instance, child.duration, { start: op.start, end: add(op.start, op.duration) })[0];
  const patches: SourcePatch[] = [];
  const story: VmlElement[] = [];
  const connected: VmlElement[] = [];
  const replace = (element: VmlElement, text: string) => patches.push({ kind: "replaceText", range: element.range, text });

  const part = (element: VmlElement, op: PlanOperation) => {
    const span = occurrence(op);
    if (!span) return;
    if (op.kind === "adjustment") refuse("An adjustment inside the compound needs its own layer stack.");
    if (animatesOnSequenceClock(op) || (changedClock && hasAnimation(op))) refuse("Breaking apart would move a part’s keyframes.");
    const clipped = cmp(mul(durationOf(span), rate), op.duration) !== 0;
    const changes: Record<string, AttributeValue | undefined> = {};
    if (op.uid) changes.uid = literal(mint("uid", op.uid, reserved));
    if (clipped || retimed || op.durationFromAnchor || (op.kind === "audio" && !op.anchorHook)) {
      const source = operationTimeMap(op);
      if (op.kind === "clip" || op.kind === "sequence" || op.kind === "audio") {
        if (!source || (retimed && op.kind === "audio")) refuse("This sound or clip can’t play at the compound’s speed.");
        const mapped = composeTimeMaps(span.clock, source);
        const bounds = timeMapBounds(mapped);
        // A new edge must not restart a fade. The playback check below rejects
        // removing one that was still audible, including on a linked recording.
        if (clipped) {
          const kept = timeMapBounds(span.clock);
          if (cmp(kept.start, zero) > 0) changes.fadeIn = undefined;
          if (cmp(kept.end, op.duration) < 0) changes.fadeOut = undefined;
        }
        if (clipped || op.durationFromAnchor || op.kind === "audio") changes.range = literal(`${seconds(bounds.start)}..${seconds(bounds.end)}`);
        if (retimed) {
          const speed = timeMapRate(mapped);
          if (!speed || speed.num < 0) refuse("A reversed part can’t also take the compound’s speed.");
          changes.speed = literal(seconds(speed).slice(0, -1));
          changes.playback = undefined;
        }
      } else {
        if (op.kind === "component" || op.kind === "draft") refuse("This trim or speed would change a graphic or draft’s clock.");
        changes.duration = literal(seconds(durationOf(span)));
      }
    }
    return presentation(placement, wrapper, op, attributes(element, changes));
  };

  let transition: VmlElement | undefined;
  for (const item of definition.storyline) {
    if (item.kind === "transition") {
      transition = item.element;
      continue;
    }
    const op = operation(item.element);
    if (!op || item.kind === "transcript") {
      if (changedClock || placement.visual || placement.transform || placement.visualEffects) refuse("Spell out the transcript or story markers before changing their timing or picture.");
      story.push(item.element);
      continue;
    }
    const piece = part(item.element, op);
    if (piece) {
      if (transition && story.length) {
        if (retimed) refuse("A transition can’t join speed-changed clips.");
        story.push(transition);
      }
      story.push(piece);
    }
    transition = undefined;
  }
  const first = story[0];
  if (!first) refuse("The compound has no items to break apart.");
  // A re-anchored item may have inherited its duration from the *whole* placement.
  // Give it that span explicitly, and keep its offset from the same instant.
  let anchor = first.attrs.find(attr => attr.name === "id")?.value;
  const attach = (element: VmlElement, start: Rational) => {
    if (!anchor) {
      anchor = literal(mint("id", "part", reserved));
      // Gaps and written story markers cannot own an id. Mark the same instant instead.
      if (["Gap", "Heading", "Draft", "Transcript"].includes(first.name)) {
        const beat: VmlElement = { kind: "element", name: "Beat", selfClosing: true, attrs: [], children: [], range: wrapper.range };
        connected.push(attributes(beat, { id: anchor, at: literal(seconds(placement.start)) }));
      } else {
        story[0] = attributes(first, { id: anchor });
      }
    }
    return attributes(element, { on: anchor, offset: start.num ? literal(seconds(start)) : undefined });
  };
  for (const { element } of [...definition.connected, ...definition.audio]) {
    const op = operation(element);
    if (!op) continue;
    const piece = part(element, op);
    const span = occurrence(op);
    if (!piece || !span) continue;
    connected.push(changedClock || !op.anchorHook ? attach(piece, span.start) : piece);
  }
  for (const beat of definition.beats) {
    if (changedClock || beat.at || beat.export) refuse("A marked or exported moment needs the compound’s own clock.");
    connected.push(beat.element);
  }
  for (const { element } of [...parent.connected, ...parent.audio]) {
    const op = compiled.operations.find(candidate => sameRange(candidate.sourceMap, element.range));
    if (!op?.anchorHook || !placement.semanticId || !(op.anchorHook === placement.semanticId || op.anchorHook.startsWith(`${placement.semanticId}.`))) continue;
    const attached = attach(element, sub(op.start, placement.start));
    if (op.durationFromAnchor && op.media?.video) {
      const range = op.media.video;
      replace(element, renderElement(attributes(attached, { range: literal(`${seconds(range.start)}..${seconds(range.end)}`) })));
    } else {
      replace(element, renderElement(op.durationFromAnchor ? attributes(attached, { duration: literal(seconds(op.duration)) }) : attached));
    }
  }
  replace(wrapper, story.map(renderElement).join("\n    "));
  if (connected.length) patches.push({ kind: "insertMarkup", sequenceId, slot: "connected", markup: connected.map(renderElement).join("\n  ") });

  // Nest leaves the original imports in place. A compound authored separately may bring a
  // binding the parent doesn't have. Keep the compound import itself, even for its last use.
  const file = wrapper.range.file;
  const imports = graph.documents.get(file)?.imports ?? [];
  const additions = [];
  const childImports = graph.documents.get(definition.documentPath)?.imports ?? [];
  for (const binding of movedImports(childImports, [...story, ...connected])) {
    const existing = imports.find(other => other.name === binding.name);
    if (existing && existing.path !== binding.path) refuse("Two imports use the same name for different files.");
    if (!existing) additions.push(binding);
  }
  const at = imports.at(-1)?.range.end;
  if (at && additions.length) patches.push({ kind: "replaceText", range: { file, start: at, end: at },
    text: additions.map(binding => `\nimport ${binding.name} from "${relativeImportPath(file, binding.path)}"`).join("") });

  const result = applySourcePatches(graph, patches, { injectUids: false });
  const candidate = patchedGraph(graph, result.files);
  const bindings = candidate.documents.get(file)?.imports ?? [];
  additions.forEach((binding, index) => {
    const added = bindings[imports.length + index];
    if (added) added.path = binding.path;
  });
  let next: CompiledPlan;
  try {
    next = compile(candidate, facts, plan.profile);
  } catch (error) {
    if (!(error instanceof VmlCompileError)) throw error;
    if (error.diagnostics.some(d => d.code.startsWith("VML_TRANSITION"))) refuse("The trim cuts through a transition window.");
    refuse(error.diagnostics.find(d => d.severity === "error")?.message ?? error.message);
  }
  const after = toRenderGraph(next, { sequenceId });
  const original = playback(before), revised = playback(after);
  if (stableJson(original.layers) !== stableJson(revised.layers)) refuse("Breaking apart would change the timing, picture, sound or layer order.");
  if (stableJson(original.fades) !== stableJson(revised.fades)) refuse("Breaking apart would change a part’s sound fade.");
  return patches;
}

// audioGainAt measures each ramp in whole frames on the part's clock. Project
// both ends onto the output clock so a speed change can't silently change its slope.
function fadePlacement(graph: RenderGraph, layer: RenderLayer) {
  const mix = layer.mix;
  if (!mix?.fadeInFrames && !mix?.fadeOutFrames) return;
  const { profile } = graph;
  const { duration } = layer.timeline;
  const clock = layer.animationContext?.localTimeMap;
  const rate = clock ? timeMapRate(clock) : one;
  const end = mix.fadeSpan?.end ?? layer.animationContext?.localDuration;
  if (!rate?.num || !profile || !duration || !end) refuse("Breaking apart would change a part’s sound fade.");
  const origin = clock ? sourceAt(clock, zero) : zero;
  const limit = clock ? sourceAt(clock, duration) : duration;
  const output = (time: Rational) => mul(sub(time, origin), rational(rate.den, rate.num));
  const start = mix.fadeSpan?.start ?? zero;
  const fadeInEnd = mix.fadeInFrames && add(start, frameTime(mix.fadeInFrames, profile));
  const fadeOutStart = mix.fadeOutFrames && sub(end, frameTime(mix.fadeOutFrames, profile));
  const fadeIn = fadeInEnd && cmp(fadeInEnd, min(origin, limit)) > 0 ? [output(start), output(fadeInEnd)] : undefined;
  const fadeOut = fadeOutStart && cmp(fadeOutStart, max(origin, limit)) < 0 ? [output(fadeOutStart), output(end)] : undefined;
  return fadeIn || fadeOut ? { fadeIn, fadeOut } : undefined;
}

function overlaps(a: RenderLayer, b: RenderLayer) {
  return a.timeline.startFrame < b.timeline.startFrame + b.timeline.durationInFrames &&
    b.timeline.startFrame < a.timeline.startFrame + a.timeline.durationInFrames;
}

// Repacking connected rows can swap overlapping pictures, and a trim can cut into a
// transition or an audio handle. Check the actual compiled spans and constant source
// clocks, not the row numbers, operation ids or how many maps composed those clocks.
// A part's picture counts the compound's opacity and transform it played under; anything
// else that would draw differently shows as a difference and is refused.
function playback(graph: RenderGraph) {
  const layers = [...graph.layers].sort((a, b) => Number(a.kind === "audio") - Number(b.kind === "audio") ||
    a.timeline.startFrame - b.timeline.startFrame || compareRenderLayers(a, b));
  const transition = (value: RenderLayer["transitionIn"]) => value && { ...value, id: undefined };
  let active: number[] = [];
  const signatures = layers.map((layer, index) => {
    const { startTime, duration, startFrame, durationInFrames } = layer.timeline;
    const map = layer.media?.timeMap;
    active = active.filter(i => overlaps(layers[i]!, layer));
    const above = layer.kind === "audio" ? [] : active.filter(i => compareRenderLayers(layers[i]!, layer) > 0);
    if (layer.kind !== "audio") active.push(index);
    const group = graph.groups.find(candidate => layer.groupPath?.includes(candidate.id));
    return {
      startTime, duration, startFrame, durationInFrames, above, kind: layer.kind, file: layer.media?.file,
      source: map && [sourceAt(map, zero), timeMapRate(map)], text: layer.text, words: layer.words,
      mix: layer.mix && { ...layer.mix, bus: layer.mix.bus?.split("/").at(-1),
        fadeSpan: undefined, fadeInTime: undefined, fadeOutTime: undefined, fadeInFrames: undefined, fadeOutFrames: undefined },
      entering: transition(layer.transitionIn), leaving: transition(layer.transitionOut),
      effects: layer.kind === "audio" ? [] : [...layer.visualEffects ?? [], ...(layer.stages ?? []).flatMap((stage): object[] =>
        stage.entry !== undefined && (stage.key || stage.effectMask || stage.mix !== 1 || stage.mixAnimations)
          ? [{ chain: stage.chain, key: stage.key, effectMask: stage.effectMask, mix: stage.mix, mixAnimations: stage.mixAnimations }] : stage.chain)],
      // With an effect chain, the renderer reads the LUT from that chain exactly once.
      picture: layer.visual && { ...layer.visual, lut: layer.visualEffects?.length ? undefined : layer.visual.lut,
        opacity: layer.visual.opacity * (group?.visual.opacity ?? 1), transform: group?.visual.transform ?? layer.visual.transform }
    };
  });
  // Sounds have no order, among the pictures or among themselves: music that starts with the compound can come before its
  // parts or after them, and is heard the same.
  const parts = signatures.map((signature, index) => ({ signature, key: signature.kind === "audio" ? stableJson(signature) : "", fade: fadePlacement(graph, layers[index]!) }))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return { layers: parts.map(part => part.signature), fades: parts.map(part => part.fade) };
}
