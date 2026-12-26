import { BUILT_IN_BUSES } from "./audio-defaults.js";
import { sliceAnimations } from "./animation.js";
import { operationTimeMap, sourceAt, timeMapBounds, timeMapRate } from "./time-map.js";
import { parseClassName } from "./classes.js";
import { DRAWING_COMPONENT, drawingFrom, drawingSeconds } from "./drawing.js";
import { rangeWording } from "./compiler.js";
import { renderVmlAttributeValue } from "./formatter.js";
import { MOTION_PRESETS } from "./motion-presets.js";
import { authoredAnchorNames, connectedAnchors, lentBy, projectMulticamClock, resolveGraph, type MulticamDefinition, type ResolvedProject, type SegmentDefinition, type TimelineItem } from "./model.js";
import { narrativeOf } from "./narrative.js";
import { parseDocument } from "./parser.js";
import { findPhrase, speechSourceOperation } from "./speech.js";
import { saidWords } from "./recorded-words.js";
import { hookReferences, hungOnHooks, storyItems } from "./story.js";
import { hookNamed, ownHookNames, placementLent } from "./anchors.js";
import { add, cmp, max, min, mul, parseDuration, parseRange, rational, seconds, sub, toNumber } from "./rational.js";
import { materializedReplaceText, materializeTranscriptLines, shorthandLocation } from "./transcript-materialize.js";
import type {
  HostFacts,
  AnimationIntent,
  GradeEffect,
  MaskIntent,
  AttributeValue,
  CompiledPlan,
  CompiledSequence,
  PatchTarget,
  PlanOperation,
  ProjectGraph,
  Rational,
  SourcePatch,
  SourcePosition,
  SourceRange,
  TimeRange,
  VideoProfile,
  VmlDocument,
  VmlElement,
  VmlNode
} from "./types.js";

export type BatchTimelinePatch =
  | { kind: "deleteItems"; sequenceId: string; operationIds: string[] }
  | { kind: "duplicateItems"; sequenceId: string; operationIds: string[] }
  | { kind: "splitItems"; sequenceId: string; operationIds: string[]; frame: number }
  | { kind: "moveItems"; sequenceId: string; operationIds: string[]; deltaFrames: number; beforeOperationId?: string | null };

export type TimelinePatch =
  | BatchTimelinePatch
  | { kind: "trimItem"; sequenceId: string; operationId: string; edge: "start" | "end"; frame: number }
  | { kind: "slipItem"; sequenceId: string; operationId: string; by: Rational }
  | { kind: "splitItem"; sequenceId: string; operationId: string; frame: number }
  | { kind: "cutRangeInItem"; sequenceId: string; operationId: string; range: TimeRange }
  | { kind: "moveItem"; sequenceId: string; operationId: string; frame: number; toTrack?: "storyline" | "connected" }
  | { kind: "deleteItem"; sequenceId: string; operationId: string };

export class UnsupportedPatchError extends Error {
  readonly patch: TimelinePatch | SourcePatch;
  readonly operationId: string;
  readonly sourceFile: string;

  constructor(patch: TimelinePatch | SourcePatch, operation: PlanOperation, message = `Source patch "${patch.kind}" for operation "${operation.id}" is not supported by language source lowering.`) {
    super(message);
    this.name = "UnsupportedPatchError";
    this.patch = patch;
    this.operationId = operation.id;
    this.sourceFile = operation.sourceMap.file;
  }
}

/** `facts` tell the words an item says apart, so what hangs on them follows them through the edit. */
export function lowerTimelinePatch(graph: ProjectGraph, plan: CompiledPlan, patch: TimelinePatch, facts: HostFacts = {}): SourcePatch[] {
  const sequence = requireSequence(plan, patch.sequenceId);
  if (patch.kind === "deleteItems" || patch.kind === "splitItems" || patch.kind === "duplicateItems" || patch.kind === "moveItems") return lowerBatchTimelinePatch(graph, plan, sequence, patch, facts);
  const selected = requireOperation(sequence, patch.operationId);
  const operation = editableOperation(sequence, selected);

  if (patch.kind === "moveItem" && patch.toTrack === undefined && operation.track === "storyline" && sequence.markers.some((marker) => marker.kind === "draft")) {
    const time = frameToTime(patch.frame, sequence.profile ?? plan.profile);
    const { next } = storylineInsertionTarget(sequence, operation, time);
    return lowerBatchTimelinePatch(graph, plan, sequence, {
      kind: "moveItems", sequenceId: sequence.id, operationIds: [operation.id], deltaFrames: 0,
      beforeOperationId: next?.id ?? null
    }, facts);
  }

  const transcriptElement = shorthandLocation(graph, operation);
  if (transcriptElement) {
    return lowerShorthandInteriorPatch(graph, plan, sequence, operation, transcriptElement, patch, facts);
  }

  switch (patch.kind) {
    case "trimItem":
      return trimAuthoredOperation(graph, plan, sequence, operation, patch.edge, patch.frame, facts);
    case "slipItem":
      return slipAuthoredOperation(graph, plan, sequence, operation, patch.by, facts);
    case "splitItem":
      return splitAuthoredOperation(graph, plan, sequence, operation, patch.frame, facts);
    case "cutRangeInItem":
      return cutRangeInAuthoredOperation(graph, plan, sequence, operation, patch.range, sequence.profile ?? plan.profile, facts);
    case "moveItem":
      return moveAuthoredOperation(graph, plan, sequence, operation, patch);
    case "deleteItem":
      return deleteAuthoredOperation(graph, plan, sequence, operation);
  }
}


function lowerBatchTimelinePatch(graph: ProjectGraph, plan: CompiledPlan, sequence: CompiledSequence, patch: BatchTimelinePatch, facts: HostFacts): SourcePatch[] {
  const selected = new Map(patch.operationIds.map((id) => {
    const operation = editableOperation(sequence, requireOperation(sequence, id));
    return [operation.id, operation] as const;
  }));
  const operations = [...selected.values()].sort((a, b) => cmp(a.start, b.start));
  if (operations.length === 0) return [];
  if (operations.some((operation) => operation.locked)) throw new Error("Locked items cannot be edited.");
  const profile = sequence.profile ?? plan.profile;
  const patches: SourcePatch[] = [];
  const shorthand = new Map<VmlElement, { lines: string[]; replacements: Map<number, string[]> }>();
  const project = resolveGraph(graph);
  const usedUids = new Set(sequence.operations.map((operation) => operation.uid));
  const usedIds = new Set(sequence.hooks.map((hook) => hook.id));
  const fresh = (name: string, base: string, used: Set<string | undefined>) => {
    const value = nextIdentity(graph, name, base, [...used]);
    used.add(value);
    return value;
  };
  if (patch.kind === "moveItems") {
    // Magnetic groups never change bands. Mixed groups move only their connected
    // items; a pure storyline group must be contiguous and moves as one block.
    const connected = operations.filter((operation) => operation.track === "connected");
    if (connected.length) {
      const delta = Math.max(patch.deltaFrames, -Math.min(...connected.map((operation) => Math.round(toNumber(operation.start) * profile.frameRate.num / profile.frameRate.den))));
      const leavingHooks = new Set(connected.flatMap((operation) => [...hooksLeavingWith(graph, plan, sequence, operation)]));
      return connected.flatMap((operation) => moveAuthoredOperation(graph, plan, sequence, operation, {
        kind: "moveItem", sequenceId: sequence.id, operationId: operation.id,
        frame: Math.round(toNumber(operation.start) * profile.frameRate.num / profile.frameRate.den) + delta
      }, leavingHooks));
    }
    const spine = sequence.operations.filter((operation) => operation.track === "storyline").sort((a, b) => cmp(a.start, b.start));
    const indices = operations.map((operation) => spine.indexOf(operation));
    if (indices.some((index, i) => index < 0 || (i > 0 && index !== indices[i - 1]! + 1))) throw new Error("Storyline groups must be contiguous.");
    const before = patch.beforeOperationId ? requireOperation(sequence, patch.beforeOperationId) : undefined;
    if (before && before.track !== "storyline") throw new Error("Storyline groups must stay on the storyline.");
    if (before && selected.has(before.id)) return [];
    const remaining = spine.filter((operation) => !selected.has(operation.id));
    const last = remaining.at(-1);
    if (!last) return [];
    const target = before ?? last;
    const insertion = before ? remaining.indexOf(before) : remaining.length;
    if (insertion === indices[0]) return [];
    const order = [...remaining.slice(0, insertion), ...operations, ...remaining.slice(insertion)];

    const draftsMoving = new Map<PlanOperation, VmlElement>();
    const detachedBlocks = new Map<string, string>();
    let destinationDraft: VmlElement | undefined;
    const story = storyItems(graph, sequence.id);
    const storyRanges = story.map((item) => item.element.range);
    const tells = (operation: PlanOperation) => storyRanges.some((range) => sameRange(range, operation.sourceMap));
    const storyOrder = order.filter(tells);
    const usedBlocks = new Set(story.map((item) => item.block));
    // Written text belongs to the recorded run. It moves with the whole run; a fragment
    // that lands in an earlier, separate run must not take the resident paragraph's name.
    for (const draft of story) {
      if (draft.kind !== "draft" || draft.block === undefined || spine.some((operation) => sameRange(operation.sourceMap, draft.element.range))) continue;
      const recorded = storyOrder.filter((operation) => operation.block === draft.block);
      const first = recorded[0];
      if (!first) continue;
      const resident = recorded.find((operation) => !selected.has(operation.id));
      if (!resident) {
        draftsMoving.set(first, draft.element);
        continue;
      }
      if (first !== resident) {
        const firstIndex = storyOrder.indexOf(first);
        const residentIndex = storyOrder.indexOf(resident);
        if (storyOrder.slice(firstIndex, residentIndex).some((operation) => operation.block !== draft.block)) {
          detachedBlocks.set(draft.block, fresh("block", draft.block, usedBlocks));
        }
      }
      if (before === resident) {
        if (first === resident || detachedBlocks.has(draft.block)) {
          destinationDraft = draft.element;
        } else if (first !== operations[0]) {
          // A group can lead with another paragraph before it rejoins this one.
          destinationDraft = draft.element;
          draftsMoving.set(first, draft.element);
        }
      }
    }

    const materialized = new Map<VmlElement, { lines: string[]; removed: Set<number>; insertions: Map<number, string[]> }>();
    const groupFor = (element: VmlElement) => {
      let group = materialized.get(element);
      if (!group) { group = { lines: materializeTranscriptLines(project, element).lines, removed: new Set(), insertions: new Map() }; materialized.set(element, group); }
      return group;
    };
    const source = operations.flatMap((operation) => {
      const draft = draftsMoving.get(operation);
      if (draft && draft !== destinationDraft) patches.push({ kind: "removeElement", target: { sourceRange: draft.range } });
      const prefix = draft ? [elementSource(graph, draft)] : [];
      const detached = operation.block === undefined ? undefined : detachedBlocks.get(operation.block);

      const shorthand = shorthandLocation(graph, operation);
      if (shorthand) {
        const index = materializeTranscriptLines(project, shorthand).indexOf(operation.transcript!.segment!);
        const group = groupFor(shorthand);
        group.removed.add(index);
        const line = group.lines[index]!;
        return [...prefix, detached ? setMarkupAttributes(line, [["block", detached]]) : line];
      }
      const element = requireElementByRange(graph, operation.sourceMap);
      patches.push({ kind: "removeElement", target: patchTarget(operation) });
      const attrs: Array<[string, string]> = [["uid", operation.uid ?? fresh("uid", "clip", usedUids)]];
      if (detached) attrs.push(["block", detached]);
      return [...prefix, serializeElementWithAttributes(graph, element, attrs)];
    });
    const shorthandTarget = shorthandLocation(graph, target);
    if (shorthandTarget) {
      const index = materializeTranscriptLines(project, shorthandTarget).indexOf(target.transcript!.segment!) + (before ? 0 : 1);
      groupFor(shorthandTarget).insertions.set(index, source);
    } else {
      const destination = before ? (destinationDraft?.range.start ?? target.sourceMap.start) : target.sourceMap.end;
      const end = destinationDraft && [...draftsMoving.values()].includes(destinationDraft) ? destinationDraft.range.end : destination;
      patches.push({ kind: "replaceText", range: { file: destinationDraft?.range.file ?? target.sourceMap.file, start: destination, end }, text: `\n${source.join("\n")}\n` });
    }
    for (const [element, group] of materialized) {
      const lines = group.lines.flatMap((line, index) => [...(group.insertions.get(index) ?? []), ...(group.removed.has(index) ? [] : [line])]);
      lines.push(...(group.insertions.get(group.lines.length) ?? []));
      patches.push(materializedReplaceText(graph, element, lines));
    }
    return patches;
  }

  // Evaluate cleanup against the surviving storyline so removing a whole paragraph
  // also removes its attachments, even when no single selected clip owned it alone.
  const cleanupSequence = patch.kind === "deleteItems" ? { ...sequence, operations: sequence.operations.filter((operation) => !selected.has(operation.id)) } : sequence;
  const removals = patch.kind === "deleteItems" ? operations.flatMap((operation) => connectedCleanupPatches(graph, plan, cleanupSequence, operation)) : [];
  const removedRanges = new Set(removals.flatMap((item) => item.kind === "removeElement" && "sourceRange" in item.target ? [JSON.stringify(item.target.sourceRange)] : []));
  for (const operation of operations) {
    if (removedRanges.has(JSON.stringify(operation.sourceMap))) continue;
    if (patch.kind === "splitItems") {
      const time = frameToTime(patch.frame, profile);
      if (cmp(time, operation.start) <= 0 || cmp(time, add(operation.start, operation.duration)) >= 0) continue;
    }
    const element = shorthandLocation(graph, operation);
    if (element) {
      let group = shorthand.get(element);
      if (!group) {
        group = { lines: materializeTranscriptLines(project, element).lines, replacements: new Map() };
        shorthand.set(element, group);
      }
      const materialized = materializeTranscriptLines(project, element);
      const index = materialized.indexOf(operation.transcript!.segment!);
      if (patch.kind === "duplicateItems") {
        const original = group.lines[index]!;
        group.replacements.set(index, [original, setMarkupAttributes(original, [["uid", fresh("uid", operation.uid ?? "clip", usedUids)], ["id", fresh("id", hookIdForOperation(sequence, operation) ?? "clip", usedIds)]], ["id"])]);
      } else {
        const single = lowerShorthandInteriorPatch(graph, plan, sequence, operation, element,
          patch.kind === "deleteItems" ? { kind: "deleteItem", sequenceId: sequence.id, operationId: operation.id } : { kind: "splitItem", sequenceId: sequence.id, operationId: operation.id, frame: patch.frame }, facts);
        const replacement = single.find((item) => item.kind === "replaceText");
        if (replacement?.kind === "replaceText") {
          const lines = replacement.text.split("\n").map((line) => line.trim());
          group.replacements.set(index, patch.kind === "deleteItems" ? [] : lines.slice(index, index + 2));
        }
        patches.push(...single.filter((item) => item.kind !== "replaceText" && item.kind !== "removeElement"));
      }
    } else if (patch.kind === "duplicateItems") {
      const element = requireElementByRange(graph, operation.sourceMap);
      const attrs: Array<[string, string]> = [["uid", fresh("uid", operation.uid ?? "clip", usedUids)]];
      const id = stringAttribute(element, "id") ?? hookIdForOperation(sequence, operation);
      if (id) attrs.push(["id", fresh("id", id, usedIds)]);
      if (operation.track === "connected") {
        const offset = parseDuration(stringAttribute(element, "offset") ?? "0s");
        attrs.push(["offset", seconds(add(offset, operation.duration))]);
      }
      const source = serializeElementWithAttributes(graph, element, attrs);
      patches.push({ kind: "replaceText", range: { ...element.range, start: element.range.end }, text: `\n${source}` });
    } else if (patch.kind === "deleteItems") {
      patches.push({ kind: "removeElement", target: patchTarget(operation) });
    } else {
      patches.push(...splitAuthoredOperation(graph, plan, sequence, operation, patch.frame, facts));
    }
  }
  for (const [element, group] of shorthand) patches.push(materializedReplaceText(graph, element, group.lines.flatMap((line, index) => group.replacements.get(index) ?? [line])));
  // An item split along with the one it hangs on has its length from its own split.
  const rewritten = new Set(patch.kind === "splitItems" ? patches.flatMap((item) => (item.kind === "replaceText" ? [JSON.stringify(item.range)] : [])) : []);
  const edits = patches.filter((item) => item.kind !== "setAttribute" || !("sourceRange" in item.target) || !rewritten.has(JSON.stringify(item.target.sourceRange)));
  const unique = new Map([...edits, ...removals].map((item) => [JSON.stringify(item), item]));
  return [...unique.values()];
}


/**
 * An item written on its own, as a duplicate writes it: a line of a transcript shorthand comes out as the clip it
 * stands for. It leaves off who the item is and where it is placed (`uid`, `id`, `on`, `offset`, `block`), so it can be
 * placed again as a new item with everything else it carries, and the length it took from what it hung on written on
 * it. `portable` plays and looks the same in a project that has the footage but not its transcript or moments: by
 * `range` instead of a transcript `segment` or a `moment`, with what the clip takes from its segment written on it.
 * `hook` is the name `markup` is known by through its segment: placed again beside the original, it needs an `id` of
 * its own, as a duplicate gets. `portable` also writes its times in seconds, not frames, so it plays the same at
 * another frame rate.
 */
export function standaloneItemMarkup(graph: ProjectGraph, plan: CompiledPlan, sequenceId: string, operationId: string): { markup: string; portable: string; hook?: string } {
  const sequence = requireSequence(plan, sequenceId);
  const operation = editableOperation(sequence, requireOperation(sequence, operationId));
  const profile = sequence.profile ?? plan.profile;
  const placement = ["uid", "id", "on", "offset", "block"];
  const segment = operation.transcript?.segment;
  const shorthand = shorthandLocation(graph, operation);
  if (shorthand) {
    const project = resolveGraph(graph);
    const lines = materializeTranscriptLines(project, shorthand);
    const markup = setMarkupAttributes(lines.lines[lines.indexOf(segment!)]!, [], placement);
    return { markup, portable: framesInSeconds(portableClip(graph, project, operation, markup, undefined), profile), hook: segment! };
  }
  const element = requireElementByRange(graph, operation.sourceMap);
  const markup = withOwnLength(operation, serializeElementWithoutAttributes(graph, element, placement));
  if (segment === undefined && !hasAttribute(element, "moment")) return { markup, portable: framesInSeconds(markup, profile) };
  const project = resolveGraph(graph);
  const own = [...project.sequences.values()].flatMap((candidate) => [...candidate.storyline, ...candidate.connected])
    .find((item): item is Extract<TimelineItem, { kind: "clip" }> => item.kind === "clip" && item.element === element);
  if (!own) throw new Error("The copied clip is not on a timeline.");
  const portable = framesInSeconds(portableClip(graph, project, operation, markup, own), profile);
  return segment === undefined ? { markup, portable } : { markup, portable, hook: segment };
}

const FRAMES_RE = /^-?\d+(?:\.\d+)?(?:\/\d+)?f$/;
// The attributes the language reads as a time or a time range: any other string is a name or a value of its own,
// even one written like a frame count (`bus="30f"`).
const TIME_ATTRIBUTES = new Set(["range", "duration", "offset", "at", "fadeIn", "fadeOut", "release"]);

// `markup` with every time and range it writes in frames (`range="30f..90f"`, `duration="45f"`, a keyframe's `at`)
// written in seconds at `profile`'s rate.
function framesInSeconds(markup: string, profile: VideoProfile): string {
  const document = parseDocument("/copied.vml", markup);
  if (document.kind !== "source") throw new Error("copied markup is not VML source");
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const visit = (nodes: VmlNode[]) => {
    for (const node of nodes) {
      if (node.kind !== "element") continue;
      for (const attribute of node.attrs) {
        if (attribute.value.kind !== "string" || !TIME_ATTRIBUTES.has(attribute.name)) continue;
        const parts = attribute.value.value.split("..");
        if (!parts.some((part) => FRAMES_RE.test(part.trim()))) continue;
        const value = parts.map((part) => FRAMES_RE.test(part.trim()) ? seconds(parseDuration(part, profile)) : part).join("..");
        edits.push({ start: attribute.range.start.offset, end: attribute.range.end.offset, text: `${attribute.name}=${renderVmlAttributeValue(stringAttributeValue(value))}` });
      }
      visit(node.children);
    }
  };
  visit(document.nodes);
  return edits.sort((left, right) => right.start - left.start)
    .reduce((text, edit) => `${text.slice(0, edit.start)}${edit.text}${text.slice(edit.end)}`, markup);
}

/** A bus a sequence declares, as Copy carries it to another sequence: its id and its `<Bus>` markup. */
export type CarriedBus = { id: string; markup: string };

/**
 * The buses of sequence `sequenceId` that the copied items `markups` play through or duck under (`bus`, `under`,
 * children included), and in turn the ones those route to or duck under, as another sequence takes them in
 * (`pastedBuses`): each `<Bus>` as the sequence declares it, with its times in seconds. The buses every sequence has
 * (`master`, `dialogue`, `music`, `sfx`, `ambience`) stay behind.
 */
export function portableBuses(graph: ProjectGraph, plan: CompiledPlan, sequenceId: string, markups: string[]): CarriedBus[] {
  const sequence = requireSequence(plan, sequenceId);
  const profile = sequence.profile ?? plan.profile;
  const definition = resolveGraph(graph).sequences.get(sequenceId);
  if (!definition) throw new Error(`unknown sequence "${sequenceId}"`);
  const carried = new Map<string, CarriedBus>();
  const carry = (id: string | undefined): void => {
    const bus = id === undefined || BUILT_IN_BUSES.has(id) || carried.has(id) ? undefined : definition.buses.find((candidate) => candidate.id === id);
    if (!bus) return;
    carried.set(bus.id, { id: bus.id, markup: framesInSeconds(elementSource(graph, bus.element), profile) });
    carry(bus.route);
    carry(bus.under);
  };
  for (const element of markups.flatMap(markupElements)) {
    for (const attribute of element.attrs) {
      if ((attribute.name === "bus" || attribute.name === "under") && attribute.value.kind === "string") carry(attribute.value.value);
    }
  }
  return [...carried.values()];
}

/**
 * How sequence `sequenceId` takes in the buses `carried` (`portableBuses`) that pasted items play through: a bus it
 * declares just the same is used as it is; one it lacks is declared (`declare`); one whose id it already gives another
 * bus is declared under the first free `<id>_<n>`. `names` gives each carried bus that plays here under another id
 * that id, for the pasted items and the carried buses that route to it alike. Asked again once `declare` is in the
 * sequence, it gives the same `names` with nothing left to declare.
 */
export function pastedBuses(graph: ProjectGraph, plan: CompiledPlan, sequenceId: string, carried: CarriedBus[]): { declare: string[]; names: Map<string, string> } {
  const sequence = requireSequence(plan, sequenceId);
  const profile = sequence.profile ?? plan.profile;
  const definition = resolveGraph(graph).sequences.get(sequenceId);
  if (!definition) throw new Error(`unknown sequence "${sequenceId}"`);
  const here = new Map(definition.buses.map((bus) => [bus.id, busShape(framesInSeconds(elementSource(graph, bus.element), profile))]));
  let names = new Map<string, string>();
  // What a bus is called rides on what the buses it routes to or ducks under are called, so they settle together.
  for (let round = 0; round <= carried.length; round += 1) {
    const next = new Map<string, string>();
    const taken = new Set<string>();
    const declare: string[] = [];
    for (const bus of carried) {
      for (let number = 1; ; number += 1) {
        const id = number === 1 ? bus.id : `${bus.id}_${number}`;
        if (taken.has(id)) continue;
        const markup = withBusNames(bus.markup, new Map([...names, [bus.id, id]]));
        const existing = here.get(id);
        if (existing !== undefined && existing !== busShape(markup)) continue;
        if (existing === undefined) declare.push(markup);
        taken.add(id);
        if (id !== bus.id) next.set(bus.id, id);
        break;
      }
    }
    if (next.size === names.size && [...next].every(([id, name]) => names.get(id) === name)) return { declare, names };
    names = next;
  }
  throw new Error("The copied audio buses route through each other in a way this sequence cannot take in.");
}

/**
 * `markup` naming each bus by the name `names` gives it: where an item plays through or ducks under it (`bus`,
 * `under`), and in a `<Bus>`, its own `id` and the bus it routes to (`route`).
 */
export function withBusNames(markup: string, names: ReadonlyMap<string, string>): string {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const element of markupElements(markup)) {
    for (const attribute of element.attrs) {
      const named = attribute.name === "bus" || attribute.name === "under" || (element.name === "Bus" && (attribute.name === "id" || attribute.name === "route"));
      const name = attribute.value.kind === "string" ? names.get(attribute.value.value) : undefined;
      if (named && name !== undefined) edits.push({ start: attribute.range.start.offset, end: attribute.range.end.offset, text: `${attribute.name}=${renderVmlAttributeValue(stringAttributeValue(name))}` });
    }
  }
  return edits.sort((left, right) => right.start - left.start)
    .reduce((text, edit) => `${text.slice(0, edit.start)}${edit.text}${text.slice(edit.end)}`, markup);
}

/** A multicam as Copy carries it to another project: its id and its `<Multicam>` (`portableMulticam`). */
export type CarriedMulticam = { id: string; markup: string };

/**
 * The multicam `id` as another project takes it in (`pastedMulticams`), with the assets its angles play: its
 * `<Multicam>` with every angle's offset worked out as this project plays it and written in seconds (`sync="manual"`),
 * so it plays the same there without the timecode or frame rate it was worked out from.
 */
export function portableMulticam(graph: ProjectGraph, facts: HostFacts, id: string): { multicam: CarriedMulticam; assets: string[] } {
  const project = resolveGraph(graph, facts);
  const definition = project.multicams.get(id);
  if (!definition) throw new Error(`unknown multicam "${id}"`);
  return { multicam: { id, markup: multicamMarkup(project, definition, facts) }, assets: definition.angles.map((angle) => angle.ref) };
}

/**
 * How a project takes in the multicams `carried` (`portableMulticam`) that pasted clips play, once the footage of
 * their angles is here under the ids `assets` gives it (by the id it had where it was copied): one it declares that
 * plays the same is used as it is; one it lacks is declared (`declare`); one whose id it already gives another
 * multicam or an asset is declared under the first free `<id>_<n>`. `names` gives each multicam that plays here under
 * another id that id, for the pasted clips (`withMulticamNames`).
 */
export function pastedMulticams(graph: ProjectGraph, facts: HostFacts, carried: CarriedMulticam[], assets: ReadonlyMap<string, string>): { declare: string[]; names: Map<string, string> } {
  const project = resolveGraph(graph, facts);
  const taken = new Set([...project.assets.keys()]);
  const declare: string[] = [];
  const names = new Map<string, string>();
  const angleAsset = (ref: string): string => {
    const asset = assets.get(ref);
    if (asset === undefined) throw new Error(`The copied multicam plays "${ref}", which did not come into this project with it.`);
    return asset;
  };
  for (const multicam of carried) {
    for (let number = 1; ; number += 1) {
      const id = number === 1 ? multicam.id : `${multicam.id}_${number}`;
      if (taken.has(id)) continue;
      const placed = withAttributes(multicam.markup, (element, attribute, value) => element.name === "Multicam" && attribute === "id" ? id
        : element.name === "Angle" && attribute === "ref" ? angleAsset(value) : undefined);
      const existing = project.multicams.get(id);
      if (existing !== undefined && multicamMarkup(project, existing, facts) !== placed) continue;
      if (existing === undefined) declare.push(placed);
      taken.add(id);
      if (id !== multicam.id) names.set(multicam.id, id);
      break;
    }
  }
  return { declare, names };
}

/** `markup` playing each multicam by the name `names` gives it: a clip's `ref`. */
export function withMulticamNames(markup: string, names: ReadonlyMap<string, string>): string {
  const ref = markupElements(markup)[0]?.attrs.find((attribute) => attribute.name === "ref");
  const name = ref?.value.kind === "string" ? names.get(ref.value.value) : undefined;
  if (!ref || name === undefined) return markup;
  return `${markup.slice(0, ref.range.start.offset)}ref=${renderVmlAttributeValue(stringAttributeValue(name))}${markup.slice(ref.range.end.offset)}`;
}

// A `<Multicam>` as it plays: each angle at the offset its sync works out to, in seconds, and the angle it hears.
function multicamMarkup(project: ResolvedProject, definition: MulticamDefinition, facts: HostFacts): string {
  const clock = projectMulticamClock(project, definition, facts);
  const attribute = (name: string, value: string) => `${name}=${renderVmlAttributeValue(stringAttributeValue(value))}`;
  const audio = definition.audio ?? definition.angles[0]?.id;
  const angles = clock.angles.map((angle) => `\n  <Angle ${attribute("id", angle.id)} ${attribute("ref", angle.assetId)} ${attribute("offset", seconds(angle.offset))} />`);
  return `<Multicam ${attribute("id", definition.id)} sync="manual"${audio === undefined ? "" : ` ${attribute("audio", audio)}`}>${angles.join("")}\n</Multicam>`;
}

// `markup` with the string attributes `rename` gives a new value (from the value written) rewritten where they are.
function withAttributes(markup: string, rename: (element: VmlElement, attribute: string, value: string) => string | undefined): string {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const element of markupElements(markup)) {
    for (const attribute of element.attrs) {
      if (attribute.value.kind !== "string") continue;
      const value = rename(element, attribute.name, attribute.value.value);
      if (value !== undefined) edits.push({ start: attribute.range.start.offset, end: attribute.range.end.offset, text: `${attribute.name}=${renderVmlAttributeValue(stringAttributeValue(value))}` });
    }
  }
  return edits.sort((left, right) => right.start - left.start)
    .reduce((text, edit) => `${text.slice(0, edit.start)}${edit.text}${text.slice(edit.end)}`, markup);
}

// What a `<Bus>` says, apart from how its markup is laid out: its attributes in order of name, and its children's.
function busShape(markup: string): string {
  const shape = (node: VmlNode): string => node.kind !== "element" ? "" : `<${node.name} ${[...node.attrs]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((attribute) => `${attribute.name}=${renderVmlAttributeValue(attribute.value)}`).join(" ")}>${node.children.map(shape).join("")}</>`;
  return markupNodes(markup).map(shape).join("");
}

// Every element `markup` writes, children included.
function markupElements(markup: string): VmlElement[] {
  const elements: VmlElement[] = [];
  const visit = (nodes: VmlNode[]) => {
    for (const node of nodes) {
      if (node.kind !== "element") continue;
      elements.push(node);
      visit(node.children);
    }
  };
  visit(markupNodes(markup));
  return elements;
}

function markupNodes(markup: string): VmlNode[] {
  const document = parseDocument("/copied.vml", markup);
  if (document.kind !== "source") throw new Error("copied markup is not VML source");
  return document.nodes;
}

// A connected item that takes its length from the item it hangs on keeps that length once `on` is left off: footage
// by the range it played, anything else by its duration.
function withOwnLength(operation: PlanOperation, markup: string): string {
  // Audio with no range and no hook plays to the end of its sequence; pasted on a hook it would play its whole file.
  if (operation.kind === "audio" && operation.anchorHook === undefined && operation.source?.range === undefined) {
    return setMarkupAttributes(markup, [["range", renderRange(clipSourceRange(operation))]]);
  }
  // So does an adjustment with no hook and no duration; on a hook it would last as long as that.
  if (operation.kind === "adjustment" && operation.anchorHook === undefined) {
    return setMarkupAttributes(markup, [["duration", seconds(operation.duration)]]);
  }
  if (!operation.durationFromAnchor) return markup;
  const [element] = markupElements(markup);
  const own = element ? ownLengthAttributes(operation, element) : [];
  return setMarkupAttributes(markup, own.flatMap(([name, value]): Array<[string, string]> => (value === null ? [] : [[name, value]])), own.map(([name]) => name));
}

// What gives an item that takes its length from its hook that length, or the first `length` of it, as its own; null for
// an attribute that goes.
function ownLengthAttributes(operation: PlanOperation, element: VmlElement, length = operation.duration): Array<[string, string | null]> {
  if (operation.kind !== "clip") return [["duration", seconds(length)]];
  // Footage that took its length from its hook played from its start that long, unpadded. With a range it plays that
  // range, so its class keeps no padding, which would widen it (and a hook shorter than the padding leaves no range
  // the padding widens back to what it played).
  const className = stringAttribute(element, "class")?.split(/\s+/)
    .filter((token) => token && !parseClassName("Clip", token).effects.some((effect) => effect.kind === "padding")).join(" ");
  // Played backwards, its first part is the end of its footage.
  const played = (): TimeRange => {
    const [first, last] = [editingSourceAt(operation, rational(0)), editingSourceAt(operation, length)];
    return { start: min(first, last), end: max(first, last) };
  };
  return [["range", renderRange(cmp(length, operation.duration) === 0 ? clipSourceRange(operation) : played())], ["class", className || null]];
}

/**
 * Where a clip's segment lends it presentation, each field it does not set itself, as the compiler merges them
 * (`storylineOperation`): the attributes and children of the `<Segment>` that make that field.
 */
const SEGMENT_FIELDS: Array<{ field: keyof SegmentDefinition & keyof Extract<TimelineItem, { kind: "clip" }>; attributes: string[]; children: string[] }> = [
  { field: "edit", attributes: ["edit"], children: [] },
  { field: "enabled", attributes: ["enabled"], children: [] },
  { field: "stackOrder", attributes: ["stackOrder"], children: [] },
  { field: "visual", attributes: ["region", "fit", "opacity", "blend"], children: [] },
  { field: "transform", attributes: [], children: ["Transform"] },
  { field: "layout", attributes: [], children: ["Layout"] },
  { field: "style", attributes: [], children: ["Style"] },
  { field: "typography", attributes: [], children: ["Typography"] },
  { field: "animations", attributes: [], children: ["Animate", "Animation"] },
  { field: "visualEffects", attributes: [], children: ["Effects"] },
  { field: "masks", attributes: [], children: ["Mask"] }
];

// `markup` (the clip `own`, or a shorthand line when absent) playing its footage by the range it resolves to, with
// the classes and presentation it takes from its segment. A range is written narrower by the padding its class
// keeps, which widens it again (`unpadRange`).
function portableClip(graph: ProjectGraph, project: ResolvedProject, operation: PlanOperation, markup: string, own: Extract<TimelineItem, { kind: "clip" }> | undefined): string {
  const id = operation.transcript?.segment;
  const asset = operation.source && project.assets.get(operation.source.assetId);
  const transcript = asset?.transcript === undefined ? undefined : project.transcripts.get(asset.transcript);
  const segment = id === undefined ? undefined : transcript?.segments.find((candidate) => candidate.id === id);
  if (id !== undefined && !segment) throw new Error(`Unknown transcript segment "${id}".`);
  const className = [segment?.className, own?.className].filter(Boolean).join(" ");
  const range = renderRange(unpadPlayedRange(operation, classPadding(className)));
  const placed = setMarkupAttributes(markup, [["range", range], ...(className ? [["class", className] as [string, string]] : [])], ["segment", "moment"]);
  if (!segment) return placed;
  const lent = SEGMENT_FIELDS.filter(({ field }) => segment[field] !== undefined && own?.[field] === undefined);
  const attributes = segment.element.attrs.filter((attr) => lent.some((entry) => entry.attributes.includes(attr.name)))
    .map((attr) => `${attr.name}=${renderVmlAttributeValue(attr.value)}`);
  const children = segment.element.children.flatMap((child) => child.kind === "element" && lent.some((entry) => entry.children.includes(child.name)) ? [elementSource(graph, child)] : []);
  return withMarkup(placed, attributes, children);
}

// `markup` with attributes, written as they are, added to its opening tag and elements added at the end of its children.
function withMarkup(markup: string, attributes: string[], children: string[]): string {
  const openEnd = markupOpeningEnd(markup);
  if (openEnd < 0) throw new Error("element opening tag is incomplete");
  const selfClosing = markup.slice(0, openEnd).trimEnd().endsWith("/");
  const opening = `${markup.slice(0, selfClosing ? markup.lastIndexOf("/", openEnd) : openEnd).trimEnd()}${attributes.map((attribute) => ` ${attribute}`).join("")}`;
  if (selfClosing && children.length === 0) return `${opening} />`;
  const name = /^<([A-Za-z][\w.]*)/.exec(markup)?.[1];
  if (!name) throw new Error("element has no tag name");
  const inside = selfClosing ? "" : markup.slice(openEnd + 1, markup.lastIndexOf("</")).trimEnd();
  return `${opening}>${inside}${children.map((child) => `\n  ${child}`).join("")}\n</${name}>`;
}

function requireSequence(plan: CompiledPlan, sequenceId: string): CompiledSequence {
  const sequence = plan.sequences.find((candidate) => candidate.id === sequenceId);
  if (!sequence) {
    throw new Error(`unknown sequence "${sequenceId}"`);
  }
  return sequence;
}

function requireOperation(sequence: CompiledSequence, operationId: string): PlanOperation {
  const operation = sequence.operations.find((candidate) => candidate.id === operationId);
  if (!operation) {
    throw new Error(`unknown operation "${operationId}"`);
  }
  return operation;
}

function editableOperation(sequence: CompiledSequence, operation: PlanOperation): PlanOperation {
  if (operation.kind !== "audio" || !operation.linkId) return operation;
  const picture = sequence.operations.find((candidate) => candidate.kind === "clip" && candidate.linkId === operation.linkId);
  if (!picture) throw new Error(`Linked audio "${operation.id}" has no editable picture source.`);
  return picture;
}

function editingTimeMap(operation: PlanOperation) {
  return operation.editTimeMap ?? operationTimeMap(operation);
}

function editingSourceAt(operation: PlanOperation, local: Rational): Rational {
  const map = editingTimeMap(operation);
  if (!map) throw new Error("This operation has no editable source clock.");
  return sourceAt(map, local);
}

function lowerShorthandInteriorPatch(
  graph: ProjectGraph,
  plan: CompiledPlan,
  sequence: CompiledSequence,
  operation: PlanOperation,
  transcriptElement: VmlElement,
  patch: TimelinePatch,
  facts: HostFacts
): SourcePatch[] {
  if (operation.track !== "storyline" || operation.kind !== "clip" || operation.transcript?.segment === undefined) {
    throw new UnsupportedPatchError(patch, operation);
  }

  const project = resolveGraph(graph);
  const materialized = materializeTranscriptLines(project, transcriptElement);
  const index = materialized.indexOf(operation.transcript.segment);
  const lines = [...materialized.lines];
  const sourceRange = clipSourceRange(operation);

  if (patch.kind === "trimItem") {
    const target = frameToTime(patch.frame, sequence.profile ?? plan.profile);
    lines[index] = setMarkupAttributes(lines[index] ?? "", [["range", renderRange(trimMediaRange(sourceRange, operation, target, patch.edge))]]);
    return [materializedReplaceText(graph, transcriptElement, lines), ...trimmedAwayPatches(graph, plan, sequence, operation, target, patch.edge, facts)];
  }

  if (patch.kind === "slipItem") {
    const by = slipWithin(operation, patch.by);
    lines[index] = setMarkupAttributes(lines[index] ?? "", [["range", renderRange(slippedRange(operation, by))]]);
    return [materializedReplaceText(graph, transcriptElement, lines), ...slippedAwayPatches(graph, plan, sequence, operation, by, facts)];
  }

  if (patch.kind === "deleteItem") {
    lines.splice(index, 1);
    return [materializedReplaceText(graph, transcriptElement, lines), ...connectedCleanupPatches(graph, plan, sequence, operation)];
  }

  if (patch.kind === "splitItem") {
    const splitAt = frameToTime(patch.frame, sequence.profile ?? plan.profile);
    const local = sub(splitAt, operation.start);
    if (cmp(local, rational(0)) <= 0 || cmp(local, operation.duration) >= 0) {
      throw new Error("split frame must be inside the operation");
    }
    const split = editingSourceAt(operation, local);
    const padding = operationPadding(operation);
    const rightId = rightSplitHookId(graph, sequence, operation);
    const left = setMarkupAttributes(lines[index] ?? "", [["range", renderRange(unpadRangeStrict({ start: sourceRange.start, end: split }, padding, "split"))]]);
    const right = setMarkupAttributes(lines[index] ?? "", [["range", renderRange(unpadRangeStrict({ start: split, end: sourceRange.end }, padding, "split"))], ...(rightId ? [["id", rightId] as [string, string]] : []), ...shorthandRightUid(graph, sequence, lines[index] ?? "")], ["uid", "id"]);
    lines.splice(index, 1, left, right);
    return [materializedReplaceText(graph, transcriptElement, lines), ...connectedRetargetPatches(sequence, operation, splitAt, rightId), ...piecePatches(graph, plan, sequence, operation, rightId, splitAt, splitAt, facts)];
  }

  if (patch.kind === "cutRangeInItem") {
    const { start: cutStart, end: cutEnd } = patch.range;
    const replacement = cutMarkupLines(graph, lines[index] ?? "", operation, sequence, cutStart, cutEnd);
    lines.splice(index, 1, ...replacement.lines);
    return [
      materializedReplaceText(graph, transcriptElement, lines),
      ...connectedCutPatches(sequence, operation, cutStart, cutEnd, replacement.rightId),
      ...piecePatches(graph, plan, sequence, operation, replacement.rightId, cutStart, cutEnd, facts)
    ];
  }

  if (patch.kind !== "moveItem") {
    throw new UnsupportedPatchError(patch, operation);
  }

  const time = frameToTime(patch.frame, sequence.profile ?? plan.profile);
  if (patch.toTrack === "connected") {
    const line = connectedMarkupForDemotedClip(lines[index] ?? "", operation, nearestHook(sequence, time, hooksLeavingWith(graph, plan, sequence, operation)), time);
    lines.splice(index, 1);
    return [materializedReplaceText(graph, transcriptElement, lines), connectedTextInsertionPatch(graph, sequence, line)];
  }

  if (patch.toTrack === "storyline") {
    throw new UnsupportedPatchError(patch, operation);
  }

  const target = storylineInsertionTarget(sequence, operation, time);
  const previous = target.previous ? shorthandSegmentId(target.previous, transcriptElement) : undefined;
  const next = target.next ? shorthandSegmentId(target.next, transcriptElement) : undefined;
  if (previous !== undefined || next !== undefined) {
    const [line] = lines.splice(index, 1);
    const previousIndex = previous !== undefined ? materialized.indexOf(previous) : undefined;
    const nextIndex = next !== undefined ? materialized.indexOf(next) : undefined;
    const destination =
      previousIndex !== undefined
        ? previousIndex + (previousIndex < index ? 1 : 0)
        : nextIndex !== undefined
          ? nextIndex - (nextIndex > index ? 1 : 0)
          : lines.length;
    lines.splice(destination, 0, line ?? "");
    return [materializedReplaceText(graph, transcriptElement, lines)];
  }

  const [line] = lines.splice(index, 1);
  return [materializedReplaceText(graph, transcriptElement, lines), storylineTextInsertionPatch(graph, sequence, target.next, line ?? "")];
}

function trimAuthoredOperation(
  graph: ProjectGraph,
  plan: CompiledPlan,
  sequence: CompiledSequence,
  operation: PlanOperation,
  edge: "start" | "end",
  frame: number,
  facts: HostFacts
): SourcePatch[] {
  const profile = sequence.profile ?? plan.profile;
  const elementTarget = patchTarget(operation);
  const isMedia = operation.kind === "clip" || operation.kind === "sequence";
  // What is on the storyline keeps its place when its start is trimmed, so the first item can take back what was cut off it
  // from before frame 0: what follows it makes room.
  const target = operation.track === "storyline" && edge === "start"
    ? rational(Math.round(frame) * profile.frameRate.den, profile.frameRate.num)
    : frameToTime(frame, profile);

  if (isMedia) {
    const patches = mediaRangePatches(graph, sequence, operation, trimMediaRange(clipSourceRange(operation), operation, target, edge), facts);
    if (operation.track === "connected" && edge === "start") {
      patches.push({
        kind: "setAttribute",
        target: elementTarget,
        name: "offset",
        value: nullableStringAttributeValue(renderOffset(sub(target, anchorStart(plan, operation))))
      });
    }
    patches.push(...animationSlicePatches(requireElementByRange(graph, operation.sourceMap), operation,
      edge === "start" ? sub(target, operation.start) : rational(0),
      edge === "end" ? sub(target, operation.start) : operation.duration, sequence.profile ?? plan.profile));
    patches.push(...trimmedAwayPatches(graph, plan, sequence, operation, target, edge, facts));
    return patches;
  }

  if (operation.kind === "audio") {
    const next = trimMediaRange(audioSourceRange(operation), operation, target, edge);
    const patches: SourcePatch[] = [
      { kind: "setAttribute", target: elementTarget, name: "range", value: stringAttributeValue(renderRange(next)) }
    ];
    if (edge === "start") {
      patches.push({
        kind: "setAttribute",
        target: elementTarget,
        name: "offset",
        value: nullableStringAttributeValue(renderOffset(sub(target, operation.anchorId ? anchorStart(plan, operation) : rational(0))))
      });
    }
    patches.push(...animationSlicePatches(requireElementByRange(graph, operation.sourceMap), operation,
      edge === "start" ? sub(target, operation.start) : rational(0),
      edge === "end" ? sub(target, operation.start) : operation.duration, sequence.profile ?? plan.profile));
    patches.push(...trimmedAwayPatches(graph, plan, sequence, operation, target, edge, facts));
    return patches;
  }

  if (isDurationAuthored(operation.kind) || operation.kind === "text") {
    const nextDuration = trimDuration(operation, target, edge);
    const patches: SourcePatch[] = [
      { kind: "setAttribute", target: elementTarget, name: "duration", value: stringAttributeValue(seconds(nextDuration)) }
    ];
    if (operation.track === "connected" && edge === "start") {
      patches.push({
        kind: "setAttribute",
        target: elementTarget,
        name: "offset",
        value: nullableStringAttributeValue(renderOffset(sub(target, anchorStart(plan, operation))))
      });
    }
    if (edge === "start") patches.push(...hiddenPicturesPatches(operation, sub(target, operation.start), profile));
    patches.push(...animationSlicePatches(requireElementByRange(graph, operation.sourceMap), operation,
      edge === "start" ? sub(target, operation.start) : rational(0),
      edge === "end" ? sub(target, operation.start) : operation.duration, sequence.profile ?? plan.profile));
    return patches;
  }

  throw new Error(`cannot trim ${operation.kind} operations`);
}

// `operation` playing its footage over `next`, with the wording of the words it still says.
function mediaRangePatches(graph: ProjectGraph, sequence: CompiledSequence, operation: PlanOperation, next: TimeRange, facts: HostFacts): SourcePatch[] {
  const element = requireElementByRange(graph, operation.sourceMap);
  const target = patchTarget(operation);
  const patches: SourcePatch[] = [{ kind: "setAttribute", target, name: "range", value: stringAttributeValue(renderRange(next)) }];
  if (hasAttribute(element, "moment")) {
    patches.push({ kind: "setAttribute", target, name: "moment", value: null });
  }
  if (hasAttribute(element, "words")) {
    const words = wordingOf(graph, sequence, element, operation, next, facts);
    patches.push({ kind: "setAttribute", target, name: "words", value: words === undefined ? null : stringAttributeValue(words) });
  }
  return patches;
}

// Another part of a clip's footage in the same place, for the same time: its range moves by `by`, as far as the
// footage goes. Its keyframes and what hangs on the clip itself stay where they are.
function slipAuthoredOperation(graph: ProjectGraph, plan: CompiledPlan, sequence: CompiledSequence, operation: PlanOperation, by: Rational, facts: HostFacts): SourcePatch[] {
  if (operation.kind !== "clip") throw new Error(`cannot slip ${operation.kind} operations`);
  const shift = slipWithin(operation, by);
  return [...mediaRangePatches(graph, sequence, operation, slippedRange(operation, shift), facts), ...slippedAwayPatches(graph, plan, sequence, operation, shift, facts)];
}

function slipWithin(operation: PlanOperation, by: Rational): Rational {
  const played = clipSourceRange(operation);
  const footage = operation.source?.duration;
  const latest = footage && max(rational(0), sub(footage, played.end));
  return max(sub(rational(0), played.start), latest ? min(by, latest) : by);
}

function slippedRange(operation: PlanOperation, by: Rational): TimeRange {
  const played = clipSourceRange(operation);
  return unpadRange({ start: add(played.start, by), end: add(played.end, by) }, operationPadding(operation));
}

// What hangs on a moment or a word that no longer plays goes with it, as when it is trimmed away.
function slippedAwayPatches(graph: ProjectGraph, plan: CompiledPlan, sequence: CompiledSequence, operation: PlanOperation, by: Rational, facts: HostFacts): SourcePatch[] {
  const map = editingTimeMap(operation);
  const rate = (map && timeMapRate(map)) ?? rational(1);
  const lost = mul(by, rational(rate.den, rate.num));
  const end = add(operation.start, operation.duration);
  return cmp(lost, rational(0)) > 0
    ? trimmedAwayPatches(graph, plan, sequence, operation, add(operation.start, lost), "start", facts)
    : trimmedAwayPatches(graph, plan, sequence, operation, add(end, lost), "end", facts);
}

function audioSourceRange(operation: PlanOperation): TimeRange {
  return operation.source?.range ?? operation.media?.audio ?? { start: rational(0), end: operation.duration };
}

function splitAuthoredOperation(graph: ProjectGraph, plan: CompiledPlan, sequence: CompiledSequence, operation: PlanOperation, frame: number, facts: HostFacts): SourcePatch[] {
  const element = requireElementByRange(graph, operation.sourceMap);
  const splitAt = frameToTime(frame, sequence.profile ?? plan.profile);
  const local = sub(splitAt, operation.start);
  if (cmp(local, rational(0)) <= 0 || cmp(local, operation.duration) >= 0) {
    throw new Error("split frame must be inside the operation");
  }

  const replacement =
    (operation.kind === "clip" || operation.kind === "audio" || operation.kind === "sequence")
      ? splitClipMarkup(graph, element, operation, sequence, local, sequence.profile ?? plan.profile, facts)
      : isDurationAuthored(operation.kind) || operation.kind === "text"
        ? splitDurationMarkup(graph, element, operation, sequence, local, sequence.profile ?? plan.profile)
        : undefined;
  if (!replacement) {
    throw new Error(`cannot split ${operation.kind} operations yet`);
  }

  const rightId = rightSplitHookId(graph, sequence, operation);
  return [{ kind: "replaceText", range: operation.sourceMap, text: replacement }, ...connectedRetargetPatches(sequence, operation, splitAt, rightId), ...piecePatches(graph, plan, sequence, operation, rightId, splitAt, splitAt, facts)];
}

/** Cut all reviewed pauses in an item in one rewrite, preserving its original outer edges. */
export function pauseCutPatches(
  graph: ProjectGraph,
  sequence: CompiledSequence,
  cuts: ReadonlyMap<string, TimeRange[]>,
  newBlock: (operationId: string) => string
): SourcePatch[] {
  const project = resolveGraph(graph);
  const owner = project.sequences.get(sequence.id);
  if (!owner) throw new Error("The sequence changed before the pauses could be shortened.");
  const reserved = authoredAnchorNames(owner, project);
  const referenced = new Set(hookReferences(owner, project).map((ref) => ref.hook));
  const mint = identityMinter(graph);
  const patches: SourcePatch[] = [];
  for (const op of sequence.operations) {
    const ranges = cuts.get(op.id);
    if (!ranges) continue;
    const element = requireElementByRange(graph, op.sourceMap);
    if (element.name !== "Clip" || stringAttribute(element, "words") !== undefined || stringAttribute(element, "moment") !== undefined ||
        ownHookList(sequence, op).some((hook) => referenced.has(hook.id)) || (op.block && referenced.has(op.block))) {
      throw new Error("This take has corrections or anchors. Shorten its pauses by hand.");
    }
    // Label the original once. Normalizing the pieces afterwards would give each
    // piece of a previously unlabelled recording its own paragraph.
    const block = op.block ?? newBlock(op.id);
    const indent = indentFor(graph.documents.get(element.range.file)!.text, element.range.start.offset);
    let start = rational(0);
    const lines: string[] = [];
    function keep(end: Rational) {
      if (cmp(start, end) >= 0 || cmp(end, op.duration) > 0) throw new Error("The selected pauses overlap or exceed the clip.");
      const attrs: Array<[string, string]> = [["range", renderRange(sourceRangeForSlice(op, start, end, "cut"))]];
      if (op.block === undefined) attrs.push(["block", block]);
      if (lines.length) for (const name of ["id", "uid"] as const) {
        const value = stringAttribute(element, name);
        if (value) attrs.push([name, mint(name, value, reserved)]);
      }
      lines.push(serializeElementWithAttributes(graph, element, attrs));
    }
    for (const range of ranges) {
      keep(sub(range.start, op.start));
      start = sub(range.end, op.start);
    }
    keep(op.duration);
    patches.push({ kind: "replaceText", range: op.sourceMap, text: lines.join(`\n${indent}`) });
  }
  return patches;
}

function cutRangeInAuthoredOperation(
  graph: ProjectGraph,
  plan: CompiledPlan,
  sequence: CompiledSequence,
  operation: PlanOperation,
  range: TimeRange,
  profile: VideoProfile,
  facts: HostFacts
): SourcePatch[] {
  if (operation.kind !== "clip" && operation.kind !== "audio" && operation.kind !== "sequence") {
    throw new Error(`cannot cut ${operation.kind} operations yet`);
  }

  const element = requireElementByRange(graph, operation.sourceMap);
  const { start: cutStart, end: cutEnd } = range;
  const replacement = cutMarkupForElement(graph, element, operation, sequence, cutStart, cutEnd, profile, facts);
  return [
    { kind: "replaceText", range: operation.sourceMap, text: replacement.lines.join("\n") },
    ...connectedCutPatches(sequence, operation, cutStart, cutEnd, replacement.rightId),
    ...piecePatches(graph, plan, sequence, operation, replacement.rightId, cutStart, cutEnd, facts)
  ];
}

// An item's names that span all of it: its id, and the segment it says under its own name.
function itemNames(sequence: CompiledSequence, operation: PlanOperation, hookId: string): Set<string> {
  const end = add(operation.start, operation.duration);
  return new Set([hookId, ...ownHookList(sequence, operation).filter((hook) => !hook.id.startsWith(`${hookId}.`) && cmp(hook.range.start, operation.start) === 0 && cmp(hook.range.end, end) === 0).map((hook) => hook.id)]);
}

// The hooks an item publishes from its own element. The segments of a transcript shorthand share
// one element: each owns only the hook named for it.
function ownHookList(sequence: CompiledSequence, operation: PlanOperation) {
  const own = operation.sourceMap;
  const same = (range: SourceRange) => range.file === own.file && range.start.offset === own.start.offset && range.end.offset === own.end.offset;
  const shared = sequence.operations.some((other) => other !== operation && same(other.sourceMap));
  return sequence.hooks.filter((hook) => hook.block !== true && same(hook.source) && (!shared || hook.id === operation.semanticId));
}

// What an item with an id cut in two at `from`, playing nothing up to `to`, does to what names it.
// Its `id.name` anchors (the moments of its footage, what its placement lends) and the words beats
// find in it go with the piece that still plays them: one the left piece plays stays its; one only
// the right piece plays is the right piece's, and what names it follows at the same offset; what
// neither plays goes, with what hangs on it. A cut (not a trim) also takes what starts in the cut
// stretch hung on the item, with everything hung on that. With no left piece, the right one keeps
// the item's id.
function piecePatches(graph: ProjectGraph, plan: CompiledPlan, sequence: CompiledSequence, operation: PlanOperation, rightId: string | undefined, from: Rational, to: Rational, facts: HostFacts, options: { trim?: boolean } = {}): SourcePatch[] {
  const hookId = hookIdForOperation(sequence, operation);
  const told = publicLent(plan, sequence, operation);
  if (!hookId && told.length === 0) return [];
  const end = add(operation.start, operation.duration);
  const hasLeft = cmp(from, operation.start) > 0;
  const hasRight = cmp(to, end) < 0;
  const instant = (range: TimeRange) => cmp(range.start, range.end) === 0;
  const left = (range: TimeRange) => cmp(range.start, from) < 0;
  const right = (range: TimeRange) => hasRight && (instant(range) ? cmp(range.start, to) >= 0 : cmp(range.end, to) > 0);
  const renames = hasLeft && rightId !== undefined;
  const anchors = hookId ? subAnchors(plan, sequence, operation, hookId) : [];
  // The right piece's name for one of the item's `id.name` anchors.
  const onRight = (name: string) => (hookId !== undefined && rightId !== undefined ? `${rightId}${name.slice(hookId.length)}` : name);
  const moved = new Map(renames ? anchors.filter((hook) => !left(hook.range) && right(hook.range)).map((hook) => [hook.id, onRight(hook.id)]) : []);
  // An `id.name` anchor, or a name only this placement lends, that no piece plays any more is gone.
  const gone = new Set([...anchors, ...told].filter((hook) => !left(hook.range) && !right(hook.range)).map((hook) => hook.id));
  const names = hookId ? itemNames(sequence, operation, hookId) : new Set<string>();
  // A trim leaves what hangs on the item itself where it is, as it always has.
  const cutAway = options.trim ? [] : sequence.operations.filter((candidate) => candidate.anchorHook !== undefined && names.has(candidate.anchorHook) && cmp(candidate.start, from) >= 0 && cmp(candidate.start, to) < 0);
  for (const candidate of cutAway) for (const hook of ownHookList(sequence, candidate)) gone.add(hook.id);
  const project = resolveGraph(graph);
  const authored = project.sequences.get(sequence.id);
  // A beat on a word the item says: where the phrase starts decides its piece, and which saying it
  // is counts from that piece's start.
  // The words as the compiler matches phrases on them: a word an edit cut in two is one word.
  const spoken = () =>
    saidWords(narrativeOf(plan, sequence.id), project.assets, facts)
      .map((word) => word.caption)
      .filter((word) => cmp(word.start, operation.start) >= 0);
  // Each saying of a phrase: where it starts, and where its first word ends.
  const sayings = (phrase: string): Array<{ start: Rational; firstEnd: Rational }> => {
    const words = spoken();
    const found: Array<{ start: Rational; firstEnd: Rational }> = [];
    // One caption can say a phrase more than once ("ha-ha"): count matches, not captions.
    const most = words.reduce((total, word) => total + word.text.length, 0);
    for (let occurrence = 1; occurrence <= most; occurrence += 1) {
      const match = findPhrase(words, phrase, occurrence);
      const first = match && words[match.first];
      if (!first || cmp(first.start, end) >= 0) break;
      found.push({ start: first.start, firstEnd: add(first.start, first.duration) });
    }
    return found;
  };
  // Each repair with the element it rewrites, so nothing that goes is also rewritten.
  const beatPatches: Array<{ element: VmlElement; patch: SourcePatch }> = [];
  const beatsGone: VmlElement[] = [];
  // What a word beat can find its word in: the item, one of its `id.name` anchors, or a name its
  // placement lends no other placement does. A split leaves that last one whole (the two pieces
  // lend it as one); a cut starts it where what is left of it starts.
  type Anchored = { start: Rational; of: "item" | "named" | "told" };
  const anchored = new Map<string, Anchored>([
    ...[...names].map((name): [string, Anchored] => [name, { start: operation.start, of: "item" }]),
    ...anchors.map((hook): [string, Anchored] => [hook.id, { start: hook.range.start, of: "named" }]),
    ...told.map((hook): [string, Anchored] => [hook.id, { start: hook.range.start, of: "told" }])
  ]);
  const split = cmp(from, to) === 0;
  const followed = new Set<VmlElement>();
  for (const beat of authored?.beats ?? []) {
    const word = beat.word;
    const on = beat.on;
    const anchor = on !== undefined ? anchored.get(on) : undefined;
    const placed = anchor !== undefined && word !== undefined ? hookNamed(sequence.hooks, beat.id) : undefined;
    if (!placed || word === undefined || on === undefined || anchor === undefined) continue;
    // Its own saying is the occurrence-th in its anchor; matches can overlap and share a start, so
    // it is found by place, not by time.
    const inAnchor = sayings(word).filter((saying) => cmp(saying.start, anchor.start) >= 0);
    const own = inAnchor[(beat.occurrence ?? 1) - 1];
    if (!own) continue;
    const said = own.start;
    if (cmp(said, from) < 0) continue;
    // A first word the cut only clips still plays: the phrase starts where what is left of it does.
    const clipped = cmp(said, to) < 0 && cmp(own.firstEnd, to) > 0;
    if (cmp(said, to) < 0 && !clipped) {
      beatsGone.push(beat.element);
      gone.add(beat.id);
      continue;
    }
    const target = { sourceRange: beat.element.range };
    // On the item or one of its `id.name` anchors, it follows the word to the right piece.
    if (renames && anchor.of !== "told") {
      beatPatches.push({ element: beat.element, patch: { kind: "setAttribute", target, name: "on", value: stringAttributeValue(anchor.of === "item" ? rightId : onRight(on)) } });
      followed.add(beat.element);
    }
    // Which saying it is, counted from where its anchor now starts: the sayings after the cut, and
    // those the cut only clips, up to its own.
    const counted = anchor.of === "told" && split ? anchor.start : max(anchor.start, to);
    const clippedFrom = max(anchor.start, from);
    const upToOwn = inAnchor.slice(0, beat.occurrence ?? 1);
    const occurrence = upToOwn.filter((saying) => cmp(saying.start, counted) >= 0 || (cmp(saying.start, clippedFrom) >= 0 && cmp(saying.firstEnd, to) > 0)).length;
    if (occurrence !== (beat.occurrence ?? 1)) beatPatches.push({ element: beat.element, patch: { kind: "setAttribute", target, name: "occurrence", value: nullableStringAttributeValue(occurrence === 1 ? null : String(occurrence)) } });
  }
  const lengths = options.trim || !hasLeft || !hasRight ? [] : keptLengths(graph, sequence, [...anchors.filter((hook) => left(hook.range) && cmp(hook.range.end, from) > 0).map((hook) => hook.id), ...names], from, to);
  if (moved.size === 0 && gone.size === 0 && cutAway.length === 0 && beatPatches.length === 0 && lengths.length === 0) return [];
  const retargets = hookReferences(authored, project).flatMap((reference): Array<{ element: VmlElement; patch: SourcePatch }> => {
    const target = followed.has(reference.element) ? undefined : moved.get(reference.hook);
    return target !== undefined ? [{ element: reference.element, patch: { kind: "setAttribute", target: { sourceRange: reference.element.range }, name: reference.attribute, value: stringAttributeValue(target) } }] : [];
  });
  const removed = new Set([...cutAway.map((candidate) => requireElementByRange(graph, candidate.sourceMap)), ...beatsGone]);
  const hung = (authored ? hungOnHooks(authored, gone, project).elements : []).filter((element) => !removed.has(element));
  const going = new Set([...removed, ...hung]);
  const kept = (repairs: Array<{ element: VmlElement; patch: SourcePatch }>) => repairs.flatMap((repair) => (going.has(repair.element) ? [] : [repair.patch]));
  return [
    ...kept(retargets),
    ...kept(beatPatches),
    ...kept(lengths),
    ...cutAway.map((candidate): SourcePatch => ({ kind: "removeElement", target: patchTarget(candidate) })),
    ...[...beatsGone, ...hung].map((element): SourcePatch => ({ kind: "removeElement", target: { sourceRange: element.range } }))
  ];
}

// What takes its length from one of the names (`hooks`) of an item cut in two at `from`, playing nothing up to `to`, would
// last only as long as the piece it is on: it keeps its length as its own, but for the stretch cut away under it.
function keptLengths(graph: ProjectGraph, sequence: CompiledSequence, hooks: readonly string[], from: Rational, to: Rational): Array<{ element: VmlElement; patch: SourcePatch }> {
  return sequence.operations.flatMap((candidate) => {
    if (!candidate.durationFromAnchor || candidate.anchorHook === undefined || !hooks.includes(candidate.anchorHook)) return [];
    // What starts in the stretch cut away goes with it.
    if (cmp(candidate.start, from) >= 0 && cmp(candidate.start, to) < 0) return [];
    const end = add(candidate.start, candidate.duration);
    const under = max(rational(0), sub(min(end, to), max(candidate.start, from)));
    const element = requireElementByRange(graph, candidate.sourceMap);
    return ownLengthAttributes(candidate, element, sub(candidate.duration, under)).map(([name, value]) => ({ element, patch: { kind: "setAttribute" as const, target: patchTarget(candidate), name, value: nullableStringAttributeValue(value) } }));
  });
}

// The names a storyline placement lends under their own names that no other placement lends too.
function publicLent(plan: CompiledPlan, sequence: CompiledSequence, operation: PlanOperation) {
  const lent = placementLent(plan, operation);
  if (lent.length === 0) return [];
  // Nor a name the sequence has itself: what names it means the sequence's own anchor.
  const elsewhere = new Set([...sequence.operations.filter((other) => other !== operation).flatMap((other) => placementLent(plan, other).map((hook) => hook.id)), ...ownHookNames(sequence)]);
  return lent.filter((hook) => !elsewhere.has(hook.id));
}

// An item's `id.name` anchors: the moments of the footage it plays, or what its placement lends.
function subAnchors(plan: CompiledPlan, sequence: CompiledSequence, operation: PlanOperation, hookId: string) {
  // A placement's are what it lends, each under `id.name`: made from the names, never read off a
  // prefix (a subcomp may lend a name that only looks qualified).
  // Not one the sequence has itself under the same name: that one is its own anchor.
  if (operation.kind === "sequence") {
    const owned = ownHookNames(sequence);
    return placementLent(plan, operation)
      .map((hook) => ({ ...hook, id: `${hookId}.${hook.id}`, segmentId: `${hookId}.${hook.segmentId}` }))
      .filter((hook) => !owned.has(hook.id));
  }
  return ownHookList(sequence, operation).filter((hook) => hook.id.startsWith(`${hookId}.`));
}

function moveAuthoredOperation(
  graph: ProjectGraph,
  plan: CompiledPlan,
  sequence: CompiledSequence,
  operation: PlanOperation,
  patch: Extract<TimelinePatch, { kind: "moveItem" }>,
  leavingHooks = hooksLeavingWith(graph, plan, sequence, operation)
): SourcePatch[] {
  if (patch.toTrack === "storyline") {
    return promoteConnectedOperationToStoryline(graph, sequence, operation, frameToTime(patch.frame, sequence.profile ?? plan.profile), patch);
  }

  if (patch.toTrack === "connected") {
    return demoteStorylineOperationToConnected(graph, plan, sequence, operation, frameToTime(patch.frame, sequence.profile ?? plan.profile), patch);
  }

  const frame = patch.frame;
  if (operation.track === "connected") {
    // Moved within what it already hangs on, it stays hung there; never on itself or what hangs on it.
    const target = nearestHook(sequence, frameToTime(frame, sequence.profile ?? plan.profile), leavingHooks, operation.anchorHook);
    const targetTime = frameToTime(frame, sequence.profile ?? plan.profile);
    const elementTarget = patchTarget(operation);
    const patches: SourcePatch[] = [
      { kind: "setAttribute", target: elementTarget, name: "on", value: stringAttributeValue(target.id) },
      {
        kind: "setAttribute",
        target: elementTarget,
        name: "offset",
        value: nullableStringAttributeValue(renderOffset(sub(targetTime, target.range.start)))
      }
    ];
    return patches;
  }

  const time = frameToTime(frame, sequence.profile ?? plan.profile);
  const insertion = storylineInsertionTarget(sequence, operation, time);
  const shorthandTarget = shorthandInsertionElement(graph, insertion);
  if (shorthandTarget) {
    const element = requireElementByRange(graph, operation.sourceMap);
    const source = graph.documents.get(element.range.file)?.text.slice(element.range.start.offset, element.range.end.offset);
    if (source === undefined) {
      throw new Error(`source document not loaded: ${element.range.file}`);
    }
    const project = resolveGraph(graph);
    const materialized = materializeTranscriptLines(project, shorthandTarget.element);
    const lines = [...materialized.lines];
    const previousSegment = insertion.previous ? shorthandSegmentId(insertion.previous, shorthandTarget.element) : undefined;
    const nextSegment = insertion.next ? shorthandSegmentId(insertion.next, shorthandTarget.element) : undefined;
    const index = previousSegment !== undefined ? materialized.indexOf(previousSegment) + 1 : nextSegment !== undefined ? materialized.indexOf(nextSegment) : lines.length;
    lines.splice(index, 0, source);
    return [{ kind: "removeElement", target: patchTarget(operation) }, materializedReplaceText(graph, shorthandTarget.element, lines)];
  }

  const target = storylineDropTarget(sequence, operation, time);
  return target ? [{ kind: "moveElement", target: patchTarget(operation), destinationOffset: target.destinationOffset }] : [];
}

function promoteConnectedOperationToStoryline(
  graph: ProjectGraph,
  sequence: CompiledSequence,
  operation: PlanOperation,
  time: Rational,
  patch: Extract<TimelinePatch, { kind: "moveItem" }>
): SourcePatch[] {
  if (operation.track !== "connected") {
    throw new UnsupportedPatchError(patch, operation);
  }
  if (!isCrossTrackMovableKind(operation.kind)) {
    throw new UnsupportedPatchError(patch, operation, crossTrackUnsupportedKindMessage(operation.kind));
  }

  const element = requireElementByRange(graph, operation.sourceMap);
  const pinned = pinnedDurationAttrs(element, operation);
  const itemSource = pinned.length > 0
    ? serializeElementWithAttributes(graph, element, pinned, ["on", "offset"])
    : serializeElementWithoutAttributes(graph, element, ["on", "offset"]);
  return [
    { kind: "removeElement", target: patchTarget(operation) },
    storylineInsertionPatch(graph, sequence, operation, time, itemSource, patch)
  ];
}

function demoteStorylineOperationToConnected(
  graph: ProjectGraph,
  plan: CompiledPlan,
  sequence: CompiledSequence,
  operation: PlanOperation,
  time: Rational,
  patch: Extract<TimelinePatch, { kind: "moveItem" }>
): SourcePatch[] {
  const location = findElementLocationByRange(graph, operation.sourceMap);
  if (operation.track !== "storyline") {
    throw new UnsupportedPatchError(patch, operation);
  }
  if (!isCrossTrackMovableKind(operation.kind)) {
    throw new UnsupportedPatchError(patch, operation, crossTrackUnsupportedKindMessage(operation.kind));
  }
  if (!location || !isDirectStorylineChild(location, sequence.id)) {
    throw new UnsupportedPatchError(patch, operation);
  }

  // What the item stops being once connected (what it says, what it lends, its paragraph) must not
  // leave anything hanging. Its id and moments stay anchors where no paragraph has the name (`placedAnchors`).
  const { own, item, authored, project } = ownHooks(graph, plan, sequence, operation);
  const stays = new Set(item ? connectedAnchors(item, project.assets) : []);
  const hung = hungOnHooks(authored, new Set([...own].filter((hook) => !stays.has(hook))), project).elements.filter((element) => element !== location.element);
  if (hung.length > 0) throw new UnsupportedPatchError(patch, operation, "Items hang on what this says on the storyline; move or remove them first.");
  // The hooks that leave with the demoted item, and what hangs on it, are never what it anchors to.
  const leaving = hungOnHooks(authored, own, project).hooks;
  if (sequence.hooks.filter((candidate) => !leaving.has(candidate.id)).length === 0) {
    throw new UnsupportedPatchError(patch, operation, "Storyline operations cannot be demoted because the sequence exposes no hooks to anchor connected items.");
  }

  const hook = nearestHook(sequence, time, leaving);
  const offset = cmp(time, hook.range.start) < 0 ? rational(0) : sub(time, hook.range.start);
  const itemSource = serializeElementWithAttributes(graph, location.element, [
    ["on", hook.id],
    ["offset", renderOffset(offset) ?? "0s"],
    ...pinnedSegmentClipRangeAttrs(operation, classPadding(stringAttribute(location.element, "class"))),
    ...pinnedDurationAttrs(location.element, operation)
  ], operation.transcript?.segment !== undefined ? ["segment"] : []);
  return [{ kind: "removeElement", target: patchTarget(operation) }, connectedTextInsertionPatch(graph, sequence, itemSource)];
}

/** Kinds whose length is their authored `duration`: trimming rewrites it (and an image's split is not lowered yet). */
function isDurationAuthored(kind: PlanOperation["kind"]): boolean {
  return kind === "gap" || kind === "title" || kind === "component" || kind === "image" || kind === "adjustment";
}

function isCrossTrackMovableKind(kind: PlanOperation["kind"]): boolean {
  return kind === "clip" || kind === "title" || kind === "text" || kind === "image" || kind === "component" || kind === "gap" || kind === "sequence";
}

function crossTrackUnsupportedKindMessage(kind: PlanOperation["kind"]): string {
  return `Operations of kind "${kind}" cannot move between storyline and connected tracks.`;
}

/** Cross-track moves change how a duration-less element's length is derived
 *  (storyline defaults vs. inheriting the hook's duration), so pin the compiled
 *  duration explicitly — but only for kinds where `duration` is authorable. */
function pinnedDurationAttrs(element: VmlElement, operation: PlanOperation): Array<[string, string]> {
  const authorable = operation.kind === "title" || operation.kind === "text" || operation.kind === "component" || operation.kind === "gap";
  if (!authorable || hasAttribute(element, "duration")) return [];
  return [["duration", seconds(operation.duration)]];
}

/** Demotion drops `segment=`, so padding declared on the segment definition disappears
 *  with it and the pinned range must stay padded; padding authored on the element's own
 *  class survives to be re-applied, so only that much is baked out. */
function pinnedSegmentClipRangeAttrs(operation: PlanOperation, survivingPadding: Rational | undefined): Array<[string, string]> {
  return operation.kind === "clip" && operation.transcript?.segment !== undefined && operation.source?.range !== undefined
    ? [["range", renderRange(unpadRange(operation.source.range, survivingPadding))]]
    : [];
}

function classPadding(className: string | undefined): Rational | undefined {
  return parseClassName("Clip", className).effects.find((effect) => effect.kind === "padding")?.value;
}

function operationPadding(operation: PlanOperation): Rational | undefined {
  return operation.effects.find((effect) => effect.kind === "padding")?.value;
}

/** Compiled clip ranges are already widened by the `padding` effect (the compiler's
 *  `paddedRange`), and the next compile widens them again. A materialized `range=`
 *  therefore has to carry the narrower authored range that padding grows back into. */
function unpadRange(range: TimeRange, padding: Rational | undefined): TimeRange {
  return padding ? { start: add(range.start, padding), end: sub(range.end, padding) } : range;
}

// The range `operation` plays its footage by (`clipSourceRange`), narrower by `padding`, which widens it back as the
// compiler's `paddedRange` does. Padding stops at the start and the end of the footage, so an edge it pushed against
// one of them stays there.
function unpadPlayedRange(operation: PlanOperation, padding: Rational | undefined): TimeRange {
  const played = clipSourceRange(operation);
  if (!padding) return played;
  const footage = operation.source?.duration;
  return {
    start: cmp(played.start, rational(0)) <= 0 ? played.start : add(played.start, padding),
    end: footage !== undefined && cmp(played.end, footage) >= 0 ? played.end : sub(played.end, padding)
  };
}

// A split or cut landing inside the padding zone would materialize an inverted range.
function unpadRangeStrict(range: TimeRange, padding: Rational | undefined, action: "split" | "cut"): TimeRange {
  const authored = unpadRange(range, padding);
  if (cmp(authored.start, authored.end) >= 0) {
    throw new Error(`${action} must stay clear of the clip's padding`);
  }
  return authored;
}

function isDirectStorylineChild(location: ElementLocation, sequenceId: string): boolean {
  const parent = location.ancestors.at(-1);
  const sequence = location.ancestors.at(-2);
  return parent?.name === "Storyline" && sequence?.name === "Sequence" && stringAttribute(sequence, "id") === sequenceId;
}

function patchTarget(operation: PlanOperation): PatchTarget {
  return { sourceRange: operation.sourceMap, ...(operation.uid ? { uid: operation.uid } : {}) };
}

function frameToTime(frame: number, profile: VideoProfile): Rational {
  return rational(Math.max(0, Math.round(frame)) * profile.frameRate.den, profile.frameRate.num);
}

function renderRange(range: TimeRange): string {
  return `${seconds(range.start)}..${seconds(range.end)}`;
}


function renderOffset(value: Rational): string | null {
  if (cmp(value, rational(0)) === 0) {
    return null;
  }
  return seconds(value);
}

function trimMediaRange(range: TimeRange, operation: PlanOperation, target: Rational, edge: "start" | "end"): TimeRange {
  const map = editingTimeMap(operation);
  const reversed = map && (timeMapRate(map)?.num ?? 1) < 0;
  const dragged = editingSourceAt(operation, sub(target, operation.start));
  const visible = edge === "start"
    ? reversed ? { start: range.start, end: dragged } : { start: dragged, end: range.end }
    : reversed ? { start: dragged, end: range.end } : { start: range.start, end: dragged };
  const authored = unpadRange(visible, operationPadding(operation));
  if (cmp(authored.start, authored.end) >= 0) {
    throw new Error(edge === "start" ? "trim start must stay before clip end" : "trim end must stay after clip start");
  }
  return authored;
}

/** The duration a trim will compile to after its authored values are serialized. */
export function previewTrimmedDuration(operation: PlanOperation, target: Rational, edge: "start" | "end"): Rational {
  const map = editingTimeMap(operation);
  if (operation.kind === "sequence" || (map && (!timeMapRate(map) || (timeMapRate(map)?.num ?? 1) <= 0))) {
    return trimDuration(operation, target, edge);
  }
  if (operation.kind === "clip") {
    const authored = trimMediaRange(clipSourceRange(operation), operation, target, edge);
    const range = parseRange(renderRange(authored));
    const padding = operationPadding(operation);
    const start = padding ? max(rational(0), sub(range.start, padding)) : range.start;
    const end = padding ? add(range.end, padding) : range.end;
    const duration = sub(end, start);
    const rate = operation.effects.find((effect) => effect.kind === "speed")?.value;
    return rate ? mul(duration, rational(rate.den, rate.num)) : duration;
  }
  if (operation.kind === "audio") {
    const range = parseRange(renderRange(trimMediaRange(audioSourceRange(operation), operation, target, edge)));
    return sub(range.end, range.start);
  }
  if (isDurationAuthored(operation.kind) || operation.kind === "text") {
    return parseDuration(seconds(trimDuration(operation, target, edge)));
  }
  return operation.duration;
}

// A trim cuts one end away: what hangs on an anchor it hides (a moment, what a placement lends, a
// word a beat marks) goes with it, as with a cut.
function trimmedAwayPatches(graph: ProjectGraph, plan: CompiledPlan, sequence: CompiledSequence, operation: PlanOperation, target: Rational, edge: "start" | "end", facts: HostFacts): SourcePatch[] {
  const end = add(operation.start, operation.duration);
  const at = max(operation.start, min(target, end));
  const [from, to] = edge === "start" ? [operation.start, at] : [at, end];
  return piecePatches(graph, plan, sequence, operation, undefined, from, to, facts, { trim: true });
}

function trimDuration(operation: PlanOperation, target: Rational, edge: "start" | "end"): Rational {
  const next = edge === "start" ? sub(add(operation.start, operation.duration), target) : sub(target, operation.start);
  if (cmp(next, rational(0)) <= 0) {
    throw new Error("trimmed duration must stay positive");
  }
  return next;
}

function deleteAuthoredOperation(graph: ProjectGraph, plan: CompiledPlan, sequence: CompiledSequence, operation: PlanOperation): SourcePatch[] {
  return [{ kind: "removeElement", target: patchTarget(operation) }, ...connectedCleanupPatches(graph, plan, sequence, operation)];
}

// The hooks an item has where it is: its id, the segment it says, the moments it plays, what a
// subcomp placement lends (also as `id.name`), and its paragraph's when it is the last thing the
// paragraph plays and nothing written holds the paragraph's place.
function ownHooks(graph: ProjectGraph, plan: CompiledPlan, sequence: CompiledSequence, operation: PlanOperation) {
  const project = resolveGraph(graph);
  const authored = project.sequences.get(sequence.id);
  if (!authored) throw new Error(`unknown sequence "${sequence.id}"`);
  const own = new Set<string>();
  const hookId = hookIdForOperation(sequence, operation) ?? operation.semanticId;
  if (hookId !== undefined) own.add(hookId);
  // Every segment of a transcript shorthand shares its element; such a segment's only hook is its name.
  const at = shorthandLocation(graph, operation) ? undefined : operation.sourceMap;
  const sameElement = (range: SourceRange) => at !== undefined && range.file === at.file && range.start.offset === at.start.offset && range.end.offset === at.end.offset;
  for (const hook of sequence.hooks) if (hook.block !== true && sameElement(hook.source)) own.add(hook.id);
  const item = [...authored.storyline, ...authored.connected].find((candidate) => sameElement(candidate.element.range));
  // Only a placement on the storyline lends what its subcomp says.
  if (item?.kind === "sequence") {
    // What another placement on the storyline lends too stays: only its own names leave with this one.
    // Nor does a name the sequence has itself: that one was never this placement's.
    const others = new Set([...sequence.operations.flatMap((other) => (other !== operation ? placementLent(plan, other).map((hook) => hook.id) : [])), ...sequence.hooks.flatMap((hook) => (hook.lent ? [] : [hook.id]))]);
    for (const hook of placementLent(plan, operation, item.id)) if (!others.has(hook.id)) own.add(hook.id);
  }
  const block = operation.block;
  const paragraphEnds =
    block !== undefined &&
    !sequence.operations.some((other) => other !== operation && other.track === "storyline" && other.block === block) &&
    !sequence.markers.some((marker) => marker.kind === "draft" && marker.block === block);
  if (block !== undefined && paragraphEnds) own.add(block);
  return { own, item, authored, project };
}

// The hooks that stop existing when an item leaves where it is: its own, and every anchor hung on those.
function hooksLeavingWith(graph: ProjectGraph, plan: CompiledPlan, sequence: CompiledSequence, operation: PlanOperation): Set<string> {
  const { own, authored, project } = ownHooks(graph, plan, sequence, operation);
  return hungOnHooks(authored, own, project).hooks;
}

// What hangs on an item goes with it: what was hung on its own hooks, and on anchors hung on those.
function connectedCleanupPatches(graph: ProjectGraph, plan: CompiledPlan, sequence: CompiledSequence, operation: PlanOperation): SourcePatch[] {
  const { own, authored, project } = ownHooks(graph, plan, sequence, operation);
  return hungOnHooks(authored, own, project).elements.map((element): SourcePatch => {
    const uid = stringAttribute(element, "uid");
    return { kind: "removeElement", target: { sourceRange: element.range, ...(uid ? { uid } : {}) } };
  });
}

function connectedRetargetPatches(sequence: CompiledSequence, operation: PlanOperation, splitAt: Rational, rightId: string | undefined): SourcePatch[] {
  if (!rightId) {
    return [];
  }
  const hookId = hookIdForOperation(sequence, operation);
  if (!hookId) {
    return [];
  }

  const names = itemNames(sequence, operation, hookId);
  return sequence.operations.flatMap((candidate): SourcePatch[] => {
    if (candidate.anchorHook === undefined || !names.has(candidate.anchorHook) || cmp(candidate.start, splitAt) < 0) return [];
    return [
      { kind: "setAttribute", target: patchTarget(candidate), name: "on", value: stringAttributeValue(rightId) },
      {
        kind: "setAttribute",
        target: patchTarget(candidate),
        name: "offset",
        value: nullableStringAttributeValue(renderOffset(sub(candidate.start, splitAt)))
      }
    ];
  });
}

function connectedCutPatches(sequence: CompiledSequence, operation: PlanOperation, cutStart: Rational, cutEnd: Rational, rightId: string | undefined): SourcePatch[] {
  const hookId = hookIdForOperation(sequence, operation);
  if (!hookId) {
    return [];
  }
  const removedDuration = sub(cutEnd, cutStart);
  const names = itemNames(sequence, operation, hookId);
  return sequence.operations
    .filter((candidate) => candidate.anchorHook !== undefined && names.has(candidate.anchorHook))
    .flatMap((candidate): SourcePatch[] => {
      // What starts in the stretch cut away goes, with what hangs on it (see momentPatches).
      if (cmp(candidate.start, cutStart) >= 0 && cmp(candidate.start, cutEnd) < 0) return [];
      if (cmp(candidate.start, cutEnd) < 0) {
        return [];
      }
      if (rightId) {
        return [
          { kind: "setAttribute", target: patchTarget(candidate), name: "on", value: stringAttributeValue(rightId) },
          {
            kind: "setAttribute",
            target: patchTarget(candidate),
            name: "offset",
            value: nullableStringAttributeValue(renderOffset(sub(candidate.start, cutEnd)))
          }
        ];
      }
      return [
        {
          kind: "setAttribute",
          target: patchTarget(candidate),
          name: "offset",
          value: nullableStringAttributeValue(renderOffset(sub(sub(candidate.start, operation.start), removedDuration)))
        }
      ];
    });
}

function hookIdForOperation(sequence: CompiledSequence, operation: PlanOperation): string | undefined {
  if (!["clip", "audio", "sequence", "title", "text", "image"].includes(operation.kind) || operation.semanticId === undefined) {
    return undefined;
  }
  // A hook of that name it publishes itself, not one another item has.
  const semanticId = operation.semanticId;
  return ownHookList(sequence, operation).some((hook) => hook.id === semanticId) ? semanticId : undefined;
}

function rightSplitHookId(graph: ProjectGraph, sequence: CompiledSequence, operation: PlanOperation): string | undefined {
  const hookId = hookIdForOperation(sequence, operation);
  if (!hookId) return undefined;
  // The right piece's id names every moment of its footage, or everything its subcomp lends, as
  // `id.name`, played or not: none of those may be taken either.
  const project = resolveGraph(graph);
  const child = operation.kind === "sequence" && operation.track === "storyline" && operation.refSequenceId !== undefined ? project.sequences.get(operation.refSequenceId) : undefined;
  const asset = operation.source ? project.assets.get(operation.source.assetId) : undefined;
  const names = child ? lentBy(project, child) : (asset?.moments ?? []).map((moment) => moment.id);
  return dedupedStorylineId(sequence, `${hookId}_2`, names.map((name) => `.${name}`));
}

function dedupedStorylineId(sequence: CompiledSequence, preferred: string, suffixes: readonly string[] = []): string {
  const used = new Set([
    ...sequence.hooks.map((hook) => hook.id),
    ...sequence.operations.map((operation) => operation.semanticId).filter((id): id is string => id !== undefined)
  ]);
  const taken = (candidate: string) => used.has(candidate) || suffixes.some((suffix) => used.has(`${candidate}${suffix}`));
  let candidate = preferred;
  let index = 3;
  while (taken(candidate)) {
    candidate = `${preferred.replace(/_\d+$/, "")}_${index}`;
    index += 1;
  }
  return candidate;
}

// Where the hook a connected item hangs on starts: its offset counts from there.
function anchorStart(plan: CompiledPlan, operation: PlanOperation): Rational {
  if (!operation.anchorHook) return operation.start;
  const hooks = plan.sequences.find((sequence) => sequence.id === operation.sequenceId)?.hooks ?? [];
  const hook = hookNamed(hooks, operation.anchorHook) ?? hooks.find((candidate) => candidate.id === operation.anchorHook);
  return hook ? hook.range.start : operation.start;
}

// The nearest hook a connected item can name: one name, one hook.
function nearestHook(sequence: CompiledSequence, time: Rational, excluded: ReadonlySet<string>, preferred?: string) {
  const named = sequence.hooks.filter((candidate) => !excluded.has(candidate.id));
  const hook = named
    .filter((candidate) => hookNamed(named, candidate.id) === candidate)
    .map((candidate) => ({ hook: candidate, distance: distanceToRange(candidate.range, time) }))
    // At one distance: the one asked for, then an item's own name over a name its segment gives it.
    .sort((left, right) => left.distance - right.distance || Number(right.hook.id === preferred) - Number(left.hook.id === preferred) || Number(right.hook.id === right.hook.segmentId) - Number(left.hook.id === left.hook.segmentId))[0]?.hook;
  if (!hook) {
    throw new Error("connected timeline edits require exposed hooks");
  }
  return hook;
}

function distanceToRange(range: TimeRange, time: Rational): number {
  if (cmp(time, range.start) < 0) return Math.abs(toNumber(sub(range.start, time)));
  if (cmp(time, range.end) > 0) return Math.abs(toNumber(sub(time, range.end)));
  return 0;
}

function storylineDropTarget(sequence: CompiledSequence, operation: PlanOperation, time: Rational): { destinationOffset: number } | undefined {
  const target = storylineInsertionTarget(sequence, operation, time);
  if (target.next) {
    return { destinationOffset: target.next.sourceMap.start.offset };
  }
  return target.previous ? { destinationOffset: target.previous.sourceMap.end.offset } : undefined;
}

function storylineInsertionPatch(
  graph: ProjectGraph,
  sequence: CompiledSequence,
  operation: PlanOperation,
  time: Rational,
  itemSource: string,
  patch: Extract<TimelinePatch, { kind: "moveItem" }>
): SourcePatch {
  const target = storylineInsertionTarget(sequence, operation, time);
  const shorthandTarget = shorthandInsertionElement(graph, target);
  if (shorthandTarget) {
    const project = resolveGraph(graph);
    const materialized = materializeTranscriptLines(project, shorthandTarget.element);
    const lines = [...materialized.lines];
    const previousSegment = target.previous ? shorthandSegmentId(target.previous, shorthandTarget.element) : undefined;
    const nextSegment = target.next ? shorthandSegmentId(target.next, shorthandTarget.element) : undefined;
    const index = previousSegment !== undefined ? materialized.indexOf(previousSegment) + 1 : nextSegment !== undefined ? materialized.indexOf(nextSegment) : lines.length;
    lines.splice(index, 0, itemSource);
    return materializedReplaceText(graph, shorthandTarget.element, lines);
  }

  return storylineTextInsertionPatch(graph, sequence, target.next, itemSource);
}

function storylineInsertionTarget(
  sequence: CompiledSequence,
  operation: PlanOperation,
  time: Rational
): { previous?: PlanOperation; next?: PlanOperation } {
  const candidates = sequence.operations
    .filter((candidate) => candidate.track === "storyline" && candidate.id !== operation.id)
    .sort((left, right) => cmp(left.start, right.start));
  let previous: PlanOperation | undefined;
  for (const candidate of candidates) {
    const midpoint = add(candidate.start, rational(candidate.duration.num, candidate.duration.den * 2));
    if (cmp(time, midpoint) < 0) {
      return previous ? { previous, next: candidate } : { next: candidate };
    }
    previous = candidate;
  }
  return previous ? { previous } : {};
}

function shorthandInsertionElement(
  graph: ProjectGraph,
  target: { previous?: PlanOperation; next?: PlanOperation }
): { element: VmlElement } | undefined {
  const previous = target.previous ? shorthandLocation(graph, target.previous) : undefined;
  if (previous) {
    return { element: previous };
  }
  const next = target.next ? shorthandLocation(graph, target.next) : undefined;
  return next ? { element: next } : undefined;
}

function shorthandSegmentId(operation: PlanOperation, transcriptElement: VmlElement): string | undefined {
  return operation.transcript?.segment !== undefined && sameRange(operation.sourceMap, transcriptElement.range) ? operation.transcript.segment : undefined;
}

function storylineTextInsertionPatch(
  graph: ProjectGraph,
  sequence: CompiledSequence,
  next: PlanOperation | undefined,
  itemSource: string
): SourcePatch {
  const { document, storyline } = requireStorylineElement(graph, sequence.id);
  const storylineIndent = indentFor(document.text, storyline.range.start.offset);
  const childIndent = `${storylineIndent}  `;

  if (!next) {
    const offset = lineStartForBoundary(document.text, closingTagOffset(document.text, storyline, "Storyline"));
    return replaceTextInsertion(document.path, document.text, offset, `${childIndent}${itemSource}\n`);
  }

  const first = sequence.operations
    .filter((candidate) => candidate.track === "storyline")
    .sort((left, right) => cmp(left.start, right.start))[0];
  if (first?.id === next.id) {
    const offset = openingTagEnd(document.text, storyline.range);
    return replaceTextInsertion(document.path, document.text, offset, `\n${childIndent}${itemSource}`);
  }

  const anchor = requireElementByRange(graph, next.sourceMap);
  const offset = lineStartForBoundary(document.text, anchor.range.start.offset);
  return replaceTextInsertion(document.path, document.text, offset, `${childIndent}${itemSource}\n`);
}

function connectedTextInsertionPatch(graph: ProjectGraph, sequence: CompiledSequence, itemSource: string): SourcePatch {
  const { document, sequence: sequenceElement } = requireStorylineElement(graph, sequence.id);
  const sequenceIndent = indentFor(document.text, sequenceElement.range.start.offset);
  const childIndent = `${sequenceIndent}  `;
  const offset = lineStartForBoundary(document.text, closingTagOffset(document.text, sequenceElement, "Sequence"));
  return replaceTextInsertion(document.path, document.text, offset, `${childIndent}${itemSource}\n`);
}

function connectedMarkupForDemotedClip(markup: string, operation: PlanOperation, hook: ReturnType<typeof nearestHook>, time: Rational): string {
  const offset = cmp(time, hook.range.start) < 0 ? rational(0) : sub(time, hook.range.start);
  return setMarkupAttributes(
    markup,
    [
      ["on", hook.id],
      ["offset", renderOffset(offset) ?? "0s"],
      // Materialized shorthand lines carry no class, so no padding survives the demotion.
      ...pinnedSegmentClipRangeAttrs(operation, undefined)
    ],
    operation.transcript?.segment !== undefined ? ["segment"] : []
  );
}

function replaceTextInsertion(file: string, text: string, offset: number, insertion: string): SourcePatch {
  return {
    kind: "replaceText",
    range: {
      file,
      start: positionAt(text, offset),
      end: positionAt(text, offset)
    },
    text: insertion
  };
}

function serializeElementWithoutAttributes(graph: ProjectGraph, element: VmlElement, names: string[], authoredSource?: string): string {
  const document = graph.documents.get(element.range.file);
  if (!document) {
    throw new Error(`source document not loaded: ${element.range.file}`);
  }

  let source = authoredSource ?? document.text.slice(element.range.start.offset, element.range.end.offset);
  const blocked = new Set(names);
  const removals = element.attrs
    .filter((attr) => blocked.has(attr.name))
    .map((attr) => {
      let start = attr.range.start.offset;
      while (start > element.range.start.offset && /\s/.test(document.text[start - 1] ?? "")) {
        start -= 1;
      }
      return {
        start: start - element.range.start.offset,
        end: attr.range.end.offset - element.range.start.offset
      };
    })
    .sort((left, right) => right.start - left.start);

  for (const removal of removals) {
    source = `${source.slice(0, removal.start)}${source.slice(removal.end)}`;
  }
  return source;
}

function elementSource(graph: ProjectGraph, element: VmlElement): string {
  const document = graph.documents.get(element.range.file);
  if (!document) throw new Error(`source document not loaded: ${element.range.file}`);
  return document.text.slice(element.range.start.offset, element.range.end.offset);
}

function serializeElementWithAttributes(graph: ProjectGraph, element: VmlElement, attrs: Array<[string, string]>, stripNames: string[] = [], authoredSource?: string): string {
  const source = serializeElementWithoutAttributes(graph, element, [...attrs.map(([name]) => name), ...stripNames], authoredSource);
  const openEnd = markupOpeningEnd(source);
  if (openEnd < 0) {
    throw new Error("element opening tag is incomplete");
  }

  const renderedAttrs = attrs.map(([name, value]) => `${name}=${renderVmlAttributeValue(stringAttributeValue(value))}`).join(" ");
  const selfClosing = source.slice(0, openEnd).trimEnd().endsWith("/");
  const insertAt = selfClosing ? source.lastIndexOf("/", openEnd) : openEnd;
  if (insertAt < 0) {
    throw new Error("self-closing element is incomplete");
  }

  const before = source.slice(0, insertAt).trimEnd();
  const after = source.slice(insertAt);
  return selfClosing ? `${before} ${renderedAttrs} ${after.trimStart()}` : `${before} ${renderedAttrs}${after}`;
}

function requireStorylineElement(graph: ProjectGraph, sequenceId: string): { document: Extract<VmlDocument, { kind: "source" }>; sequence: VmlElement; storyline: VmlElement } {
  for (const document of graph.documents.values()) {
    if (document.kind !== "source") {
      continue;
    }
    for (const node of document.nodes) {
      const sequence = findElement(node, (element) => element.name === "Sequence" && stringAttribute(element, "id") === sequenceId);
      const storyline = sequence?.children.find((child): child is VmlElement => child.kind === "element" && child.name === "Storyline");
      if (sequence && storyline) {
        return { document, sequence, storyline };
      }
    }
  }
  throw new Error(`storyline for sequence "${sequenceId}" not found`);
}

/**
 * Keyframes on an item's local clock, rebased onto the part of it a trim or split keeps: its own
 * curves, the curves inside its `<Effects>` and those of its `<Mask>`s, which all run on that clock.
 */
function animationSlicePatches(element: VmlElement, operation: PlanOperation, start: Rational, end: Rational, profile: VideoProfile): Extract<SourcePatch, { kind: "replaceText" }>[] {
  const slice = (animations: readonly AnimationIntent[] = []) => sliceAnimations([...animations], start, end, operation.duration, profile);
  const childrenNamed = (parent: VmlElement, named: (name: string) => boolean) => parent.children.flatMap((child) => (child.kind === "element" && named(child.name) ? [child] : []));
  const maskPatches = (parent: VmlElement, masks: readonly MaskIntent[] = []) =>
    childrenNamed(parent, (name) => name === "Mask").flatMap((mask, index) => animateChildPatches(mask, slice(masks[index]?.animations)));
  const effectPatches = (parent: VmlElement, compiled: readonly GradeEffect[]) => {
    const authored = childrenNamed(parent, (name) => EFFECT_TAGS.has(name));
    // The explicit chain ends the compiled one: `lut=` and style filter aliases come before it.
    const aliases = compiled.length - authored.length;
    return authored.flatMap((child, index): Extract<SourcePatch, { kind: "replaceText" }>[] => {
      const effect = compiled[aliases + index];
      const own = animateChildPatches(child, slice(effect?.animations));
      return effect?.kind === "correction" ? [...own, ...effectPatches(child, effect.effects), ...maskPatches(child, effect.masks)] : own;
    });
  };
  return [
    ...animateChildPatches(element, slice(operation.animations)),
    ...childrenNamed(element, (name) => name === "Effects").flatMap((effects) => effectPatches(effects, operation.visualEffects ?? [])),
    ...maskPatches(element, operation.masks)
  ];
}

const EFFECT_TAGS = new Set(["Color", "Wheels", "Levels", "Curves", "HueCurve", "Correction", "Lut", "Blur", "Sharpen"]);

/** Rewrites each local `<Animate>` child of an element with its sliced counterpart. */
function animateChildPatches(element: VmlElement, animations: AnimationIntent[]): Extract<SourcePatch, { kind: "replaceText" }>[] {
  const consumed = new Set<number>();
  return element.children.flatMap((child): Extract<SourcePatch, { kind: "replaceText" }>[] => {
    if (child.kind !== "element" || (child.name !== "Animate" && child.name !== "Animation")) return [];
    const property = stringAttribute(child, "property");
    const domain = stringAttribute(child, "domain") ?? "local";
    const index = animations.findIndex((animation, candidate) => !consumed.has(candidate) && animation.property === property && animation.domain === domain);
    consumed.add(index);
    const animation = animations[index];
    if (!animation) throw new Error("Authored animation was not retained in the compiled operation.");
    if (animation.domain !== "local") return [];
    return [{ kind: "replaceText", range: child.range, text: serializeAnimation(animation) }];
  });
}

function slicedAnimationSource(graph: ProjectGraph, element: VmlElement, operation: PlanOperation, start: Rational, end: Rational, profile: VideoProfile): string {
  const document = graph.documents.get(element.range.file);
  if (!document) throw new Error(`source document not loaded: ${element.range.file}`);
  let source = document.text.slice(element.range.start.offset, element.range.end.offset);
  const patches = animationSlicePatches(element, operation, start, end, profile);
  for (const patch of patches.sort((left, right) => right.range.start.offset - left.range.start.offset)) {
    const from = patch.range.start.offset - element.range.start.offset;
    const to = patch.range.end.offset - element.range.start.offset;
    source = `${source.slice(0, from)}${patch.text}${source.slice(to)}`;
  }
  return source;
}

function sourceRangeForSlice(operation: PlanOperation, start: Rational, end: Rational, action: "split" | "cut"): TimeRange {
  const first = editingSourceAt(operation, start);
  const last = editingSourceAt(operation, end);
  return unpadRangeStrict({ start: min(first, last), end: max(first, last) }, operationPadding(operation), action);
}

function serializeAnimation(animation: AnimationIntent): string {
  const value = (item: AttributeValue) => renderVmlAttributeValue(item);
  const attributes = [
    `property=${value(stringAttributeValue(animation.property))}`,
    `domain=${value(stringAttributeValue(animation.domain))}`,
    ...(animation.interpolation ? [`interpolation=${value(stringAttributeValue(animation.interpolation))}`] : [])
  ].join(" ");
  const keys = animation.keys.map((key) => {
    const at = typeof key.at === "string" ? key.at : seconds(key.at);
    return `<Keyframe at=${value(stringAttributeValue(at))} value=${value({ kind: "literal", value: key.value })}${key.easing ? ` easing=${value(stringAttributeValue(key.easing))}` : ""}${key.controls ? ` controls=${value({ kind: "literal", value: { time: [...key.controls.time], values: [...key.controls.values] } })}` : ""} />`;
  });
  return `<Animate ${attributes}>\n${keys.join("\n")}\n</Animate>`;
}

function splitClipMarkup(graph: ProjectGraph, element: VmlElement, operation: PlanOperation, sequence: CompiledSequence, local: Rational, profile: VideoProfile, facts: HostFacts): string {
  const before = sourceRangeForSlice(operation, rational(0), local, "split");
  const after = sourceRangeForSlice(operation, local, operation.duration, "split");
  const left = serializeElementWithAttributes(graph, element, [["range", renderRange(before)], ...wordingAttributes(graph, sequence, element, operation, before, facts)], ["moment", "words"], slicedAnimationSource(graph, element, operation, rational(0), local, profile));
  const right = serializeElementWithAttributes(graph, element, [
    ["range", renderRange(after)],
    ...wordingAttributes(graph, sequence, element, operation, after, facts),
    ...rightIdentityAttributes(graph, element, sequence, operation),
    ...rightOffsetAttributes(element, operation, local, profile)
  ], ["moment", "words", "uid", "id"], slicedAnimationSource(graph, element, operation, local, operation.duration, profile));
  return `${left}\n${right}`;
}

// `words=` rewords all a range clip plays, so a part of it that plays `range` is written with the words said there.
function wordingOf(graph: ProjectGraph, sequence: CompiledSequence, element: VmlElement, operation: PlanOperation, range: TimeRange, facts: HostFacts): string | undefined {
  const words = stringAttribute(element, "words");
  if (words === undefined) return undefined;
  const speech = speechSourceOperation(sequence, operation);
  const document = speech.transcript && graph.documents.get(speech.transcript.path);
  const played = speech.source?.range;
  if (document?.kind !== "transcript" || !played) return words;
  // A multicam is cut on its own clock, and its words are on the clock of the recording that says them.
  const shift = sub(played.start, clipSourceRange(operation).start);
  const padding = operationPadding(operation) ?? rational(0);
  const plays = { start: add(sub(range.start, padding), shift), end: add(add(range.end, padding), shift) };
  return rangeWording(document, words, played, plays, facts, element.range);
}

function wordingAttributes(graph: ProjectGraph, sequence: CompiledSequence, element: VmlElement, operation: PlanOperation, range: TimeRange, facts: HostFacts): Array<[string, string]> {
  const words = wordingOf(graph, sequence, element, operation, range, facts);
  return words === undefined ? [] : [["words", words]];
}

function rightIdentityAttributes(graph: ProjectGraph, element: VmlElement, sequence: CompiledSequence, operation: PlanOperation): Array<[string, string]> {
  const attributes: Array<[string, string]> = [];
  for (const name of ["uid", "id"]) {
    const value = stringAttribute(element, name) ?? (name === "id" ? hookIdForOperation(sequence, operation) : undefined);
    if (!value) continue;
    const hookId = name === "id" ? rightSplitHookId(graph, sequence, operation) : undefined;
    if (hookId) {
      attributes.push([name, hookId]);
      continue;
    }
    attributes.push([name, nextIdentity(graph, name, value)]);
  }
  return attributes;
}

/**
 * A subcomp placement written again as one window onto its subcomp: `range` the stretch of the
 * subcomp it plays (none for all of it), `local` the stretch of the placement's own clock it keeps,
 * so its keyframes (its own, its effects' and its masks') are sliced the way a split slices them,
 * never restarted. Everything else it is written with (import, speed, effects, mask, transform,
 * opacity, blend) carries over; `identity` replaces its `id` and `uid` for a window that is not the
 * placement itself.
 */
export function placementWindowMarkup(graph: ProjectGraph, element: VmlElement, operation: PlanOperation, profile: VideoProfile, local: TimeRange, range: TimeRange | undefined, identity: Array<[string, string]>): string {
  const whole = cmp(local.start, rational(0)) === 0 && cmp(local.end, operation.duration) === 0;
  const authored = whole ? undefined : slicedAnimationSource(graph, element, operation, local.start, local.end, profile);
  const attributes: Array<[string, string]> = [...(range ? [["range", renderRange(range)] as [string, string]] : []), ...identity];
  return serializeElementWithAttributes(graph, element, attributes, range ? [] : ["range"], authored);
}

/**
 * Hands out free `<value>_N` identities across the whole project: what the project's elements
 * already use is read once, and each identity handed out is taken from then on. `reserved` names
 * the anchors of where the identity is used (`anchorNames`): one of them, or a name under it
 * (`name.part`), is never handed out, so a new id never takes an anchor over.
 */
export function identityMinter(graph: ProjectGraph): (name: "id" | "uid", value: string, reserved: ReadonlySet<string>) => string {
  const used = { id: usedIdentities(graph, "id"), uid: usedIdentities(graph, "uid") };
  return (name, value, reserved) => {
    const taken = used[name];
    let index = 2;
    while (claimedIdentity(`${value}_${index}`, taken, reserved)) index += 1;
    const fresh = `${value}_${index}`;
    taken.add(fresh);
    return fresh;
  };
}

function claimedIdentity(candidate: string, taken: ReadonlySet<string>, reserved: ReadonlySet<string>): boolean {
  return taken.has(candidate) || reserved.has(candidate) || [...reserved].some((anchor) => anchor.startsWith(`${candidate}.`));
}

/**
 * What a connected item dropped over a storyline item hangs on: the item's id, or, for an item
 * with none, the name the returned patch gives it in the same edit (`clip`, then `clip_2`, …).
 * A clip without an id is no anchor until it has one.
 */
export function storylineItemAnchor(graph: ProjectGraph, plan: CompiledPlan, sequenceId: string, operationId: string): { name: string; patches: SourcePatch[] } {
  const sequence = plan.sequences.find((candidate) => candidate.id === sequenceId);
  const operation = sequence?.operations.find((candidate) => candidate.id === operationId && candidate.track === "storyline");
  const project = resolveGraph(graph);
  const definition = project.sequences.get(sequenceId);
  const item = operation && definition?.storyline.find((candidate) => sameRange(candidate.element.range, operation.sourceMap));
  if (!sequence || !operation || !definition || !item) throw new Error("The timeline changed under the drop. Drop it again.");
  switch (item.kind) {
    case "transcript":
    case "gap":
    case "draft":
    case "heading":
    case "transition":
      throw new Error("Nothing can be placed over this part of the timeline.");
  }
  if (item.id) return { name: item.id, patches: [] };
  const base = item.kind;
  const reserved = new Set([...sequence.hooks.map((hook) => hook.id), ...authoredAnchorNames(definition, project)]);
  const name = claimedIdentity(base, usedIdentities(graph, "id"), reserved) ? identityMinter(graph)("id", base, reserved) : base;
  return { name, patches: [{ kind: "setAttribute", target: patchTarget(operation), name: "id", value: stringAttributeValue(name) }] };
}

function usedIdentities(graph: ProjectGraph, name: string): Set<string> {
  const used = new Set<string>();
  const collect = (node: VmlNode): void => {
    if (node.kind !== "element") return;
    const identity = stringAttribute(node, name);
    if (identity) used.add(identity);
    node.children.forEach(collect);
  };
  for (const document of graph.documents.values()) document.nodes.forEach(collect);
  return used;
}

// The right half of a split takes the first free `<value>_N` in the whole project: an
// identity that also named an item in another sequence could not address either.
function nextIdentity(graph: ProjectGraph, name: string, value: string, compiled: readonly (string | undefined)[] = []): string {
  const used = new Set<string | undefined>(compiled);
  for (const document of graph.documents.values()) {
    const collect = (node: VmlNode): void => {
      if (node.kind !== "element") return;
      const identity = stringAttribute(node, name);
      if (identity) used.add(identity);
      node.children.forEach(collect);
    };
    document.nodes.forEach(collect);
  }
  let candidate = `${value}_2`;
  let index = 3;
  while (used.has(candidate)) candidate = `${value}_${index++}`;
  return candidate;
}

function rightOffsetAttributes(element: VmlElement, operation: PlanOperation, local: Rational, profile: VideoProfile): Array<[string, string]> {
  if (operation.track !== "connected") return [];
  const offset = parseDuration(stringAttribute(element, "offset") ?? "0s", profile);
  return [["offset", seconds(add(offset, local))]];
}

interface CutMarkupResult {
  lines: string[];
  rightId?: string;
}

function cutMarkupForElement(graph: ProjectGraph, element: VmlElement, operation: PlanOperation, sequence: CompiledSequence, cutStart: Rational, cutEnd: Rational, profile: VideoProfile, facts: HostFacts): CutMarkupResult {
  return cutMarkup(graph, [], operation, sequence, cutStart, cutEnd, (attrs, strip, start, end) => serializeElementWithAttributes(
    graph, element,
    [...attrs.filter(([name]) => !strip.includes(name)).map(([name, value]): [string, string] => [name, unquoteAttributeValue(value)]), ...wordingAttributes(graph, sequence, element, operation, sourceRangeForSlice(operation, start, end, "cut"), facts), ...(strip.includes("uid") ? [...rightIdentityAttributes(graph, element, sequence, operation), ...rightOffsetAttributes(element, operation, sub(cutStart, operation.start), profile)] : [])],
    ["moment", "words", ...strip], slicedAnimationSource(graph, element, operation, start, end, profile)
  ));
}

// Shorthand lines compile to operations without being elements of their own, so the
// sequence's compiled identities count as taken too.
function shorthandRightUid(graph: ProjectGraph, sequence: CompiledSequence, markup: string): Array<[string, string]> {
  const uid = markup.match(/\suid="([^"]+)"/)?.[1];
  return uid ? [["uid", nextIdentity(graph, "uid", uid, sequence.operations.map((operation) => operation.uid))]] : [];
}

function cutMarkupLines(graph: ProjectGraph, markup: string, operation: PlanOperation, sequence: CompiledSequence, cutStart: Rational, cutEnd: Rational): CutMarkupResult {
  return cutMarkup(graph, [], operation, sequence, cutStart, cutEnd, (attrs, strip) => setMarkupAttributes(markup, [...attrs.map(([name, value]): [string, string] => [name, unquoteAttributeValue(value)]), ...(strip.includes("uid") ? shorthandRightUid(graph, sequence, markup) : [])], strip));
}

function cutMarkup(
  graph: ProjectGraph,
  attrs: Array<[string, string]>,
  operation: PlanOperation,
  sequence: CompiledSequence,
  cutStart: Rational,
  cutEnd: Rational,
  render: (attrs: Array<[string, string]>, strip: string[], start: Rational, end: Rational) => string
): CutMarkupResult {
  if (cmp(cutStart, operation.start) < 0 || cmp(cutEnd, add(operation.start, operation.duration)) > 0 || cmp(cutStart, cutEnd) >= 0) {
    throw new Error("cut range must be inside the operation");
  }

  const localStart = sub(cutStart, operation.start);
  const localEnd = sub(cutEnd, operation.start);
  const hasLeft = cmp(localStart, rational(0)) > 0;
  const hasRight = cmp(localEnd, operation.duration) < 0;
  const rightId = hasLeft && hasRight ? rightSplitHookId(graph, sequence, operation) : undefined;
  const lines: string[] = [];
  const rangeAttributes = (start: Rational, end: Rational): Array<[string, string]> => [["range", JSON.stringify(renderRange(sourceRangeForSlice(operation, start, end, "cut")))]];

  if (hasLeft) {
    lines.push(render([...attrs, ...rangeAttributes(rational(0), localStart)], [], rational(0), localStart));
  }
  if (hasRight) {
    const rightAttrs = hasLeft ? attrs.filter(([name]) => name !== "uid" && name !== "id") : attrs;
    lines.push(
      render(
        [...rightAttrs, ...(rightId ? [["id", JSON.stringify(rightId)] as [string, string]] : []), ...rangeAttributes(localEnd, operation.duration)],
        hasLeft ? ["uid", "id"] : [], localEnd, operation.duration
      )
    );
  }

  return rightId ? { lines, rightId } : { lines };
}

function clipSourceRange(operation: PlanOperation): TimeRange {
  if (operation.editTimeMap) return timeMapBounds(operation.editTimeMap);
  if (operation.kind === "sequence" && operation.timeMap) return timeMapBounds(operation.timeMap);
  return operation.source?.range ?? operation.media?.video ?? { start: rational(0), end: operation.duration };
}

export function setMarkupAttributes(markup: string, attrs: Array<[string, string]>, stripNames: string[] = []): string {
  const blocked = new Set([...stripNames, ...attrs.map(([name]) => name)]);
  let next = markup;
  for (const name of blocked) {
    next = removeMarkupAttribute(next, name);
  }

  if (attrs.length === 0) {
    return next;
  }

  const openEnd = markupOpeningEnd(next);
  if (openEnd < 0) {
    throw new Error("element opening tag is incomplete");
  }
  const selfClosing = next.slice(0, openEnd).trimEnd().endsWith("/");
  const insertAt = selfClosing ? next.lastIndexOf("/", openEnd) : openEnd;
  if (insertAt < 0) {
    throw new Error("self-closing element is incomplete");
  }
  const rendered = attrs.map(([name, value]) => `${name}=${renderVmlAttributeValue(stringAttributeValue(value))}`).join(" ");
  const before = next.slice(0, insertAt).trimEnd();
  const after = next.slice(insertAt);
  return selfClosing ? `${before} ${rendered} ${after.trimStart()}` : `${before} ${rendered}${after}`;
}

function removeMarkupAttribute(markup: string, name: string): string {
  return markup.replace(new RegExp(`\\s+${escapeRegExp(name)}=(?:"[^"]*"|\\{[^\\s>]*\\}|[^\\s>/]+)`, "g"), "");
}

function unquoteAttributeValue(value: string): string {
  return value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasAttribute(element: VmlElement, name: string): boolean {
  return element.attrs.some((attr) => attr.name === name);
}

function splitDurationMarkup(graph: ProjectGraph, element: VmlElement, operation: PlanOperation, sequence: CompiledSequence, local: Rational, profile: VideoProfile): string {
  const words = operation.kind === "title" || operation.kind === "text";
  const [first, second] = [words ? classWithoutMotion(element, "end") : undefined, words ? classWithoutMotion(element, "start") : undefined];
  const left = serializeElementWithAttributes(graph, element, [["duration", seconds(local)], ...classAttribute(first)], first === "" ? ["class"] : [], slicedAnimationSource(graph, element, operation, rational(0), local, profile));
  const right = serializeElementWithAttributes(graph, element, [["duration", seconds(sub(operation.duration, local))], ...classAttribute(second), ...rightIdentityAttributes(graph, element, sequence, operation), ...rightOffsetAttributes(element, operation, local, profile), ...playedAttributes(operation, local)], ["uid", "id", ...(second === "" ? ["class"] : [])], slicedAnimationSource(graph, element, operation, local, operation.duration, profile));
  return `${left}\n${right}`;
}

// A drawing cut in two draws on across the cut: the right half says how much of it the left half already showed.
function playedAttributes({ component }: PlanOperation, local: Rational): Array<[string, string]> {
  if (component?.name !== DRAWING_COMPONENT) return [];
  if (drawingSeconds(component.props) === undefined && !hasPictures(component)) return [];
  return [["from", playedSeconds(drawingFrom(component.props) + toNumber(local))]];
}

// A drawing of several pictures whose start is trimmed by `by` hides the first ones, as footage does: those left keep their
// moments. Pulled back out it can only give back what it hid. One picture that draws itself on starts over at its new start.
function hiddenPicturesPatches(operation: PlanOperation, by: Rational, profile: VideoProfile): SourcePatch[] {
  const { component } = operation;
  if (component?.name !== DRAWING_COMPONENT || !hasPictures(component)) return [];
  const hidden = drawingFrom(component.props) + toNumber(by);
  // A start between two video frames is trimmed from one of them, up to half a frame away.
  if (hidden * toNumber(profile.frameRate) < -0.5 - 1e-6) throw new Error("The drawing starts with its first picture.");
  return [{ kind: "setAttribute", target: patchTarget(operation), name: "from", value: nullableStringAttributeValue(hidden < 1e-6 ? null : playedSeconds(hidden)) }];
}

function hasPictures(component: NonNullable<PlanOperation["component"]>): boolean {
  return (component.drawing?.frames.length ?? 0) > 1;
}

function playedSeconds(value: number): string {
  return String(Number(value.toFixed(12)));
}

// Words cut in two come in once and leave once: the piece that loses its start or its end loses the motion that plays there.
// Undefined when there is none to lose.
function classWithoutMotion(element: VmlElement, window: "start" | "end"): string | undefined {
  const tokens = stringAttribute(element, "class")?.split(/\s+/).filter(Boolean) ?? [];
  const kept = tokens.filter((token) => MOTION_PRESETS.find((preset) => preset.token === token)?.window !== window);
  return kept.length < tokens.length ? kept.join(" ") : undefined;
}

function classAttribute(value: string | undefined): Array<[string, string]> {
  return value ? [["class", value]] : [];
}

function requireElementByRange(graph: ProjectGraph, range: SourceRange): VmlElement {
  const document = graph.documents.get(range.file);
  if (!document) {
    throw new Error(`source document not loaded: ${range.file}`);
  }
  for (const node of document.nodes) {
    const found = findElement(node, (element) => sameRange(element.range, range));
    if (found) return found;
  }
  throw new Error(`source element not found at ${basename(range.file)}:${range.start.line}`);
}

interface ElementLocation {
  document: VmlDocument;
  element: VmlElement;
  ancestors: VmlElement[];
}

function findElement(node: VmlNode, predicate: (element: VmlElement) => boolean): VmlElement | undefined {
  if (node.kind === "text") return undefined;
  if (predicate(node)) return node;
  for (const child of node.children) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return undefined;
}

function findElementLocationByRange(graph: ProjectGraph, range: SourceRange): ElementLocation | undefined {
  const document = graph.documents.get(range.file);
  if (!document) {
    return undefined;
  }
  for (const node of document.nodes) {
    const found = findElementLocation(node, (element) => sameRange(element.range, range));
    if (found) {
      return { document, ...found };
    }
  }
  return undefined;
}

function findElementLocation(
  node: VmlNode,
  predicate: (element: VmlElement) => boolean,
  ancestors: VmlElement[] = []
): { element: VmlElement; ancestors: VmlElement[] } | undefined {
  if (node.kind === "text") return undefined;
  if (predicate(node)) return { element: node, ancestors };
  for (const child of node.children) {
    const found = findElementLocation(child, predicate, [...ancestors, node]);
    if (found) return found;
  }
  return undefined;
}

function sameRange(left: SourceRange, right: SourceRange): boolean {
  return left.file === right.file && left.start.offset === right.start.offset && left.end.offset === right.end.offset;
}

function basename(file: string): string {
  return file.split(/[\\/]/).at(-1) ?? file;
}

function stringAttributeValue(value: string): AttributeValue {
  return { kind: "string", value };
}

function nullableStringAttributeValue(value: string | null): AttributeValue | null {
  return value === null ? null : stringAttributeValue(value);
}

function stringAttribute(element: VmlElement, name: string): string | undefined {
  const value = element.attrs.find((attribute) => attribute.name === name)?.value;
  return value?.kind === "string" ? value.value : undefined;
}

function identifierAttribute(element: VmlElement, name: string): string | undefined {
  const value = element.attrs.find((attribute) => attribute.name === name)?.value;
  return value?.kind === "identifier" ? value.value : undefined;
}

function markupOpeningEnd(source: string, start = 0): number {
  let quote: string | undefined;
  let escaped = false;
  let braces = 0;
  for (let index = start; index < source.length; index++) {
    const character = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === "{") braces++;
    else if (character === "}") braces--;
    else if (character === ">" && braces === 0) return index;
  }
  return -1;
}

function openingTagEnd(text: string, range: SourceRange): number {
  const end = markupOpeningEnd(text, range.start.offset);
  if (end < 0 || end > range.end.offset) {
    throw new Error("element opening tag is incomplete");
  }
  return end + 1;
}

function closingTagOffset(text: string, element: VmlElement, tag: string): number {
  const offset = text.lastIndexOf(`</${tag}>`, element.range.end.offset);
  if (offset < element.range.start.offset) {
    throw new Error(`closing ${tag} tag not found`);
  }
  return offset;
}

function lineStartForBoundary(text: string, offset: number): number {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*$/.test(text.slice(lineStart, offset)) ? lineStart : offset;
}

function indentFor(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  const line = text.slice(lineStart, offset);
  return line.match(/^\s*/)?.[0] ?? "";
}

function positionAt(text: string, offset: number): SourcePosition {
  let line = 1;
  let column = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text[index] === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column, offset };
}
