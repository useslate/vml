import { hookNamed, lentHooks, ownHookNames, placementLent } from "./anchors.js";
import { compileSubtree, VmlCompileError } from "./compiler.js";
import { resolveGraph, type SequenceDefinition, type TimelineItem } from "./model.js";
import { saidWords } from "./recorded-words.js";
import { findPhrase } from "./speech.js";
import { narrativeOf, narrativeParagraphItems } from "./narrative.js";
import { anchorNames } from "./nest.js";
import { add, cmp, max, min, mul, parseDuration, rangesIntersect, rational, seconds, sub } from "./rational.js";
import { applySourcePatches, patchedGraph, sameRange } from "./source-patch.js";
import { hookReferences, keptTransitions, placeInParagraph, storyChunks, storylinePatches, type StoryChunk, type StorylineLine, type StoryPlace } from "./story.js";
import { projectStory } from "./story-projection.js";
import { constantTimeMap, holdsInstant, timeMapBounds, timeMapRate } from "./time-map.js";
import { identityMinter, placementWindowMarkup } from "./timeline-patch.js";
import type { Caption, CompiledPlan, CompiledSequence, HostFacts, PlanOperation, ProjectGraph, Rational, SourcePatch, SourceRange, TimeMap, TimelineHook, TimeRange, VmlElement } from "./types.js";

/** An order the story cannot be given, said in the words of the person giving it. */
export class StoryOrderRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoryOrderRefusal";
  }
}

type Plan = Pick<CompiledPlan, "sequences" | "profile">;
type Placement = Extract<TimelineItem, { kind: "sequence" }>;
type Instance = PlanOperation & { refSequenceId: string; timeMap: TimeMap };

const ZERO = rational(0);

// A stretch of a comp's clock that moves as one when the comp is put in its new order: the paragraph
// it belongs to, where it sat on the old clock, and where it starts on the new one. An instant is a
// heading or a written draft, which takes no time.
interface Atom {
  block: string | undefined;
  old: TimeRange;
  at: Rational;
  instant: boolean;
  // Where on the old clock the paragraph itself plays inside the stretch (its story item, not what
  // travels with it); none for a stretch that holds no story of its paragraph.
  story: TimeRange | undefined;
}

// A comp in its new order: where every stretch of its old clock went, the transitions it keeps on
// its new clock, and the patches that write it.
interface Layout {
  duration: Rational;
  atoms: Atom[];
  transitions: Array<{ at: Rational; half: Rational }>;
  // For a comp of the story ordered: its storyline as it will be written again (lines a move elsewhere
  // can still change before it is written once), and the windows it writes.
  written?: { compiled: CompiledSequence; sequence: SequenceDefinition; lines: StorylineLine[]; windows: Window[] };
}

interface Attached {
  lines: TimelineItem[];
  length: Rational;
  atom: Atom | undefined;
}

// A subcomp placement on a comp's storyline, and the stretches of its subcomp it showed.
interface Placed {
  item: Placement;
  operation: Instance;
  child: Layout;
  window: TimeRange;
  // Parent time per subcomp time: the inverse of the placement's speed.
  scale: Rational;
  pieces: Piece[];
}

// One paragraph's part of what a placement shows: where it plays on the subcomp's new clock, where
// it played on the parent's old clock (its atom), where it falls on the placement's own clock once
// the subcomp is in its new order, and the window it ends up in.
interface Piece {
  kind: "piece";
  placed: Placed;
  block: string | undefined;
  now: TimeRange;
  length: Rational;
  atom: Atom;
  local: Rational;
  window: Window | undefined;
  lead?: Attached;
  trail?: Attached;
}

interface Own {
  kind: "own";
  chunk: Extract<StoryChunk, { kind: "item" }>;
  block: string | undefined;
  length: Rational;
  atom: Atom;
}

type Unit = Own | Piece;

// A placement written again as one window onto its subcomp: the pieces it plays in order, whether it
// holds the placement's in point (and so is the placement), the identity it is written with, and
// where it starts on the parent's new clock.
interface Window {
  kind: "window";
  placed: Placed;
  pieces: Piece[];
  range: TimeRange;
  primary: boolean;
  identity: Array<[string, string]>;
  id: string | undefined;
  start: Rational;
  // Where the window starts on the placement's own clock: its first piece's.
  local: Rational;
}

/**
 * The order a sequence's narrative is given, where some of it is told by subcomps. Every comp that
 * says part of it is put in the order its own paragraphs are asked for, all the way down: what a
 * placement's trim hides keeps its place among what is around it. Then each placement is written as
 * windows onto its subcomp: one per run of the order it tells without a break, so a subcomp whose
 * paragraphs are interleaved with others shows in several places, never copied. A window keeps the
 * placement's look, its keyframes sliced, never restarted; the one holding the placement's in point
 * keeps its identity. Every other placement of a reordered comp (one outside the story ordered, or
 * one placed as b-roll) is moved to what it showed, which must still be one stretch.
 */
export function windowedOrderPatches(graph: ProjectGraph, plan: Plan, rootId: string, order: StoryPlace[], facts: HostFacts): SourcePatch[] {
  const told = new Set(projectStory(narrativeOf(plan, rootId), []).blocks.map((block) => block.id));
  const ranks = new Map<string, number>();
  for (const [index, place] of order.entries()) {
    if (ranks.has(place.block)) throw new StoryOrderRefusal("This order plays a paragraph twice.");
    if (!told.has(place.block)) throw new Error(`no paragraph "${place.block}" in sequence "${rootId}"`);
    ranks.set(place.block, index);
  }
  if ([...told].some((block) => !ranks.has(block))) throw new Error(`the order given for sequence "${rootId}" leaves paragraphs out`);
  const places = new Map(order.map((place) => [place.block, place]));
  const project = resolveGraph(graph);
  const layouts = new Map<string, Layout>();
  // Sequences outside the story ordered, as their placements of reordered comps change them (`layoutOf`).
  const outside = new Map<string, Layout | undefined>();
  // The placements a comp's new storyline writes itself, by where they are written.
  const written = new Set<string>();
  const mint = identityMinter(graph);

  const layout = (id: string, root: boolean): Layout => {
    const known = layouts.get(id);
    if (known) return known;
    const compiled = plan.sequences.find((sequence) => sequence.id === id);
    const sequence = project.sequences.get(id);
    if (!compiled || !sequence) throw new Error(`unknown sequence "${id}"`);
    const profile = compiled.profile ?? plan.profile;
    const telling = tellingPlacements(plan, id);
    const placementOf = (item: Placement): Instance | undefined => telling.find((operation) => sameRange(operation.sourceMap, item.element.range));
    const chunks = storyChunks(project, sequence, (item) => placementOf(item) !== undefined);
    const timing = lineTiming(compiled);

    // Each chunk's stretch of the old clock: from its first line to the next chunk's, what leads the
    // first chunk included.
    const starts = chunks.map((chunk, index) => (index === 0 ? ZERO : firstTime(chunk.lines, timing)));
    const units: Unit[] = [];
    const atoms: Atom[] = [];
    for (const [index, chunk] of chunks.entries()) {
      const start = starts[index] ?? ZERO;
      const end = starts[index + 1] ?? compiled.duration;
      if (chunk.kind === "item") {
        const said = chunk.lines.find((line) => line.element === chunk.item.element);
        const from = said ? timing.start(said) : undefined;
        const story = said && from !== undefined ? { start: from, end: add(from, timing.length(said)) } : undefined;
        const atom: Atom = { block: chunk.item.block, old: { start, end }, at: start, instant: cmp(start, end) === 0, story };
        atoms.push(atom);
        units.push({ kind: "own", chunk, block: chunk.item.block, length: sub(end, start), atom });
        continue;
      }
      const operation = placementOf(chunk.placement);
      if (!operation) throw new Error("a placement that tells paragraphs was not compiled");
      written.add(rangeKey(operation.sourceMap));
      const child = layout(operation.refSequenceId, false);
      const window = timeMapBounds(operation.timeMap);
      // A placement of a subcomp that takes no time (a heading, an empty draft) plays its instants alone.
      const scale = cmp(window.end, window.start) > 0 ? ratio(operation.duration, sub(window.end, window.start)) : ZERO;
      const placed: Placed = { item: chunk.placement, operation, child, window, scale, pieces: [] };
      placed.pieces = piecesOf(placed);
      const [first] = placed.pieces;
      const last = placed.pieces.at(-1);
      if (!first || !last) throw new Error("a placement that tells paragraphs shows none of them");
      const at = chunk.lines.indexOf(chunk.placement);
      const out = add(operation.start, operation.duration);
      first.lead = attached(chunk.lines.slice(0, at), { start, end: operation.start }, first.block);
      last.trail = attached(chunk.lines.slice(at + 1), { start: out, end }, last.block);
      atoms.push(...[first.lead.atom, ...placed.pieces.map((piece) => piece.atom), last.trail.atom].flatMap((atom) => (atom ? [atom] : [])));
      units.push(...placed.pieces);
    }

    // The order asks for some of what the comp says: those paragraphs take the places of the ones
    // asked for, in the order asked; the rest stay where they are.
    type Group = { block: string | undefined; asked: boolean; units: Unit[] };
    const groups: Group[] = [];
    for (const unit of units) {
      const asked = unit.block !== undefined && ranks.has(unit.block);
      const previous = groups.at(-1);
      if (asked && previous?.asked && previous.block === unit.block) previous.units.push(unit);
      else groups.push({ block: unit.block, asked, units: [unit] });
    }
    if (root && groups.some((group) => !group.asked)) throw new Error(`the order given for sequence "${id}" leaves paragraphs out`);
    const rank = (group: Group) => (group.block !== undefined ? (ranks.get(group.block) ?? 0) : 0);
    const asked = groups.filter((group) => group.asked).sort((left, right) => rank(left) - rank(right));
    let next = 0;
    const ordered = groups.flatMap((group) => {
      if (!group.asked) return group.units;
      const taken = asked[next++] ?? group;
      return withinParagraph(taken.units, taken.block !== undefined ? places.get(taken.block) : undefined, root);
    });

    // Runs of one placement's pieces that follow on in its subcomp are one window.
    const emitted: Array<Own | Window> = [];
    for (const unit of ordered) {
      const open = emitted.at(-1);
      if (unit.kind === "own") emitted.push(unit);
      else if (open?.kind === "window" && open.placed === unit.placed && cmp(open.range.end, unit.now.start) === 0) {
        open.pieces.push(unit);
        open.range = { start: open.range.start, end: unit.now.end };
        unit.window = open;
      } else {
        const window: Window = { kind: "window", placed: unit.placed, pieces: [unit], range: unit.now, primary: false, identity: [], id: unit.placed.item.id, start: ZERO, local: unit.local };
        unit.window = window;
        emitted.push(window);
      }
    }
    const windows = emitted.flatMap((emit) => (emit.kind === "window" ? [emit] : []));
    // The window holding the placement's in point is the placement, identity and all; the others get
    // new ones that no anchor of the comp already goes by.
    const reserved = anchorNames(sequence, project, compiled);
    for (const window of windows) {
      window.primary = window.placed.pieces[0]?.window === window;
      if (window.primary) continue;
      const { item } = window.placed;
      for (const [name, value] of [["id", item.id], ["uid", item.uid]] as const) if (value !== undefined) window.identity.push([name, mint(name, value, reserved)]);
      window.id = window.identity.find(([name]) => name === "id")?.[1];
    }
    // What a window may hold matters only where a placement is split: one that moves whole moves as it is.
    for (const window of windows) if (window.pieces.length < window.placed.pieces.length) checkWindow(window);

    // The new storyline, and where everything lands on the comp's new clock.
    const lines: StorylineLine[] = [];
    const lengths = new Map<StorylineLine, Rational>();
    const write = (line: StorylineLine, length: Rational) => {
      lines.push(line);
      lengths.set(line, length);
    };
    let cursor = ZERO;
    const carry = (lead: Attached | undefined, block: string | undefined) => {
      if (!lead) return;
      if (lead.atom) {
        lead.atom.block = block;
        lead.atom.at = cursor;
      }
      for (const item of lead.lines) write({ item }, timing.length(item));
      cursor = add(cursor, lead.length);
    };
    for (const emit of emitted) {
      if (emit.kind === "own") {
        emit.atom.at = cursor;
        for (const item of emit.chunk.lines) write({ item }, timing.length(item));
        cursor = add(cursor, emit.length);
        continue;
      }
      const { placed, pieces, range } = emit;
      for (const piece of pieces) carry(piece.lead, pieces[0]?.block);
      emit.start = cursor;
      const length = mul(sub(range.end, range.start), placed.scale);
      const text = windowText(graph, emit, profile);
      write({ item: placed.item, ...(text !== undefined ? { text } : {}), note: emit.primary }, length);
      for (const piece of pieces) piece.atom.at = add(cursor, mul(sub(piece.now.start, range.start), placed.scale));
      cursor = add(cursor, length);
      for (const piece of pieces) carry(piece.trail, pieces.at(-1)?.block);
    }
    if (cmp(cursor, compiled.duration) !== 0) throw new Error(`sequence "${id}" would not keep its length in the new order`);

    // The transitions the comp keeps, where they now sit.
    const kept = keptTransitions(sequence, lines);
    const transitions: Layout["transitions"] = [];
    let at = ZERO;
    for (const line of kept) {
      if (line.item.kind === "transition") transitions.push({ at, half: mul(parseDuration(line.item.duration), rational(1, 2)) });
      at = add(at, lengths.get(line) ?? ZERO);
    }

    const result: Layout = { duration: compiled.duration, atoms, transitions, written: { compiled, sequence, lines: kept, windows } };
    layouts.set(id, result);
    return result;
  };

  // 1. Every comp of the story put in its new order, its placements cut into windows.
  layout(rootId, true);

  // 2. Every other placement of a comp whose clock changed settled on its new stretch. One whose line
  // is in a storyline being written again is written with it, so each storyline is written once.
  const changed = new Map<TimelineItem, string>();
  const loose: SourcePatch[] = [];
  for (const { operation, range } of elsewhere()) {
    const line = [...layouts.values()].flatMap((done) => done.written?.lines ?? []).find(({ item }) => sameRange(item.element.range, operation.sourceMap));
    if (line && line.text === undefined) changed.set(line.item, placementWindowMarkup(graph, line.item.element, operation, plan.profile, { start: ZERO, end: operation.duration }, range, []));
    else loose.push({ kind: "setAttribute", target: { sourceRange: operation.sourceMap }, name: "range", value: range ? { kind: "string", value: `${seconds(range.start)}..${seconds(range.end)}` } : null });
  }
  const settled = [
    ...[...layouts.values()].flatMap((done) => {
      if (!done.written) return [];
      const lines = done.written.lines.map((line): StorylineLine => {
        const text = changed.get(line.item);
        return text !== undefined ? { ...line, text } : line;
      });
      return storylinePatches(graph, done.written.sequence, lines);
    }),
    ...loose
  ];

  // 3 and 4. With every range settled, the project as it will read is built in memory; what hangs on a
  // split placement is given the window that lends it there, and checked to land where it did. Comps
  // are taken deepest first, so a comp is read with what hangs inside it already written.
  const references: SourcePatch[] = [];
  const withPatches = (patches: readonly SourcePatch[]) => patchedGraph(graph, applySourcePatches(graph, [...patches], { injectUids: false }).files);
  for (const [id, done] of layouts) {
    if (!done.written) continue;
    const { compiled, sequence, windows } = done.written;
    let current: ProjectGraph | undefined;
    const subtrees = new Map<string, CompiledSequence>();
    const compiledAfter = (child: string): CompiledSequence => {
      const known = subtrees.get(child);
      if (known) return known;
      current ??= withPatches([...settled, ...references]);
      const read = compileSubtree(current, facts, plan.profile, child);
      subtrees.set(child, read);
      return read;
    };
    let said: Caption[] | undefined;
    const words = () => (said ??= saidWords(narrativeOf(plan, id), project.assets, facts).map((word) => word.caption));
    const found = referencePatches({ plan, compiled, sequence, words, references: hookReferences(sequence, project), compiledAfter }, windows);
    if (found.touched.size > 0) landWhereTheyDid(id, compiled, sequence, done.atoms, found.touched, withPatches([...settled, ...references, ...found.patches]));
    references.push(...found.patches);
  }

  // 5. The patches: each storyline written once, the placements moved where they stand, and what hangs on windows.
  return [...settled, ...references];

  // Every reference the order touched (whatever form it was written in, rewritten or not) lands, in the
  // project as it will read (`next`), exactly where it landed before, carried through the move: the comp
  // is compiled alone, and each reference is found again by its place among the comp's references (an
  // order never adds, drops or reorders them).
  function landWhereTheyDid(id: string, compiled: CompiledSequence, sequence: SequenceDefinition, atoms: readonly Atom[], touched: ReadonlyMap<number, Anchor>, next: ProjectGraph): void {
    const moved = new StoryOrderRefusal("Something placed on the subcomp would no longer land where it did in this order; move it first.");
    let after: CompiledSequence;
    try {
      after = compileSubtree(next, facts, plan.profile, id);
    } catch (error) {
      if (error instanceof VmlCompileError) throw moved;
      throw error;
    }
    const nextProject = resolveGraph(next);
    const nextSequence = nextProject.sequences.get(id);
    const was = hookReferences(sequence, project);
    const is = hookReferences(nextSequence, nextProject);
    for (const [index, anchor] of touched) {
      const before = landing(compiled, sequence, was[index]?.element);
      const now = landing(after, nextSequence, is[index]?.element);
      if (!before) continue;
      if (!now || !(anchor.kind === "placement" ? carriedTo(atoms, before, now) : keptFrom(anchor, before, now))) throw moved;
    }
  }

  // The paragraphs a placement shows, cut from its subcomp's stretches in the order it showed them,
  // each where it falls on the placement's own clock once the subcomp is in its new order: back to
  // back in the order the subcomp now plays them.
  function piecesOf(placed: Placed): Piece[] {
    const { child, window, scale, operation } = placed;
    const pieces = through(child, window).map(({ atom, span }): Piece => {
      const start = add(operation.start, mul(sub(span.start, window.start), scale));
      const length = mul(sub(span.end, span.start), scale);
      const now = { start: add(atom.at, sub(span.start, atom.old.start)), end: add(atom.at, sub(span.end, atom.old.start)) };
      const said = atom.instant ? atom.story : atom.story && overlap(atom.story, span);
      const story = said ? { start: add(operation.start, mul(sub(said.start, window.start), scale)), end: add(operation.start, mul(sub(said.end, window.start), scale)) } : undefined;
      return { kind: "piece", placed, block: atom.block, now, length, atom: { block: atom.block, old: { start, end: add(start, length) }, at: start, instant: atom.instant, story }, local: ZERO, window: undefined };
    });
    // A stretch at the placement's edge that holds none of its paragraph's story (the gap after a
    // paragraph the trim hides) travels with the paragraph beside it that the placement shows.
    const telling = pieces.filter(({ atom }) => atom.story !== undefined);
    const carried = (piece: Piece, by: Piece | undefined) => {
      if (!by || piece.atom.story !== undefined || (piece.block !== undefined && ranks.has(piece.block))) return;
      piece.block = by.block;
      piece.atom.block = by.block;
    };
    const firstTold = telling[0];
    const lastTold = telling.at(-1);
    for (const piece of pieces) {
      if (piece === firstTold) break;
      carried(piece, firstTold);
    }
    for (const piece of [...pieces].reverse()) {
      if (piece === lastTold) break;
      carried(piece, lastTold);
    }
    let local = ZERO;
    for (const piece of [...pieces].sort(byNewClock)) {
      piece.local = local;
      local = add(local, piece.length);
    }
    return pieces;
  }

  // A sequence outside the story ordered that places a comp put in a new order changes with it: its
  // clock maps through each such placement (the comp's map, cut to the placement's stretch and
  // scaled by its speed) and stays as it was everywhere else. Undefined for a sequence nothing
  // below it changes.
  function layoutOf(id: string): Layout | undefined {
    const known = layouts.get(id) ?? outside.get(id);
    if (known || outside.has(id)) return known;
    const compiled = plan.sequences.find((sequence) => sequence.id === id);
    const placements = (compiled?.operations ?? [])
      .flatMap((operation) => {
        const child = operation.kind === "sequence" && operation.track === "storyline" && operation.enabled !== false && operation.refSequenceId !== undefined && operation.timeMap !== undefined ? layoutOf(operation.refSequenceId) : undefined;
        return child && operation.timeMap ? [{ operation, child, window: timeMapBounds(operation.timeMap) }] : [];
      })
      .sort((left, right) => cmp(left.operation.start, right.operation.start));
    if (!compiled || placements.length === 0) {
      outside.set(id, undefined);
      return undefined;
    }
    const atoms: Atom[] = compiled.markers.map((marker) => ({ block: marker.block, old: { start: marker.at, end: marker.at }, at: marker.at, instant: true, story: { start: marker.at, end: marker.at } }));
    const still = (start: Rational, end: Rational): Atom[] => (cmp(start, end) < 0 ? [{ block: undefined, old: { start, end }, at: start, instant: false, story: undefined }] : []);
    let cursor = ZERO;
    for (const { operation, child, window } of placements) {
      atoms.push(...still(cursor, operation.start));
      const moved = remapped(child, window);
      if (!moved) throw new StoryOrderRefusal(`This order would take apart what the placement of "${operation.refSequenceId}" in "${id}" shows; reorder it from there.`);
      const scale = cmp(window.end, window.start) > 0 ? ratio(operation.duration, sub(window.end, window.start)) : ZERO;
      for (const { atom, span } of through(child, window)) {
        const start = add(operation.start, mul(sub(span.start, window.start), scale));
        atoms.push({ block: atom.block, old: { start, end: add(start, mul(sub(span.end, span.start), scale)) }, at: add(operation.start, mul(sub(add(atom.at, sub(span.start, atom.old.start)), moved.range.start), scale)), instant: atom.instant, story: undefined });
      }
      cursor = add(operation.start, operation.duration);
    }
    atoms.push(...still(cursor, compiled.duration));
    const layout: Layout = { duration: compiled.duration, atoms, transitions: [] };
    outside.set(id, layout);
    return layout;
  }

  // Every other placement of a comp whose clock changed (in a sequence outside the story ordered,
  // all the way up to every root, or as b-roll) moves to what it showed, which must still be one
  // stretch of it.
  function elsewhere(): Array<{ operation: PlanOperation; range: TimeRange | undefined }> {
    return plan.sequences.flatMap((parent) =>
      parent.operations.flatMap((operation): Array<{ operation: PlanOperation; range: TimeRange | undefined }> => {
        if (operation.kind !== "sequence" || operation.refSequenceId === undefined || operation.timeMap === undefined || written.has(rangeKey(operation.sourceMap))) return [];
        const child = layoutOf(operation.refSequenceId);
        if (!child) return [];
        const window = timeMapBounds(operation.timeMap);
        const moved = remapped(child, window);
        if (!moved) throw new StoryOrderRefusal(`This order would take apart what the placement of "${operation.refSequenceId}" in "${parent.id}" shows; reorder it from there.`);
        if (cmp(moved.range.start, window.start) === 0 && cmp(moved.range.end, window.end) === 0) return [];
        const whole = cmp(moved.range.start, ZERO) === 0 && cmp(moved.range.end, child.duration) === 0;
        return [{ operation, range: whole ? undefined : moved.range }];
      })
    );
  }
}

// The stretches of a comp's old clock a placement's stretch of it shows: each atom cut to the
// stretch, an instant where the stretch holds it.
function through(child: Layout, window: TimeRange): Array<{ atom: Atom; span: TimeRange }> {
  return child.atoms.flatMap((atom) => {
    const span = atom.instant ? (holdsInstant(window, atom.old.start, child.duration) ? atom.old : undefined) : overlap(atom.old, window);
    return span ? [{ atom, span }] : [];
  });
}

// Where a stretch of a comp's old clock is on its new one: one stretch when what it showed still
// plays back to back, with exactly the headings it held.
function remapped(child: Layout, window: TimeRange): { range: TimeRange } | undefined {
  // A placement of a subcomp that takes no time shows all of it, whatever its order.
  if (cmp(window.start, window.end) === 0) return cmp(child.duration, ZERO) === 0 ? { range: window } : undefined;
  const shown = through(child, window).map(({ atom, span }) => ({ atom, start: add(atom.at, sub(span.start, atom.old.start)), end: add(atom.at, sub(span.end, atom.old.start)) }));
  const stretches = shown.filter(({ atom }) => !atom.instant).sort((left, right) => cmp(left.start, right.start));
  const [first] = stretches;
  if (!first) return undefined;
  let reach = first.start;
  for (const stretch of stretches) {
    if (cmp(stretch.start, reach) !== 0) return undefined;
    reach = stretch.end;
  }
  const range = { start: first.start, end: reach };
  const held = new Set(shown.filter(({ atom }) => atom.instant).map(({ atom }) => atom));
  if (child.atoms.some((atom) => atom.instant && held.has(atom) !== holdsInstant(range, atom.at, child.duration))) return undefined;
  return { range };
}

// Where something that hangs on a hook lands in its sequence: a beat's span, an item's.
function landing(compiled: CompiledSequence, sequence: SequenceDefinition | undefined, element: VmlElement | undefined): TimeRange | undefined {
  if (!element) return undefined;
  const beat = sequence?.beats.find((candidate) => sameRange(candidate.element.range, element.range));
  if (beat) return hookNamed(compiled.hooks, beat.id)?.range;
  const operation = compiled.operations.find((candidate) => candidate.track !== "storyline" && sameRange(candidate.sourceMap, element.range));
  return operation ? { start: operation.start, end: add(operation.start, operation.duration) } : undefined;
}

// Whether something hung on a name the subcomp lends lands as far from the name as it did.
function keptFrom(anchor: Extract<Anchor, { kind: "lent" }>, before: TimeRange, now: TimeRange): boolean {
  const from = (range: TimeRange) => (anchor.end ? range.end : range.start);
  const distance = sub(before.start, from(anchor.before));
  return cmp(now.start, add(from(anchor.after), distance)) === 0 && cmp(sub(now.end, now.start), sub(before.end, before.start)) === 0;
}

// Whether a span of a comp's old clock lands, after its new order, exactly on `now`: its start where
// the stretch that held it went, its end likewise, and as long as it was. An instant on the seam
// between two stretches belongs to either.
function carriedTo(atoms: readonly Atom[], before: TimeRange, now: TimeRange): boolean {
  const at = (time: Rational, edge: "start" | "end") =>
    atoms.flatMap((atom) => (!atom.instant && (edge === "start" ? cmp(atom.old.start, time) <= 0 && cmp(time, atom.old.end) < 0 : cmp(atom.old.start, time) < 0 && cmp(time, atom.old.end) <= 0) ? [add(atom.at, sub(time, atom.old.start))] : []));
  if (cmp(before.start, before.end) === 0) return [...at(before.start, "start"), ...at(before.start, "end")].some((time) => cmp(time, now.start) === 0) && cmp(now.start, now.end) === 0;
  return at(before.start, "start").some((time) => cmp(time, now.start) === 0) && at(before.end, "end").some((time) => cmp(time, now.end) === 0) && cmp(sub(now.end, now.start), sub(before.end, before.start)) === 0;
}

// What leads or trails a placement on the storyline goes with the window that plays its in or out point.
function attached(lines: TimelineItem[], span: TimeRange, block: string | undefined): Attached {
  const length = sub(span.end, span.start);
  return { lines, length, atom: cmp(length, ZERO) > 0 ? { block, old: span, at: span.start, instant: false, story: undefined } : undefined };
}

interface Scope {
  plan: Plan;
  compiled: CompiledSequence;
  sequence: SequenceDefinition;
  // The words the comp says now, on its clock, as phrases are matched on them.
  words: () => Caption[];
  references: ReturnType<typeof hookReferences>;
  // A reordered subcomp as it compiles once written.
  compiledAfter: (id: string) => CompiledSequence;
}

/**
 * What hangs on a placement that splits follows the window that shows it: a name of the subcomp
 * asked for through the placement's id (`id.name`) is asked for through that window's; what comes
 * after the placement comes after what played last in it, where that now plays; something hung on
 * all of it moves with the window that plays what it marks. A reference more than one window would
 * answer is refused. Every reference that names a split placement, or something it lends, is
 * returned (by its place among the comp's references) so where it lands can be checked.
 */
function referencePatches(scope: Scope, windows: Window[]): { patches: SourcePatch[]; touched: Map<number, Anchor> } {
  const patches: SourcePatch[] = [];
  const touched = new Map<number, Anchor>();
  const byPlacement = new Map<Placed, Window[]>();
  for (const window of windows) byPlacement.set(window.placed, [...(byPlacement.get(window.placed) ?? []), window]);
  for (const [placed, own] of byPlacement) {
    if (own.length < 2) continue;
    const pid = placed.item.id;
    const lent = placementLent(scope.plan, placed.operation);
    // A name the comp has itself, qualified-looking or not, is its own anchor, never the placement's.
    const owned = ownHookNames(scope.compiled);
    for (const [index, reference] of scope.references.entries()) {
      if (pid !== undefined && reference.hook === pid) {
        touched.set(index, { kind: "placement" });
        if (reference.attribute !== "after") patches.push(...laidOver(scope, placed, reference.element));
        else patches.push(...followingOut(placed, reference.element));
        continue;
      }
      if (owned.has(reference.hook)) continue;
      const qualified = pid !== undefined && reference.hook.startsWith(`${pid}.`);
      const name = qualified && pid !== undefined ? reference.hook.slice(pid.length + 1) : reference.hook;
      const hook = lent.find((candidate) => candidate.id === name);
      if (!hook) continue;
      // The windows that lend the name, as the compiler would lend it from the reordered subcomp.
      const owners = own.flatMap((window) => lentBy(scope, window).flatMap((candidate) => (candidate.id === name ? [{ window, hook: candidate }] : [])));
      if (owners.length > 1) throw new StoryOrderRefusal("Something hangs on a moment of the subcomp that this order would show in more than one place; move it first.");
      const [owner] = owners;
      if (owner) touched.set(index, { kind: "lent", before: hook.range, after: owner.hook.range, end: reference.attribute === "after" });
      const to = owner?.window.id;
      if (qualified && to !== undefined && `${to}.${name}` !== reference.hook) patches.push(setAttribute(reference.element.range, reference.attribute, `${to}.${name}`));
    }
  }
  return { patches, touched };
}

// What a reference the order touched hangs on, and so where it must land after it: what it marks of a
// whole split placement moves with the stretches of the parent that played it; a name the subcomp
// lends moves to where the window that now lends it plays it (`before` and `after`, on the parent's
// old and new clock), the reference keeping its distance from the name's start, or from its end for
// one that comes after it.
type Anchor = { kind: "placement" } | { kind: "lent"; before: TimeRange; after: TimeRange; end: boolean };

// What comes after a split placement comes after what played last in it: the end of its window when
// that is where it now ends, else the end of that paragraph inside its window.
function followingOut(placed: Placed, element: VmlElement): SourcePatch[] {
  const last = placed.pieces.at(-1);
  const window = last?.window;
  if (!last || !window || window.id === undefined) throw new StoryOrderRefusal("Something comes after the subcomp, which this order shows in several places; move it first.");
  if (cmp(last.now.end, window.range.end) === 0) return window.id === placed.item.id ? [] : [setAttribute(element.range, "after", window.id)];
  if (last.block === undefined) throw new StoryOrderRefusal("Something comes after the subcomp, which this order shows in several places; move it first.");
  return [setAttribute(element.range, "after", `${window.id}.${last.block}`)];
}

// What a window lends its parent (`lentHooks`), from the subcomp as it compiles once reordered.
function lentBy(scope: Scope, window: Window): TimelineHook[] {
  const { operation } = window.placed;
  const rate = timeMapRate(operation.timeMap);
  if (!rate) throw new Error("a split placement plays its subcomp at no single speed");
  return lentHooks(scope.compiledAfter(operation.refSequenceId), { ...operation, start: window.start, duration: mul(sub(window.range.end, window.range.start), window.placed.scale), timeMap: constantTimeMap(window.range, rate) }, operation.sequenceId);
}

// Something hung on a whole placement that splits moves to the window that plays all of what it marks
// (an item's span, or a beat's, the words it marks for one on a phrase), at the same moment of it; a
// beat on a phrase counts which saying it marks again, from the window's start. What spans windows,
// or something else the window plays, is refused.
function laidOver(scope: Scope, placed: Placed, element: VmlElement): SourcePatch[] {
  const refusal = new StoryOrderRefusal("Something hangs across the whole subcomp, which this order shows in several places; hang it on a paragraph first.");
  const operation = scope.compiled.operations.find((candidate) => candidate.track !== "storyline" && sameRange(candidate.sourceMap, element.range));
  const beat = scope.sequence.beats.find((candidate) => sameRange(candidate.element.range, element.range));
  // A beat is placed its offset after what it marks: what it marks is what must play in one window.
  const offset = beat?.offset !== undefined ? parseDuration(beat.offset) : ZERO;
  const marked = (beat !== undefined ? hookNamed(scope.compiled.hooks, beat.id)?.range : undefined);
  const span = operation ? { start: operation.start, end: add(operation.start, operation.duration) } : marked ? { start: sub(marked.start, offset), end: sub(marked.end, offset) } : undefined;
  if (!span) throw refusal;
  // Everything it covers, headings included, must play in one window, back to back in the order it
  // covered it: each piece moved by the same amount. Otherwise it would cover something else.
  const instant = cmp(span.start, span.end) === 0;
  const covered = placed.pieces.filter(({ atom }) => (instant ? holdsInstant(atom.old, span.start, atom.old.start) : atom.instant ? holdsInstant(span, atom.old.start, span.start) : rangesIntersect(atom.old, span)));
  const stretches = covered.filter(({ atom }) => !atom.instant);
  const first = stretches[0];
  const last = stretches.at(-1);
  const window = first?.window;
  if (!first || !last || !window || window.id === undefined || cmp(span.start, first.atom.old.start) < 0 || cmp(span.end, last.atom.old.end) > 0) throw refusal;
  const shift = sub(first.atom.at, first.atom.old.start);
  if (covered.some((piece) => piece.window !== window || cmp(sub(piece.atom.at, piece.atom.old.start), shift) !== 0)) throw refusal;
  const now = (piece: Piece, time: Rational) => add(piece.atom.at, sub(time, piece.atom.old.start));
  if (beat) {
    const occurrence = beat.word !== undefined ? sayingIn(scope.words(), beat.word, span.start, window) : undefined;
    const counted = occurrence !== undefined && occurrence !== (beat.occurrence ?? 1) ? [{ kind: "setAttribute" as const, target: { sourceRange: element.range }, name: "occurrence", value: occurrence === 1 ? null : { kind: "literal" as const, value: occurrence } }] : [];
    return [setAttribute(element.range, "on", window.id), ...counted];
  }
  const written = element.attrs.find((attr) => attr.name === "offset")?.value;
  const delay = written?.kind === "string" ? parseDuration(written.value) : ZERO;
  const moved = sub(sub(now(first, span.start), window.start), sub(span.start, placed.operation.start));
  return [setAttribute(element.range, "on", window.id), ...(cmp(moved, ZERO) !== 0 ? [setAttribute(element.range, "offset", seconds(add(delay, moved)))] : [])];
}

// Which saying of a phrase, counted from a window's start in the order the window plays, is the one
// that starts at `at` on the parent's old clock: the sayings that play in the window before it, plus one.
function sayingIn(words: readonly Caption[], phrase: string, at: Rational, window: Window): number {
  const played = (time: Rational) => {
    const piece = window.pieces.find(({ atom }) => !atom.instant && holdsInstant(atom.old, time, atom.old.start));
    return piece ? add(piece.atom.at, sub(time, piece.atom.old.start)) : undefined;
  };
  const marked = played(at);
  const sayings: Rational[] = [];
  const most = words.reduce((total, word) => total + word.text.length, 0);
  for (let occurrence = 1; occurrence <= most; occurrence += 1) {
    const found = findPhrase(words, phrase, occurrence);
    const word = found ? words[found.first] : undefined;
    if (!word) break;
    sayings.push(word.start);
  }
  return sayings.filter((start) => {
    const there = played(start);
    return marked !== undefined && there !== undefined && cmp(there, marked) < 0;
  }).length + 1;
}

// What a window plays must be what it was asked for: a heading it holds sits inside it (an instant
// counts at a window's in point, not its out point, except at the subcomp's very end), and no heading
// another run holds sits inside it. A window of headings alone cannot be written.
function checkWindow(window: Window): void {
  const { range, placed } = window;
  const { child } = placed;
  const holds = (at: Rational) => holdsInstant(range, at, child.duration);
  if (cmp(range.start, range.end) === 0) throw new StoryOrderRefusal("A heading in the subcomp would have to stand on its own there; move it together with a paragraph.");
  const separated = new StoryOrderRefusal("A heading in the subcomp cannot be separated from the paragraph beside it in this order.");
  for (const piece of window.pieces) if (piece.atom.instant && !holds(piece.now.start)) throw separated;
  for (const atom of child.atoms) {
    if (atom.instant && holds(atom.at) && !window.pieces.some((piece) => piece.atom.instant && cmp(piece.now.start, atom.at) === 0)) throw separated;
  }
  // A window that starts or ends where the placement did not cuts the subcomp somewhere new: never
  // inside a transition it keeps.
  const ends = new Set([placed.pieces[0]?.now.start, placed.pieces.at(-1)?.now.end].flatMap((at) => (at ? [seconds(at)] : [])));
  for (const edge of [range.start, range.end]) {
    if (cmp(edge, ZERO) === 0 || cmp(edge, child.duration) === 0 || ends.has(seconds(edge))) continue;
    if (child.transitions.some(({ at, half }) => cmp(sub(at, half), edge) < 0 && cmp(edge, add(at, half)) < 0)) throw new StoryOrderRefusal("This order would cut the subcomp inside a transition; remove the transition first.");
  }
}

// A window as written: the placement itself when it still plays what it played the way it did.
function windowText(graph: ProjectGraph, window: Window, profile: Plan["profile"]): string | undefined {
  const { placed, range, identity, local } = window;
  const span = { start: local, end: add(local, mul(sub(range.end, range.start), placed.scale)) };
  const unchanged = cmp(range.start, placed.window.start) === 0 && cmp(range.end, placed.window.end) === 0 && cmp(span.start, ZERO) === 0 && cmp(span.end, placed.operation.duration) === 0;
  if (unchanged && identity.length === 0) return undefined;
  const whole = cmp(range.start, ZERO) === 0 && cmp(range.end, placed.child.duration) === 0;
  return placementWindowMarkup(graph, placed.item.element, placed.operation, profile, span, whole ? undefined : range, identity);
}

// A subcomp's pieces in the order it now plays them, a heading before what starts where it sits.
function byNewClock(left: Piece, right: Piece): number {
  return cmp(left.now.start, right.now.start) || Number(right.atom.instant) - Number(left.atom.instant);
}

// The units of one paragraph in the order it plays them: what was written first, then the clips in
// the order its stretches were asked for; a subcomp's parts in the order the subcomp now plays them.
// Inside a subcomp, a clip of the paragraph that no placement shows (none of the stretches asked for
// is its) keeps its place, and only what is shown is put in order around it.
function withinParagraph(units: Unit[], place: StoryPlace | undefined, root: boolean): Unit[] {
  const where = (unit: Unit) => (unit.kind === "own" && place ? placeInParagraph(unit.chunk.item, place) : 0);
  const order = (left: Unit, right: Unit) => (left.kind === "piece" && right.kind === "piece" ? byNewClock(left, right) : where(left) - where(right));
  if (root) return [...units].sort(order);
  const hidden = (unit: Unit) => where(unit) === Number.MAX_SAFE_INTEGER;
  const shown = units.filter((unit) => !hidden(unit)).sort(order);
  const slots = units.flatMap((unit, index) => (hidden(unit) ? [] : [index]));
  const placed = [...units];
  shown.forEach((unit, index) => {
    const slot = slots[index];
    if (slot !== undefined) placed[slot] = unit;
  });
  return placed;
}

// The placements on a sequence's storyline that tell some of its narrative.
function tellingPlacements(plan: Plan, sequenceId: string): Instance[] {
  const seen = new Set<PlanOperation>();
  return narrativeParagraphItems(plan, sequenceId).flatMap(({ placement }): Instance[] => {
    if (!placement || seen.has(placement) || placement.refSequenceId === undefined || placement.timeMap === undefined) return [];
    seen.add(placement);
    return [{ ...placement, refSequenceId: placement.refSequenceId, timeMap: placement.timeMap }];
  });
}

// When each storyline line starts on its sequence's clock, and how long it plays.
function lineTiming(compiled: CompiledSequence): { start(item: TimelineItem): Rational | undefined; length(item: TimelineItem): Rational } {
  const operations = new Map<string, PlanOperation[]>();
  for (const operation of compiled.operations) {
    if (operation.track !== "storyline") continue;
    const key = rangeKey(operation.sourceMap);
    operations.set(key, [...(operations.get(key) ?? []), operation]);
  }
  const markers = new Map(compiled.markers.map((marker) => [rangeKey(marker.sourceMap), marker.at]));
  return {
    start(item) {
      const key = rangeKey(item.element.range);
      const [first, ...rest] = operations.get(key) ?? [];
      return first ? rest.reduce((earliest, operation) => min(earliest, operation.start), first.start) : markers.get(key);
    },
    length(item) {
      return (operations.get(rangeKey(item.element.range)) ?? []).reduce((total, operation) => add(total, operation.duration), ZERO);
    }
  };
}

function firstTime(lines: readonly TimelineItem[], timing: ReturnType<typeof lineTiming>): Rational {
  for (const line of lines) {
    const at = timing.start(line);
    if (at !== undefined) return at;
  }
  throw new Error("a story item that takes no place on the storyline");
}

function overlap(left: TimeRange, right: TimeRange): TimeRange | undefined {
  return rangesIntersect(left, right) ? { start: max(left.start, right.start), end: min(left.end, right.end) } : undefined;
}

function ratio(numerator: Rational, denominator: Rational): Rational {
  return mul(numerator, rational(denominator.den, denominator.num));
}

function setAttribute(range: SourceRange, name: string, value: string): SourcePatch {
  return { kind: "setAttribute", target: { sourceRange: range }, name, value: { kind: "string", value } };
}

// Where an element is written, as a key: what `sameRange` compares.
function rangeKey(range: SourceRange): string {
  return `${range.file}:${range.start.offset}:${range.end.offset}`;
}
