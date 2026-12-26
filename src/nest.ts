import { ownHookNames, placementLent } from "./anchors.js";
import { renderVmlAttributeValue } from "./formatter.js";
import { relativeImportPath } from "./migration.js";
import { paragraphOf, resolveGraph, storylineAnchors, VML_TAGS, type ResolvedProject, type SequenceDefinition, type TimelineItem } from "./model.js";
import { componentTag, SEQUENCES, slug } from "./sequence-files.js";
import { compileSubtree } from "./compiler.js";
import { applySourcePatches, patchedGraph, sameRange } from "./source-patch.js";
import { materializedReplaceText, materializeTranscriptLines, shorthandLocation } from "./transcript-materialize.js";
import { hungOnHooks, removeLine } from "./story.js";
import { narrativeOf, narrativeOwner } from "./narrative.js";
import { saidWords } from "./recorded-words.js";
import { layerZIndex, STORYLINE_Z_INDEX } from "./render-graph.js";
import { effectAnimations } from "./color-grade.js";
import type { CompiledPlan, CompiledSequence, HostFacts, ImportBinding, PlanOperation, ProjectGraph, Rational, SourcePatch, VmlElement, VmlNode } from "./types.js";
import { dirname, isAbsolute, join } from "pathe";
import { add, cmp, mul, rational, sub, toFrames } from "./rational.js";
import { operationTimeMap, timeMapRate } from "./time-map.js";
import { connectedLayerPriority, isAudioOnlyConnected, packLanes } from "./lanes.js";

/** Why a selection cannot be nested, in one line for the person who made it. */
export class NestRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NestRefusal";
  }
}

export interface NestResult {
  /** The new subcomp's file and text. */
  created: { file: string; text: string };
  /** The sequence it came out of, rewritten. */
  parent: { file: string; text: string };
  sequenceId: string;
}

/**
 * Nest a run of a sequence's storyline into a new subcomp, placed where the run was. The run is
 * the selected storyline items and everything between them; it starts and ends on paragraph
 * boundaries, so the story reads the same. What hangs on the run (connected items, sound, beats,
 * directly or by way of each other) moves with it; what it hangs on stays. The subcomp says what
 * the run said, so its paragraphs and segments keep reaching the parent by name.
 */
export function nestFiles(given: ProjectGraph, plan: Pick<CompiledPlan, "sequences" | "profile">, sequenceId: string, operationIds: readonly string[], name: string, existing: ReadonlySet<string> = new Set(), facts: HostFacts = {}): NestResult {
  const { graph, compiled, selected } = spelledOut(given, plan, sequenceId, operationIds, facts);
  const project = resolveGraph(graph);
  const sequence = project.sequences.get(sequenceId);
  if (!sequence) throw new Error(`unknown sequence "${sequenceId}"`);
  const { run, hung, end } = nestedRun(project, plan, sequence, compiled, selected);

  const file = sequence.element.range.file;
  const document = graph.documents.get(file);
  if (!document) throw new Error(`no document for "${file}"`);
  // The name the tab shows is unique as the file is: "Name", then "Name 2", and the id is its slug. A
  // file already on disk (`existing`, by path) keeps its name too.
  const label = unique(name, " ", (candidate) => {
    const path = childPath(graph, slug(candidate));
    return project.sequences.has(slug(candidate)) || graph.documents.has(path) || existing.has(path);
  });
  const id = slug(label);
  const tag = unique(componentTag(id), "", (candidate) => VML_TAGS.has(candidate) || document.imports.some((binding) => binding.name === candidate));
  const childFile = childPath(graph, id);

  const firstItem = run[0];
  const lastItem = run[run.length - 1];
  if (!firstItem || !lastItem) throw new NestRefusal("Select what goes in the subcomp.");
  const runText = document.text.slice(firstItem.element.range.start.offset, lastItem.element.range.end.offset);
  // A subcomp shares its parent's frame rate and canvas: the parent's own say so on it too.
  const shared = sequence.element.attrs.filter((attribute) => ["fps", "size", "sampleRate", "audioChannels"].includes(attribute.name)).map((attribute) => ` ${attribute.name}=${renderVmlAttributeValue(attribute.value)}`).join("");
  const hungTexts = hung.map((element) => document.text.slice(element.range.start.offset, element.range.end.offset));
  const imports = movedImports(document.imports, [...run.map((item) => item.element), ...hung]).map((binding) => {
    const target = isAbsolute(binding.path) ? binding.path : join(dirname(file), binding.path);
    return `import ${binding.name} from "${relativeImportPath(childFile, target)}"`;
  });
  const created = {
    file: childFile,
    text: [
      ...imports,
      ...(imports.length > 0 ? [""] : []),
      `<Sequence id="${id}" name=${renderVmlAttributeValue({ kind: "string", value: label })}${shared}>`,
      "  <Storyline>",
      `    ${runText}`,
      "  </Storyline>",
      ...hungTexts.map((hungText) => `  ${hungText}`),
      "</Sequence>",
      ""
    ].join("\n")
  };

  // The parent places the subcomp where the run was, imports it, and no longer holds what moved.
  // Beats the parent exported that move keep reaching its own parents: it exports them on.
  const forwarded = hung.flatMap((element) => sequence.beats.filter((beat) => beat.export && beat.element === element).map((beat) => beat.id));
  // An instant at the run's very end is past what the subcomp plays: it is forwarded as the placement's end.
  const atEnd = (beat: string) => compiled.hooks.some((hook) => hook.id === beat && !hook.lent && cmp(hook.range.start, end) === 0 && cmp(hook.range.end, end) === 0);
  const names = anchorNames(sequence, project, compiled);
  const placementId = forwarded.length > 0 ? unique(id, "-", (candidate) => names.has(candidate)) : undefined;
  const lastImport = document.imports.at(-1);
  const importLine = `import ${tag} from "${relativeImportPath(file, childFile)}"`;
  const importAt = lastImport?.range.end ?? { ...sequence.element.range.start, line: 1, column: 1, offset: 0 };
  const patches: SourcePatch[] = [
    { kind: "replaceText", range: { file, start: firstItem.element.range.start, end: lastItem.element.range.end }, text: placementId ? `<${tag} id="${placementId}" />` : `<${tag} />` },
    ...hung.map((element) => removeLine(graph, element)),
    ...(placementId ? [{ kind: "insertMarkup" as const, sequenceId: sequence.id, slot: "connected" as const, markup: forwarded.map((beat) => `<Beat id=${renderVmlAttributeValue({ kind: "string", value: beat })} ${atEnd(beat) ? "after" : "on"}=${renderVmlAttributeValue({ kind: "string", value: atEnd(beat) ? placementId : `${placementId}.${beat}` })} export={true} />`).join("\n  ") }] : []),
    { kind: "replaceText", range: { file, start: importAt, end: importAt }, text: lastImport ? `\n${importLine}` : `${importLine}\n` }
  ];
  const result = applySourcePatches(graph, patches, { injectUids: false });
  const parentText = result.files[file];
  if (result.diagnostics.some((diagnostic) => diagnostic.severity === "error") || parentText === undefined) {
    throw new Error(result.diagnostics.map((diagnostic) => diagnostic.message).join("; ") || "making the subcomp changed nothing");
  }
  return { created, parent: { file, text: parentText }, sequenceId: id };
}

// A selection of some of a transcript shorthand's lines nests just those lines: the shorthand is
// spelled out into its clip lines first, as every other edit inside one does. A selection of all
// of them moves the shorthand whole.
function spelledOut(graph: ProjectGraph, plan: Pick<CompiledPlan, "sequences" | "profile">, sequenceId: string, operationIds: readonly string[], facts: HostFacts): { graph: ProjectGraph; compiled: CompiledSequence; selected: ReadonlySet<string> } {
  const compiled = plan.sequences.find((candidate) => candidate.id === sequenceId);
  if (!compiled) throw new Error(`unknown sequence "${sequenceId}"`);
  const selected = new Set(operationIds);
  const storyline = compiled.operations.filter((operation) => operation.track === "storyline");
  const partial = new Map<number, VmlElement>();
  for (const operation of storyline) {
    const shorthand = selected.has(operation.id) ? shorthandLocation(graph, operation) : undefined;
    if (!shorthand || partial.has(shorthand.range.start.offset)) continue;
    if (storyline.some((other) => sameRange(other.sourceMap, shorthand.range) && !selected.has(other.id))) partial.set(shorthand.range.start.offset, shorthand);
  }
  if (partial.size === 0) return { graph, compiled, selected };

  const project = resolveGraph(graph);
  const shorthands = [...partial.values()];
  const next = patchedGraph(graph, applySourcePatches(graph, shorthands.map((element) => materializedReplaceText(graph, element, materializeTranscriptLines(project, element).lines)), { injectUids: false }).files);
  const spelled = compileSubtree(next, facts, compiled.profile ?? plan.profile, sequenceId);
  // A spelled-out line is the same segment said: the selection follows each chosen segment onto its line.
  const lineOf = (operation: PlanOperation) => {
    const line = spelled.operations.find((candidate) => candidate.track === "storyline" && candidate.kind === operation.kind && candidate.transcript?.segment === operation.transcript?.segment);
    if (!line) throw new Error(`segment "${operation.transcript?.segment}" has no line once spelled out`);
    return line.id;
  };
  const inShorthand = (operation: PlanOperation) => shorthands.some((element) => sameRange(operation.sourceMap, element.range));
  const ids = compiled.operations.filter((operation) => selected.has(operation.id)).map((operation) => (operation.track === "storyline" && inShorthand(operation) ? lineOf(operation) : operation.id));
  return { graph: next, compiled: spelled, selected: new Set(ids) };
}

// The run the selection names, and what hangs on it; or why there is none.
function nestedRun(project: ResolvedProject, plan: Pick<CompiledPlan, "sequences" | "profile">, sequence: SequenceDefinition, compiled: CompiledSequence, selected: ReadonlySet<string>): { run: TimelineItem[]; hung: VmlElement[]; end: Rational } {
  const profile = compiled.profile ?? plan.profile;
  const chosen = compiled.operations.filter((operation) => selected.has(operation.id));
  if (chosen.length === 0) throw new NestRefusal("Select what goes in the subcomp.");
  const indices = chosen.filter((operation) => operation.track === "storyline").map((operation) => sequence.storyline.findIndex((item) => sameRange(item.element.range, operation.sourceMap)));
  if (indices.length === 0 || indices.some((index) => index < 0)) throw new NestRefusal("Select a run of the storyline, with what hangs on it.");
  let first = Math.min(...indices);
  let last = Math.max(...indices);
  // A paragraph's written draft that plays nothing goes with its recording.
  const blocks = new Set(sequence.storyline.slice(first, last + 1).flatMap((item) => paragraphOf(item) ?? []));
  const marker = (item: TimelineItem | undefined) => (item?.kind === "draft" || item?.kind === "heading") && item.block !== undefined && blocks.has(item.block);
  while (marker(sequence.storyline[first - 1])) first -= 1;
  while (marker(sequence.storyline[last + 1])) last += 1;
  const run = sequence.storyline.slice(first, last + 1);

  // Nothing played between the selected items is left out, and a transcript goes whole.
  const plays = (item: TimelineItem) => compiled.operations.filter((operation) => operation.track === "storyline" && sameRange(operation.sourceMap, item.element.range));
  if (run.some((item) => plays(item).some((operation) => !selected.has(operation.id)))) throw new NestRefusal("Select a run with nothing left out between its first and last item.");
  if ([run[0], run[run.length - 1], sequence.storyline[first - 1], sequence.storyline[last + 1]].some((item) => item?.kind === "transition")) {
    throw new NestRefusal("A transition at the run's edge would have nothing to join in a subcomp.");
  }
  // A segment said outside the run too would be said twice over once one saying is inside a subcomp.
  const outsideItems = [...sequence.storyline.slice(0, first), ...sequence.storyline.slice(last + 1)];
  const saysSegment = (item: TimelineItem, segment: string) =>
    (item.kind === "clip" && item.segment === segment) || (item.kind === "transcript" && (project.transcripts.get(item.refPath)?.segments.some((candidate) => candidate.id === segment) ?? false));
  if (run.some((item) => item.kind === "clip" && item.segment !== undefined && outsideItems.some((other) => saysSegment(other, item.segment ?? "")))) {
    throw new NestRefusal("A segment the run says is also said outside it; take every saying of it, or none.");
  }
  const inside = new Set(run.flatMap((item) => paragraphOf(item) ?? []));
  const outside = [...sequence.storyline.slice(0, first), ...sequence.storyline.slice(last + 1)].flatMap((item) => paragraphOf(item) ?? []);
  if (outside.some((block) => inside.has(block))) throw new NestRefusal("The run starts or ends inside a paragraph.");

  // What hangs on the run, directly or by way of each other, moves with it. A paragraph name an
  // anchor outside the run also has is that anchor's, not the run's.
  const claimed = new Set([...sequence.storyline.filter((item) => !run.includes(item)).flatMap((item) => storylineAnchors(sequence, item, project)), ...sequence.beats.map((beat) => beat.id)]);
  if ([...inside].some((block) => claimed.has(block))) throw new NestRefusal("Something outside the run is named like one of its paragraphs; rename one first.");
  const own = new Set<string>(inside);
  // A name the sequence has itself is its own anchor's, though a subcomp in the run lends it too.
  const owned = ownHookNames(compiled);
  for (const item of run) {
    for (const anchor of storylineAnchors(sequence, item, project)) own.add(anchor);
    if (item.kind !== "sequence") continue;
    for (const operation of plays(item)) {
      for (const hook of [...placementLent(plan, operation), ...(item.id !== undefined ? placementLent(plan, operation, item.id) : [])]) if (!owned.has(hook.id)) own.add(hook.id);
    }
  }
  const hung = hungOnHooks(sequence, own, project).elements.sort((left, right) => left.range.start.offset - right.range.start.offset);
  // What moves: what the run's items play (a multicam's linked sound too) and what hangs on them.
  const moved = (operation: PlanOperation) => [...run.map((item) => item.element), ...hung].some((element) => sameRange(element.range, operation.sourceMap));
  if (!chosen.every(moved)) {
    throw new NestRefusal("Only what hangs on the run can go in its subcomp.");
  }
  // A subcomp plays only its own length: what hangs past the run's edges would be cut off.
  const span = run.flatMap(plays);
  const runStart = span.reduce((least, operation) => (cmp(operation.start, least) < 0 ? operation.start : least), span[0]?.start ?? rational(0));
  const runEnd = span.reduce((most, operation) => (cmp(add(operation.start, operation.duration), most) > 0 ? add(operation.start, operation.duration) : most), span[0]?.start ?? rational(0));
  // What moves, with the sound a J or L cut plays before or after its picture.
  const moving = compiled.operations.filter(moved);
  // A cut's lead is in the recording's seconds: played faster or slower, it takes that much less or more time.
  const onTimeline = (operation: PlanOperation, seconds: Rational) => {
    const map = operationTimeMap(operation);
    const rate = map ? timeMapRate(map) : undefined;
    return rate && rate.num !== 0 ? mul(seconds, rational(rate.den, Math.abs(rate.num))) : seconds;
  };
  const lead = (operation: PlanOperation, kind: "jcut" | "lcut") => onTimeline(operation, operation.effects.reduce((most, effect) => (effect.kind === kind && effect.value ? add(most, effect.value) : most), rational(0)));
  // Played in reverse, a J cut's sound runs on after the picture and an L cut's before it.
  const reversed = (operation: PlanOperation) => {
    const map = operationTimeMap(operation);
    const rate = map ? timeMapRate(map) : undefined;
    return rate !== undefined && rate.num < 0;
  };
  const before = (operation: PlanOperation) => lead(operation, reversed(operation) ? "lcut" : "jcut");
  const after = (operation: PlanOperation) => lead(operation, reversed(operation) ? "jcut" : "lcut");
  const overhangs = moving.some((operation) => cmp(sub(operation.start, before(operation)), runStart) < 0 || cmp(add(add(operation.start, operation.duration), after(operation)), runEnd) > 0);
  if (overhangs) throw new NestRefusal("Something in or on the run plays past its edges (a J or L cut counts); trim it to the run first.");
  // A subcomp's layers stack beneath the parent's overlays: one that moves must not end up under
  // one that stays and was below it.
  const visual = (operation: PlanOperation) => operation.track === "connected" && !isAudioOnlyConnected(operation);
  const overlaps = (left: Pick<PlanOperation, "start" | "duration">, right: Pick<PlanOperation, "start" | "duration">) => cmp(left.start, add(right.start, right.duration)) < 0 && cmp(right.start, add(left.start, left.duration)) < 0;
  const connected = compiled.operations.filter(visual);
  // Inside a subcomp, what moves draws between the placement (on the storyline) and the parent's
  // overlays above it: it sinks under any of those it drew above.
  const sinks = (above: PlanOperation) => connected.some((below) => !moved(below) && overlaps(above, below) && layerZIndex(below) > STORYLINE_Z_INDEX && layerZIndex(above) > layerZIndex(below));
  if ([...connected.filter(moved), ...span.filter((operation) => !isAudioOnlyConnected(operation))].some(sinks)) {
    throw new NestRefusal("An overlay that moves would end up under one that stays; take them together or move one first.");
  }
  // Overlays are packed again where they end up: those that stay without the run's, and those
  // that move on the subcomp's clock, which starts with the run. None may change places.
  const order = (left: number, right: number) => Math.sign(left - right);
  const keepsStacking = (overlays: PlanOperation[], origin: Rational) => {
    const frame = (time: Rational) => toFrames(sub(time, origin), profile);
    const repacked = new Map(packLanes(overlays.map((operation) => ({ id: operation.id, startFrame: frame(operation.start), endFrame: frame(add(operation.start, operation.duration)), priority: connectedLayerPriority(operation), stackOrder: operation.stackOrder ?? 0 }))).map(({ span, lane }) => [span.id, lane]));
    return overlays.every((first) => overlays.every((second) => first === second || !overlaps(first, second) || order(first.lane, second.lane) === order(repacked.get(first.id) ?? first.lane, repacked.get(second.id) ?? second.lane)));
  };
  if (!keepsStacking(connected.filter((operation) => !moved(operation)), rational(0))) {
    throw new NestRefusal("Taking the run's overlays out would change how the ones that stay stack; move them first.");
  }
  if (!keepsStacking(connected.filter(moved), runStart)) {
    throw new NestRefusal("The run's overlays would stack differently inside a subcomp; nudge one of them first.");
  }
  // A beat that moves spans no more than the subcomp plays (an instant at its very end is the placement's end).
  const beatSpans = sequence.beats.filter((beat) => hung.includes(beat.element)).flatMap((beat) => compiled.hooks.filter((hook) => hook.id === beat.id && !hook.lent));
  const atRunEnd = (range: { start: Rational; end: Rational }) => cmp(range.start, runEnd) === 0 && cmp(range.end, runEnd) === 0;
  if (beatSpans.some((hook) => !atRunEnd(hook.range) && (cmp(hook.range.start, runStart) < 0 || cmp(hook.range.end, runEnd) > 0))) {
    throw new NestRefusal("A marked moment on the run spans past its edges; trim it to the run first.");
  }
  // What the subcomp cannot yet carry: the parent's own buses, and animation on the sequence's clock.
  if (sequence.buses.length > 0) throw new NestRefusal("A sequence with its own buses cannot make subcomps yet.");
  if (moving.some(animatesOnSequenceClock)) throw new NestRefusal("Animation on the sequence's clock cannot move into a subcomp yet.");
  return { run, hung, end: runEnd };
}

// The imports what moves names: tags it is written with, and identifiers its attributes pass.
export function movedImports(imports: readonly ImportBinding[], elements: readonly VmlElement[]): ImportBinding[] {
  const named = new Set<string>();
  const visit = (node: VmlNode): void => {
    if (node.kind !== "element") return;
    named.add(node.name);
    for (const attribute of node.attrs) if (attribute.value.kind === "identifier") named.add(attribute.value.value);
    node.children.forEach(visit);
  };
  elements.forEach(visit);
  return imports.filter((binding) => binding.name !== undefined && named.has(binding.name));
}

// Whether an item animates on the sequence's clock, as compiled: its own animation, its effects' and
// masks', and what it holds, wherever the animation was written (a segment it plays included).
export function animatesOnSequenceClock(operation: PlanOperation): boolean {
  const animations = [...(operation.animations ?? []), ...(operation.mix?.automation ?? []), ...effectAnimations(operation.visualEffects), ...(operation.masks ?? []).flatMap((mask) => mask.animations ?? [])];
  return animations.some((animation) => animation.domain === "sequence") || (operation.children ?? []).some(animatesOnSequenceClock);
}

function childPath(graph: ProjectGraph, id: string): string {
  return join(dirname(graph.entry), SEQUENCES, `${id}.vml`);
}

/**
 * Every name an anchor of a sequence goes by: what its storyline items and beats are named, and every
 * hook it compiles to (paragraphs, segments, moments, what its subcomps lend). A new name given to
 * something in the sequence must be none of these, or it would take an anchor over.
 */
export function anchorNames(sequence: SequenceDefinition, project: ResolvedProject, compiled: CompiledSequence): Set<string> {
  return new Set([...claimedNames(sequence, project), ...compiled.hooks.map((hook) => hook.id)]);
}

// Every name an anchor of a sequence has: what its storyline items and beats are named.
function claimedNames(sequence: SequenceDefinition, project: ResolvedProject): Set<string> {
  return new Set([...sequence.storyline.flatMap((item) => storylineAnchors(sequence, item, project)), ...sequence.beats.map((beat) => beat.id)]);
}

/**
 * What a new subcomp is called when nobody names it: the first few words its first paragraph says,
 * read from the run's narrative, so what a subcomp inside the run says counts, cut to what its
 * placement plays, in the order it plays; else what its first item is called (its text, its
 * footage, its component), else "Subcomp".
 */
export function defaultSubcompName(graph: ProjectGraph, plan: Pick<CompiledPlan, "sequences">, sequenceId: string, operationIds: readonly string[], facts: HostFacts): string {
  const selected = new Set(operationIds);
  const narrative = narrativeOf(plan, sequenceId);
  // Each narrative item by the item of the sequence that plays it: itself, or the subcomp placement it is said through.
  const told = new Map(narrative.operations.map((operation) => [operation.id, { operation, host: narrativeOwner(plan, sequenceId, operation).placement ?? operation }]));
  const said = saidWords(narrative, resolveGraph(graph).assets, facts).filter((word) => {
    const host = told.get(word.operation)?.host;
    return host !== undefined && selected.has(host.id);
  });
  const firstSaid = said[0] ? told.get(said[0].operation)?.operation : undefined;
  const paragraph = said.filter((word) => {
    const operation = told.get(word.operation)?.operation;
    return operation === firstSaid || (firstSaid?.block !== undefined && operation?.block === firstSaid.block);
  });
  const spoken = nameWords(paragraph.flatMap((word) => word.caption.text.split(/\s+/)));
  const first = (plan.sequences.find((candidate) => candidate.id === sequenceId)?.operations ?? []).filter((operation) => selected.has(operation.id) && operation.track === "storyline").sort((left, right) => cmp(left.start, right.start))[0];
  const written = nameWords((first?.text ?? first?.source?.assetId ?? first?.component?.name ?? "").split(/[\s_-]+/));
  const words = spoken.length > 0 ? spoken : written;
  return words.length > 0 ? sentenceCase(words.join(" ")) : "Subcomp";
}

// The first few words, each without the punctuation at its edges.
function nameWords(words: readonly string[]): string[] {
  return words.map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter((word) => word.length > 0).slice(0, 4);
}

/** The first letter capitalized; the rest as it was said or written. */
function sentenceCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function unique(preferred: string, separator: string, taken: (candidate: string) => boolean): string {
  let candidate = preferred;
  for (let index = 2; taken(candidate); index += 1) candidate = `${preferred}${separator}${index}`;
  return candidate;
}
