import { warning } from "./diagnostics.js";
import { recordWrittenOrder, writtenPlace } from "./written-order.js";
import { add, cmp, rational, sub } from "./rational.js";
import { isStoryClipOperation, tellsStory } from "./story-projection.js";
import { composeTimeMaps, instantThrough, nestedOccurrences, operationTimeMap, sliceTimeMap, sourceAt, sourceOccurrences, timeMapBounds } from "./time-map.js";
import type { Caption, CompiledPlan, CompiledSequence, Diagnostic, PlanOperation, Rational, SourceRange, StoryMarker, TimeMap, TimeRange } from "./types.js";

type Instance = PlanOperation & { refSequenceId: string; timeMap: TimeMap };

const ZERO = rational(0);

// A compiled plan is never changed after it is compiled (a new plan is a new object), so each
// sequence's narrative is worked out once per plan.
const narratives = new WeakMap<readonly CompiledSequence[], Map<string, CompiledSequence>>();

type Item = StoryMarker | PlanOperation;

// Where each item a narrative retimes comes from: the child's item it is, the instance that plays
// it, the child narrative it was read from, and how many of its words come before what plays.
type Origin = { instance: Instance; child: CompiledSequence; firstWord: number } & ({ of: "operation"; original: PlanOperation } | { of: "marker"; original: StoryMarker });
const origins = new WeakMap<CompiledSequence, Map<Item, Origin>>();

/** The authored item a narrative item is, and how to reach it: what an edit made on the narrative writes to. */
export interface NarrativeOrigin {
  /** The sequence that says the item, and the item's id there. */
  sequenceId: string;
  operationId: string;
  /** The subcomp placement on the reading sequence that plays the item; none for an item the sequence says itself. */
  placement?: PlanOperation;
  /** How many of the item's words, as authored, come before the first one that plays in the narrative, and how many play. */
  firstWord: number;
  shownWords: number;
  /** A time on the reading sequence's clock, on the owning sequence's clock. */
  ownerTime(at: Rational): Rational;
}

/** Where a narrative item comes from: the item itself for one the sequence says, else the subcomp item behind it. */
export function narrativeOrigin(plan: Pick<CompiledPlan, "sequences">, sequenceId: string, narrativeOperationId: string): NarrativeOrigin | undefined {
  const narrative = narrativeOf(plan, sequenceId);
  const operation = narrative.operations.find((candidate) => candidate.id === narrativeOperationId);
  if (!operation) return undefined;
  const via = origins.get(narrative)?.get(operation);
  return { ...originIn(narrative, operation), ...(via ? { placement: via.instance } : {}), shownWords: operation.captions?.length ?? 0 };
}

function originIn(narrative: CompiledSequence, operation: PlanOperation): Omit<NarrativeOrigin, "placement" | "shownWords"> {
  const via = origins.get(narrative)?.get(operation);
  if (via?.of !== "operation") return { sequenceId: operation.sequenceId, operationId: operation.id, firstWord: 0, ownerTime: (at) => at };
  const inner = originIn(via.child, via.original);
  return {
    sequenceId: inner.sequenceId,
    operationId: inner.operationId,
    firstWord: inner.firstWord + via.firstWord,
    ownerTime: (at) => inner.ownerTime(sourceAt(via.instance.timeMap, sub(at, via.instance.start)))
  };
}

/** The sequences a narrative's item sounds through, from the one that has it out to the one that is read. */
export function heardThrough(narrative: CompiledSequence, operation: PlanOperation): CompiledSequence[] {
  const via = origins.get(narrative)?.get(operation);
  return [...(via?.of === "operation" ? heardThrough(via.child, via.original) : []), narrative];
}

/** The sequence that says an item of a sequence's narrative, and the subcomp placement on the reading sequence that plays it, if any. */
export function narrativeOwner(plan: Pick<CompiledPlan, "sequences">, sequenceId: string, item: Item): { sequenceId: string; placement?: PlanOperation } {
  return ownerIn(narrativeOf(plan, sequenceId), item);
}

/**
 * Every item of a sequence's narrative that tells a paragraph (a story clip, a draft, a heading),
 * in narrative order, with the sequence that says it and the subcomp placement on the reading
 * sequence's storyline that plays it, if any.
 */
export function narrativeParagraphItems(plan: Pick<CompiledPlan, "sequences">, sequenceId: string): Array<{ block: string; sequenceId: string; placement?: PlanOperation }> {
  const told = narrativeOf(plan, sequenceId);
  return [...told.operations.filter(tellsStory), ...told.markers].flatMap((item) => (item.block === undefined ? [] : [{ block: item.block, ...ownerIn(told, item) }]));
}

function ownerIn(narrative: CompiledSequence, item: Item): { sequenceId: string; placement?: PlanOperation } {
  const via = origins.get(narrative)?.get(item);
  if (!via) return { sequenceId: narrative.id };
  return { sequenceId: ownerIn(via.child, via.original).sequenceId, placement: via.instance };
}


/**
 * What a sequence says, on its own clock: its storyline, with every subcomp on it telling its own
 * narrative in place. A subcomp's story clips, drafts and headings are retimed through the
 * instance's clock and cut to the stretch it plays; they keep their ids, their sequence and their
 * source, so a reader still knows which sequence says each part. How a subcomp fulfils its
 * narrative (b-roll, grades, sound) is its own business and stays out, and a subcomp that says
 * nothing stays the one item it is. Readers of the narrative (the story Slate syncs, the page,
 * the words scenes cue on) read this rather than a sequence's own operations. It is for reading
 * what is said, not for playing it: a retimed clip's source range and words are cut to what plays,
 * its media regions are left as authored.
 */
export function narrativeOf(plan: Pick<CompiledPlan, "sequences">, sequenceId: string): CompiledSequence {
  let known = narratives.get(plan.sequences);
  if (!known) narratives.set(plan.sequences, (known = new Map()));
  const cached = known.get(sequenceId);
  if (cached) return cached;
  const sequence = plan.sequences.find((candidate) => candidate.id === sequenceId);
  if (!sequence) throw new Error(`Unknown sequence "${sequenceId}".`);
  const told = sequence.operations.some(isStorylineInstance) ? tellThrough(plan, sequence) : sequence;
  known.set(sequenceId, told);
  return told;
}

function tellThrough(plan: Pick<CompiledPlan, "sequences">, sequence: CompiledSequence): CompiledSequence {
  const operations: PlanOperation[] = [];
  // Every item with where it is written in this sequence's file; a subcomp's items sit where its
  // instance is written, in the order they are written in the subcomp.
  const written: Array<{ item: Item; at: number; inner: number }> = [];
  const traced = new Map<Item, Origin>();
  const markers = sequence.markers.map((marker) => ({ marker, at: marker.sourceMap.start.offset, inner: 0 }));
  let changed = false;
  for (const operation of sequence.operations) {
    const at = operation.sourceMap.start.offset;
    const told = isStorylineInstance(operation) ? toldThrough(narrativeOf(plan, operation.refSequenceId), operation) : undefined;
    if (!told || (told.operations.length === 0 && told.markers.length === 0)) {
      operations.push(operation);
      written.push({ item: operation, at, inner: 0 });
      continue;
    }
    changed = true;
    for (const [item, origin] of told.from) traced.set(item, origin);
    const inner = (item: Item) => {
      const origin = told.from.get(item);
      return origin ? childOrder(origin.child, origin.original) : 0;
    };
    for (const item of told.operations) {
      operations.push(item);
      written.push({ item, at, inner: inner(item) });
    }
    markers.push(...told.markers.map((marker) => ({ marker, at, inner: inner(marker) })));
  }
  if (!changed) return sequence;
  markers.sort((left, right) => cmp(left.marker.at, right.marker.at) || left.at - right.at || left.inner - right.inner);
  const narrative = { ...sequence, operations, markers: markers.map(({ marker }) => marker) };
  const order = [...written, ...markers.map(({ marker, at, inner }) => ({ item: marker, at, inner }))].sort((left, right) => left.at - right.at || left.inner - right.inner);
  recordWrittenOrder(narrative, order.map(({ item }) => item));
  origins.set(narrative, traced);
  return narrative;
}

// Where an item of a subcomp's narrative is written in the subcomp: its place in the subcomp's own
// written order, or its offset in the subcomp's file when that holds no subcomps of its own.
function childOrder(child: CompiledSequence, item: Item): number {
  return writtenPlace(child, item) ?? item.sourceMap.start.offset;
}


/** The sequences whose narrative a sequence's narrative reads: itself and every subcomp on its storyline, all the way down. */
export function narrativeSequences(plan: Pick<CompiledPlan, "sequences">, sequenceId: string): string[] {
  const sequence = plan.sequences.find((candidate) => candidate.id === sequenceId);
  if (!sequence) throw new Error(`Unknown sequence "${sequenceId}".`);
  return [...new Set([sequenceId, ...sequence.operations.filter(isStorylineInstance).flatMap((operation) => narrativeSequences(plan, operation.refSequenceId))])];
}

/**
 * The item of a sequence a narrative item stands in on that sequence's timeline: the item itself
 * when the sequence says it, else the subcomp on its storyline that plays it.
 */
export function narrativeHost(plan: Pick<CompiledPlan, "sequences">, sequenceId: string, narrativeOperationId: string): PlanOperation | undefined {
  const operation = narrativeOf(plan, sequenceId).operations.find((candidate) => candidate.id === narrativeOperationId);
  return operation ? (narrativeOwner(plan, sequenceId, operation).placement ?? operation) : undefined;
}

/** What a subcomp placed on a sequence's storyline says there, on the sequence's clock: its narrative, cut and retimed through the placement. */
export function toldBy(plan: Pick<CompiledPlan, "sequences">, placement: Instance): PlanOperation[] {
  return toldThrough(narrativeOf(plan, placement.refSequenceId), placement).operations;
}

function isStorylineInstance(operation: PlanOperation): operation is Instance {
  return operation.kind === "sequence" && operation.track === "storyline" && operation.enabled !== false && operation.refSequenceId !== undefined && operation.timeMap !== undefined;
}

// A child's narrative as its instance plays it, on the parent's clock.
function toldThrough(child: CompiledSequence, instance: Instance): { operations: PlanOperation[]; markers: StoryMarker[]; from: Map<Item, Origin> } {
  // Each retimed item and where it comes from.
  const from = new Map<Item, Origin>();
  const keepOperation = (made: PlanOperation, original: PlanOperation, firstWord = 0): PlanOperation => (from.set(made, { of: "operation", original, instance, child, firstWord }), made);
  const keepMarker = (made: StoryMarker, original: StoryMarker): StoryMarker => (from.set(made, { of: "marker", original, instance, child, firstWord: 0 }), made);
  // What a subcomp says: its story items, and any storyline item with words (a multicam picture),
  // with the recording a picture's words are linked to, so the words keep their sound.
  const said = child.operations.filter((operation) => tellsStory(operation) || (operation.track === "storyline" && operation.enabled !== false && (operation.captions?.length ?? 0) > 0));
  const links = new Set(said.flatMap((operation) => (operation.kind !== "audio" && operation.linkId !== undefined ? [operation.linkId] : [])));
  const sounds = child.operations.filter((operation) => operation.kind === "audio" && operation.linkId !== undefined && links.has(operation.linkId));
  // An instant of the child (a marker, an item that takes no time), including one at its very end
  // where the instance plays it through.
  const instantAt = (at: Rational): Rational | undefined => {
    const local = instantThrough(instance.timeMap, child.duration, at);
    return local !== undefined ? add(instance.start, local) : undefined;
  };
  const operations = [...said, ...sounds].flatMap((operation): PlanOperation[] => {
    if (cmp(operation.duration, ZERO) === 0) {
      const at = instantAt(operation.start);
      return at !== undefined ? [keepOperation({ ...operation, id: `${instance.id}/${operation.id}`, start: at }, operation)] : [];
    }
    return nestedOccurrences(instance.timeMap, child.duration, { start: operation.start, end: add(operation.start, operation.duration) }).map((occurrence, index) => {
      // The words before the stretch this occurrence plays: where its first played word sits among the authored ones.
      const shown = sourceAt(instance.timeMap, occurrence.start);
      const firstWord = (operation.captions ?? []).filter((word) => cmp(add(word.start, word.duration), shown) <= 0).length;
      return keepOperation(retimed(operation, instance, occurrence, index), operation, firstWord);
    });
  });
  // A paragraph's written text travels with its recording even where its marker sits outside what plays.
  const firstPlayed = new Map<string, Rational>();
  for (const operation of operations) if (operation.block !== undefined && !firstPlayed.has(operation.block)) firstPlayed.set(operation.block, operation.start);
  // A recorded paragraph's written text belongs with its recording: it plays only where that does.
  const recorded = new Set(child.operations.flatMap((operation) => (isStoryClipOperation(operation) && operation.block !== undefined ? [operation.block] : [])));
  const markers = child.markers.flatMap((marker): StoryMarker[] => {
    const played = marker.kind === "draft" && marker.block !== undefined && recorded.has(marker.block) ? firstPlayed.get(marker.block) : undefined;
    if (marker.kind === "draft" && marker.block !== undefined && recorded.has(marker.block) && played === undefined) return [];
    const at = instantAt(marker.at);
    if (at !== undefined) return [keepMarker({ ...marker, at }, marker)];
    return played !== undefined ? [keepMarker({ ...marker, at: played }, marker)] : [];
  });
  return { operations, markers, from };
}

// A retimed item is named by the instance that plays it, so two placements of one clip stay two items;
// its sequence, source and uid still name the item it is.
function retimed(operation: PlanOperation, instance: Instance, occurrence: TimeRange & { clock: TimeMap }, index: number): PlanOperation {
  const start = add(instance.start, occurrence.start);
  const own = operationTimeMap(operation);
  const timeMap = own && operation.source?.range ? composeTimeMaps(occurrence.clock, own) : undefined;
  // The words this occurrence plays, and only those: what it says is what is heard.
  const played = sliceTimeMap(instance.timeMap, occurrence.start, occurrence.end);
  const captions = operation.captions?.flatMap((word) => retimedWord(word, played, start));
  return {
    ...operation,
    id: `${instance.id}/${operation.id}${index > 0 ? `#${index}` : ""}`,
    // A picture and its recording stay linked within the instance that plays them, never across two placements.
    ...(operation.linkId !== undefined ? { linkId: `${instance.id}/${operation.linkId}` } : {}),
    start,
    duration: sub(occurrence.end, occurrence.start),
    ...(timeMap && operation.source ? { timeMap, source: { ...operation.source, range: timeMapBounds(timeMap) } } : {}),
    ...(captions ? { captions, text: captions.map((word) => word.text).join(" ") } : {})
  };
}

// A spoken word where the occurrence plays it; a word the instance cuts into keeps the part that plays.
function retimedWord(word: Caption, played: TimeMap, start: Rational): Caption[] {
  return sourceOccurrences(played, { start: word.start, end: add(word.start, word.duration) }).map((occurrence) => ({
    ...word,
    start: add(start, occurrence.start),
    duration: sub(occurrence.end, occurrence.start)
  }));
}

/**
 * Why the root's story cannot sync with Slate's script: a paragraph it would tell twice
 * (`repeatedParagraphs`). Such a project still plays and exports as written; only the story waits.
 */
export function storyConflict(plan: Pick<CompiledPlan, "diagnostics">, known?: Pick<CompiledPlan, "diagnostics">): Diagnostic | undefined {
  // With `known`, only a conflict that plan does not have already: the one an edit brings in.
  const conflicts = (of: Pick<CompiledPlan, "diagnostics">) => (of.diagnostics ?? []).filter((diagnostic) => diagnostic.code === "VML_PARAGRAPH_REPEATED" || diagnostic.code === "VML_PARAGRAPH_ID");
  const had = new Set(known ? conflicts(known).map((diagnostic) => `${diagnostic.code}:${diagnostic.message}`) : []);
  return conflicts(plan).find((diagnostic) => !had.has(`${diagnostic.code}:${diagnostic.message}`));
}

/**
 * Where the root's narrative would tell a paragraph twice. A warning, not an error: projects
 * written before subcomps told their story place a sequence twice freely, and keep playing. Slate's script knows a paragraph by
 * its id, so a subcomp placed again where its paragraphs already play, or one id written in two
 * files, would merge two paragraphs into one.
 */
export function repeatedParagraphs(plan: Pick<CompiledPlan, "sequences">, rootId: string): Diagnostic[] {
  const told = narrativeOf(plan, rootId);
  const items = told.operations.filter((operation) => operation.block !== undefined && tellsStory(operation));
  const recorded = new Set(items.map((operation) => operation.block));
  // A draft no recording plays is its paragraph's only item: placed twice, it is said twice.
  const standalone = told.markers.filter((marker) => marker.kind === "draft" && marker.block !== undefined && !recorded.has(marker.block));
  const writtenElsewhere = writtenTwice([...told.markers, ...items]);
  return [
    ...placedTwice([...items.map((operation) => ({ block: operation.block, source: operation.sourceMap, played: operation.source?.range })), ...standalone.map((marker) => ({ block: marker.block, source: marker.sourceMap, played: undefined }))]),
    ...writtenElsewhere,
    ...(writtenElsewhere.length === 0 ? playedApart(plan, told, rootId) : [])
  ];
}

// A paragraph plays in one place: where a subcomp brings it back after another paragraph, the
// story would hold it twice. Runs the root writes itself are its own to renumber.
function playedApart(plan: Pick<CompiledPlan, "sequences">, told: CompiledSequence, rootId: string): Diagnostic[] {
  const own = new Set(plan.sequences.find((sequence) => sequence.id === rootId)?.markers);
  // A recorded paragraph's draft marker is its written text, not a placement: its recordings place it.
  const recorded = new Set(told.operations.flatMap((operation) => (isStoryClipOperation(operation) && operation.block !== undefined ? [operation.block] : [])));
  const placed = [
    ...told.markers.flatMap((marker) => (marker.block !== undefined && !(marker.kind === "draft" && recorded.has(marker.block)) ? [{ block: marker.block, heading: marker.kind === "heading", at: marker.at, source: marker.sourceMap, nested: !own.has(marker) }] : [])),
    ...told.operations.flatMap((operation) => (operation.block !== undefined && tellsStory(operation) ? [{ block: operation.block, heading: false, at: operation.start, source: operation.sourceMap, nested: operation.sequenceId !== rootId }] : []))
  ].sort((left, right) => cmp(left.at, right.at) || (left.source.file === right.source.file ? left.source.start.offset - right.source.start.offset : 0));
  // A paragraph's items next to each other are one run of it; a heading is one block wherever it sits.
  const runs: Array<{ block: string; nested: boolean; source: SourceRange }> = [];
  for (const item of placed) {
    const last = runs.at(-1);
    if (!item.heading && last?.block === item.block) last.nested ||= item.nested;
    else runs.push({ block: item.block, nested: item.nested, source: item.source });
  }
  const reported = new Set<string>();
  return runs.flatMap((run, index): Diagnostic[] => {
    const earlier = runs.slice(0, index).find((candidate) => candidate.block === run.block);
    if (!earlier || !(earlier.nested || run.nested) || reported.has(run.block)) return [];
    reported.add(run.block);
    return [warning("VML_PARAGRAPH_REPEATED", `Paragraph "${run.block}" plays twice: a subcomp brings it back after another paragraph.`, run.source)];
  });
}

// The same stretch of a subcomp's paragraph played by two instances: its words would be said twice.
// Two trims that only meet play each stretch once.
function placedTwice(items: Array<{ block: string | undefined; source: SourceRange; played: TimeRange | undefined }>): Diagnostic[] {
  const seen = new Map<string, Array<TimeRange | undefined>>();
  const reported = new Set<string>();
  return items.flatMap(({ block, source, played }): Diagnostic[] => {
    // The item as written: the same element, however many instances play it.
    const key = `${source.file}:${source.start.offset}`;
    const earlier = seen.get(key) ?? [];
    seen.set(key, [...earlier, played]);
    const repeat = earlier.some((other) => !played || !other || (cmp(played.start, other.end) < 0 && cmp(other.start, played.end) < 0));
    if (!repeat || block === undefined || reported.has(block)) return [];
    reported.add(block);
    return [warning("VML_PARAGRAPH_REPEATED", `Paragraph "${block}" plays twice: the subcomp that says it is placed again where it already plays.`, source)];
  });
}

function writtenTwice(items: Array<Pick<StoryMarker, "block" | "sourceMap">>): Diagnostic[] {
  const files = new Map<string, string>();
  const reported = new Set<string>();
  return items.flatMap(({ block, sourceMap }): Diagnostic[] => {
    if (block === undefined) return [];
    const file = files.get(block);
    if (file === undefined) files.set(block, sourceMap.file);
    if (file === undefined || file === sourceMap.file || reported.has(block)) return [];
    reported.add(block);
    return [warning("VML_PARAGRAPH_ID", `Paragraph "${block}" is written in both ${file} and ${sourceMap.file}; give one of them a new id.`, sourceMap)];
  });
}
