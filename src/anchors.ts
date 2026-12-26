import { add, cmp, parseDuration, sub } from "./rational.js";
import { findPhrase, storylineWords, tokens } from "./speech.js";
import { hungOnHooks } from "./story.js";
import { momentRange, resolveGraph, type BeatDefinition, type MomentDefinition } from "./model.js";
import { saidWords, type SaidWord } from "./recorded-words.js";
import { narrativeOf } from "./narrative.js";
import { operationTimeMap, pointOccurrences, sourceOccurrences } from "./time-map.js";
import type { Caption, CompiledPlan, CompiledSequence, HostFacts, PlanOperation, ProjectGraph, Rational, SourcePatch, TimeMap, TimeRange, TimelineHook } from "./types.js";

/**
 * The hooks a subcomp on the storyline lends its parent, where the placement plays them, on the
 * parent's clock: what it says (its segments, and its paragraphs by name, whatever the subcomp
 * means by that name) and the beats it exports. A beat it exports under a name it is lent itself
 * stands in for what it is lent. Each is lent under its own name, and under `id.name` when the
 * placement has an id. What a subcomp says stays said in the parent under its own name (and so
 * reaches further up); `id.name` is the parent's own name for it, and an exported beat is the
 * parent's to name: a parent re-exports it with a beat of its own to lend it further.
 */
export function lentHooks(child: CompiledSequence, placement: PlanOperation & { timeMap: TimeMap }, sequenceId: string, placementId?: string): TimelineHook[] {
  const names = (keep: (hook: TimelineHook) => boolean) => new Set(child.hooks.flatMap((hook) => (keep(hook) ? [hook.id] : [])));
  // What is said is said by name, so a beat exported under a said name is said too.
  const said = names((hook) => hook.said === true);
  const paragraphs = names((hook) => hook.block === true);
  for (const operation of child.operations) if (operation.track === "storyline" && operation.block !== undefined) paragraphs.add(operation.block);
  const exported = names((hook) => hook.exported === true);
  return child.hooks.flatMap((hook): TimelineHook[] => {
    if (exported.has(hook.id) ? !hook.exported : !said.has(hook.id) && !paragraphs.has(hook.id)) return [];
    const range = playedAt(placement, placement.timeMap, hook.range);
    if (!range) return [];
    const lent = { id: hook.id, sequenceId, segmentId: hook.segmentId, range, text: hook.text, source: hook.source, lent: true as const };
    const told: TimelineHook = { ...lent, ...(said.has(hook.id) ? { said: true } : {}), ...(paragraphs.has(hook.id) ? { block: true } : {}) };
    return placementId === undefined ? [told] : [told, { ...lent, id: `${placementId}.${hook.id}`, segmentId: `${placementId}.${hook.segmentId}` }];
  });
}

/** What a subcomp placed on the storyline lends the sequence it plays in (`lentHooks`); nothing for any other item. */
export function placementLent(plan: Pick<CompiledPlan, "sequences">, placement: PlanOperation, placementId?: string): TimelineHook[] {
  const child = placement.kind === "sequence" && placement.track === "storyline" && placement.enabled !== false ? plan.sequences.find((sequence) => sequence.id === placement.refSequenceId) : undefined;
  if (!child || !placement.timeMap) return [];
  return lentHooks(child, { ...placement, timeMap: placement.timeMap }, placement.sequenceId, placementId);
}

/** An item with an id as an anchor: its span, and the moments of the footage it plays as `id.moment`. */
export function itemHooks(item: { id: string; text: string; source: TimelineHook["source"] }, operation: PlanOperation, moments: readonly MomentDefinition[], sequenceId: string): TimelineHook[] {
  const own: TimelineHook = { id: item.id, sequenceId, segmentId: item.id, range: { start: operation.start, end: add(operation.start, operation.duration) }, text: item.text, source: item.source };
  const map = moments.length > 0 ? operationTimeMap(operation) : undefined;
  if (!map) return [own];
  return [
    own,
    ...moments.flatMap((moment): TimelineHook[] => {
      const span = momentRange(moment);
      const range = span ? playedAt(operation, map, span) : undefined;
      const name = `${item.id}.${moment.id}`;
      return range ? [{ id: name, sequenceId, segmentId: name, range, text: moment.text ?? "", source: item.source }] : [];
    })
  ];
}

/**
 * The stretch spoken `phrase` takes when its saying starts before `end`, among words in the order
 * they are said from where to look: from its first word's start to its last word's end, which may
 * run on past `end`.
 */
export function phraseSpan(words: readonly Caption[], end: Rational, phrase: string, occurrence: number): TimeRange | undefined {
  const found = findPhrase(words, phrase, occurrence);
  const first = found && words[found.first];
  const last = found && words[found.last];
  return first && last && cmp(first.start, end) < 0 ? { start: first.start, end: add(last.start, last.duration) } : undefined;
}

// A stretch or instant of what an item plays, where the item plays it: an instant counts at the
// item's in point and not at its out point.
function playedAt(item: { start: Rational }, map: TimeMap, range: TimeRange): TimeRange | undefined {
  if (cmp(range.start, range.end) < 0) {
    const [occurrence] = sourceOccurrences(map, range);
    return occurrence ? { start: add(item.start, occurrence.start), end: add(item.start, occurrence.end) } : undefined;
  }
  const [local] = pointOccurrences(map, range.start);
  return local !== undefined ? { start: add(item.start, local), end: add(item.start, local) } : undefined;
}

/**
 * The word beats that mark other recorded words after an edit than before it: a beat that still
 * places, but on another saying or other words, is moved without anyone asking. A word is known by
 * the recording that says it and its place among that recording's words (or, without facts for it,
 * the stretch of the recording it takes), so a trimmed word, or one split in two, is still that word.
 */
export function movedWordBeats(
  before: { graph: ProjectGraph; plan: Pick<CompiledPlan, "sequences"> },
  after: { graph: ProjectGraph; plan: Pick<CompiledPlan, "sequences"> },
  facts: HostFacts,
  // A beat whose words a new take now says follows them there: what an edit to the story may do.
  options: { retakes?: boolean } = {}
): Array<{ sequenceId: string; beat: string }> {
  const later = resolveGraph(after.graph);
  const sequences = [...later.sequences.values()].filter((sequence) => sequence.beats.some((beat) => beat.word !== undefined));
  if (!sequences.length) return [];

  const earlier = resolveGraph(before.graph);
  return sequences.flatMap((sequence) => {
    const prior = earlier.sequences.get(sequence.id);
    const beforeHooks = before.plan.sequences.find((item) => item.id === sequence.id)?.hooks;
    const afterHooks = after.plan.sequences.find((item) => item.id === sequence.id)?.hooks;
    if (!prior || !beforeHooks || !afterHooks) return [];

    // Only a word beat placed in both cuts can move. Most edits have none.
    const placed = sequence.beats.flatMap((beat) => {
      if (beat.word === undefined) return [];
      const was = prior.beats.find((item) => item.id === beat.id);
      if (was?.word === undefined) return [];
      const from = hookNamed(beforeHooks, beat.id);
      const to = hookNamed(afterHooks, beat.id);
      return from && to ? [{ beat, was, from, to }] : [];
    });
    if (!placed.length) return [];
    const saidThen = saidWords(narrativeOf(before.plan, sequence.id), earlier.assets, facts);
    const saidNow = saidWords(narrativeOf(after.plan, sequence.id), later.assets, facts);
    // Plays of a word: of the same recorded word; or, for a word a correction writes (known by no
    // recorded word), the same words said over a stretch of the same recording that meets its own.
    const plays = (words: readonly SaidWord[], marked: SaidWord) =>
      words.filter((word) =>
        word.recording === marked.recording &&
        (marked.word !== undefined ? word.word === marked.word : word.word === undefined && word.caption.text === marked.caption.text && word.from < marked.to && marked.from < word.to)
      ).length;
    return placed.flatMap(({ beat, was, from, to }) => {
      const then = markedWordsIn(saidThen, from, was);
      const now = markedWordsIn(saidNow, to, beat);
      if (options.retakes && now.some((word) => !then.some((earlier) => earlier.recording === word.recording))) return [];
      const moved = !sameWords(then, now) || then.some((word) => plays(saidNow, word) < plays(saidThen, word));
      return moved ? [{ sequenceId: sequence.id, beat: beat.id }] : [];
    });
  });
}

/** Why a correction cannot take a word out, in one line for the person who made it. */
export class MarkedWordRefusal extends Error {
  constructor(phrase: string) {
    super(`Something in the video is timed to "${phrase}". Move or delete it first, then take the word out.`);
    this.name = "MarkedWordRefusal";
  }
}

/**
 * What keeps the word beats of a sequence on the words they mark once a clip of it says `reworded` (`rewordedCaptions`): a
 * beat on a word that is written another way now names it that way, one on a phrase that lost some
 * of its words names what is left, and one that counts sayings counts them again. A phrase taken out
 * whole refuses the correction while something hangs on it. A beat nothing hangs on is never taken
 * out: it goes to the word beside the one it marked.
 */
export function rewordedBeatPatches(graph: ProjectGraph, plan: Pick<CompiledPlan, "sequences">, sequence: CompiledSequence, operation: PlanOperation, reworded: () => Caption[]): SourcePatch[] {
  const own = operation.captions ?? [];
  // What a beat hears: its sequence's words, with those of the subcomps on its storyline in place.
  const words = storylineWords(narrativeOf(plan, sequence.id));
  const from = own[0] ? words.indexOf(own[0]) : -1;
  const project = resolveGraph(graph);
  const authored = project.sequences.get(sequence.id);
  if (from < 0 || !authored?.beats.some((beat) => beat.word !== undefined)) return [];
  const next = reworded();
  if (next.length === 0) return [];
  const until = from + own.length;
  const written = [...words.slice(0, from), ...next, ...words.slice(until)];
  // Most marks are on other words than these, and need no comparing.
  let compared: PlaceOnceReworded[] | undefined;
  const placeOf = (index: number): PlaceOnceReworded => {
    if (index < from) return { said: true, first: index, last: index };
    if (index >= until) return { said: true, first: index + next.length - own.length, last: index + next.length - own.length };
    compared ??= placesOnceReworded(own.map((word) => word.text), next.map((word) => word.text));
    const place = compared[index - from];
    return { said: place?.said === true, first: from + (place?.first ?? 0), last: from + (place?.last ?? 0) };
  };

  // What a beat exports is for whatever places its sequence.
  const isPlaced = () => [...project.sequences.values()].some((other) => [...other.storyline, ...other.connected].some((item) => item.kind === "sequence" && project.sequenceByPath.get(item.refPath) === authored));
  const marks = new Map<string, { beat: BeatDefinition; word: string; on: string; then: Caption[]; first: number; last: number; out: boolean }>();
  for (const beat of authored.beats) {
    const anchor = beat.on === undefined ? undefined : hookNamed(sequence.hooks, beat.on);
    const hook = hookNamed(sequence.hooks, beat.id);
    if (beat.word === undefined || beat.on === undefined || !anchor || !hook) continue;
    const since = words.findIndex((word) => cmp(word.start, anchor.range.start) >= 0);
    const marked = since < 0 ? undefined : findPhrase(words.slice(since), beat.word, beat.occurrence ?? 1);
    if (!marked) continue;
    const then = words.slice(since + marked.first, since + marked.last + 1);
    // One found anywhere but where the beat is isn't its own.
    const start = beat.offset === undefined ? hook.range.start : sub(hook.range.start, parseDuration(beat.offset));
    if (!then[0] || cmp(then[0].start, start) !== 0) continue;
    const places = then.map((_, index) => placeOf(since + marked.first + index));
    const kept = places.filter((place) => place.said);
    const place = kept[0] ? { first: kept[0].first, last: Math.max(...kept.map(({ last }) => last)) } : besideTakenOut(written, from, from + next.length, places[0]?.first ?? from, beat.word);
    if (!place.same && kept.length === 0) {
      const hung = hungOnHooks(authored, new Set([beat.id]), project);
      const going = authored.beats.filter((other) => other === beat || hung.elements.includes(other.element));
      if ((isPlaced() && going.some((other) => other.export)) || hung.elements.length > going.length - 1) throw new MarkedWordRefusal(spoken(then));
    }
    marks.set(beat.id, { beat, word: beat.word, on: beat.on, then, first: place.first, last: place.last, out: !place.same && kept.length === 0 });
  }

  // Where what a beat hangs on plays now: a beat goes with the words it marks, or with the beat it hangs on itself.
  const beats = new Map(authored.beats.map((beat) => [beat.id, beat]));
  const rangeOf = (name: string): TimeRange | undefined => {
    const before = hookNamed(sequence.hooks, name)?.range;
    const beat = beats.get(name);
    const mark = marks.get(name);
    const [first, last] = mark ? [written[mark.first], written[mark.last]] : [];
    const on = beat?.word === undefined && beat?.on !== undefined ? rangeOf(beat.on) : undefined;
    const after = beat?.after === undefined ? undefined : rangeOf(beat.after);
    const range = first && last ? { start: first.start, end: add(last.start, last.duration) } : after ? { start: after.end, end: after.end } : on;
    if (!before || !beat || !range) return before;
    const offset = beat.offset === undefined ? undefined : parseDuration(beat.offset);
    return offset ? { start: add(range.start, offset), end: add(range.end, offset) } : range;
  };
  return [...marks.values()].flatMap(({ beat, word, on, then, out, ...place }): SourcePatch[] => {
    const anchor = rangeOf(on);
    const since = anchor ? written.findIndex((word) => cmp(word.start, anchor.start) >= 0) : -1;
    if (!anchor || since < 0) return [];
    // The word beside one taken out is one said during what the beat hangs on.
    const until = written.filter((word) => cmp(word.start, anchor.end) < 0).length - 1;
    const [first, last] = out ? [Math.max(since, Math.min(place.first, until)), Math.max(since, Math.min(place.last, until))] : [place.first, place.last];
    const now = written.slice(first, last + 1);
    const phrase = tokens(spoken(now)).join(" ") === tokens(spoken(then)).join(" ") ? word : spoken(now);
    // Counted as the compiler counts them. A beat it would not find there stays as it is written.
    if (first > until) return [];
    const heard = written.slice(since);
    let occurrence = 1;
    let found = findPhrase(heard, phrase);
    while (found && found.first < first - since) found = findPhrase(heard, phrase, (occurrence += 1));
    if (found?.first !== first - since) return [];
    const target = { sourceRange: beat.element.range };
    const set = (name: string, value: string | null): SourcePatch => ({ kind: "setAttribute", target, name, value: value === null ? null : { kind: "string", value } });
    return [
      ...(phrase === word ? [] : [set("word", phrase)]),
      ...(occurrence === (beat.occurrence ?? 1) ? [] : [set("occurrence", occurrence === 1 ? null : String(occurrence))])
    ];
  });
}

/** Two wordings longer than this, one's words times the other's, are not compared word by word: it would take seconds and a hundred megabytes. */
export const MOST_COMPARED = 4_000_000;

/** Where a word is among those that correct it; for one nothing is said for, where it would be. */
type PlaceOnceReworded = { said: boolean; first: number; last: number };

/**
 * Where each of `own` words is among the `next` ones, which correct them. A word still said is that word. What is said
 * instead of others takes their places one by one where there are as many, and as a whole where there are not.
 */
function placesOnceReworded(own: readonly string[], next: readonly string[]): PlaceOnceReworded[] {
  const plain = (texts: readonly string[]) => texts.map((text) => tokens(text).join(" "));
  const [were, are] = [plain(own), plain(next)];
  // What reads the same from either end is the same, and only what stands between is compared.
  const most = Math.min(were.length, are.length);
  let head = 0;
  let tail = 0;
  while (head < most && were[head] === are[head]) head += 1;
  while (tail < most - head && were[were.length - 1 - tail] === are[are.length - 1 - tail]) tail += 1;
  const places: PlaceOnceReworded[] = were.slice(0, head).map((_, index) => ({ said: true, first: index, last: index }));
  const [gone, come] = [were.slice(head, were.length - tail), are.slice(head, are.length - tail)];
  let at = { was: 0, is: 0 };
  for (const kept of [...(gone.length * come.length > MOST_COMPARED ? [] : wordsLeft(gone, come)), { was: gone.length, is: come.length }]) {
    const count = kept.is - at.is;
    for (let index = at.was; index < kept.was; index += 1) {
      const one = kept.was - at.was === count;
      const first = head + at.is + (one ? index - at.was : 0);
      places.push({ said: count > 0, first, last: one ? first : first + Math.max(0, count - 1) });
    }
    if (kept.was < gone.length) places.push({ said: true, first: head + kept.is, last: head + kept.is });
    at = { was: kept.was + 1, is: kept.is + 1 };
  }
  for (let index = 0; index < tail; index += 1) places.push({ said: true, first: are.length - tail + index, last: are.length - tail + index });
  return places;
}

/** The words that stay where `were` is made into `are` with the fewest words changed, put in or taken out, in order. */
function wordsLeft(were: readonly string[], are: readonly string[]): Array<{ was: number; is: number }> {
  const width = are.length + 1;
  // How many it takes from each place in both on to the end.
  const takes = new Uint32Array((were.length + 1) * width);
  const from = (was: number, is: number) => takes[was * width + is] ?? 0;
  for (let was = were.length; was >= 0; was -= 1) {
    for (let is = are.length; is >= 0; is -= 1) {
      if (was === were.length || is === are.length) takes[was * width + is] = were.length - was + are.length - is;
      else takes[was * width + is] = Math.min(from(was + 1, is + 1) + (were[was] === are[is] ? 0 : 1), from(was + 1, is) + 1, from(was, is + 1) + 1);
    }
  }
  const left: Array<{ was: number; is: number }> = [];
  for (let was = 0, is = 0; was < were.length && is < are.length; ) {
    const same = were[was] === are[is];
    if (from(was, is) === from(was + 1, is + 1) + (same ? 0 : 1)) {
      if (same) left.push({ was, is });
      was += 1;
      is += 1;
    } else if (from(was, is) === from(was + 1, is) + 1) was += 1;
    else is += 1;
  }
  return left;
}

/**
 * Where a beat goes whose phrase is taken out at `at` of what a clip says from `from` until `until`. The same phrase
 * right beside it is the one meant (a word said twice, and written once): `same`. Else it is the next word, or the last.
 */
function besideTakenOut(written: ReadonlyArray<{ text: string }>, from: number, until: number, at: number, phrase: string): { same?: true; first: number; last: number } {
  const count = tokens(phrase).length;
  for (const first of [at - count, at]) {
    if (first >= from && first + count <= until && tokens(spoken(written.slice(first, first + count))).join(" ") === tokens(phrase).join(" ")) return { same: true, first, last: first + count - 1 };
  }
  const beside = Math.min(at, until - 1);
  return { first: beside, last: beside };
}

function spoken(words: ReadonlyArray<{ text: string }>): string {
  return words.map((word) => word.text).join(" ").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

// The recorded words a placed word beat spans, in the order they play.
function markedWordsIn(words: readonly SaidWord[], hook: TimelineHook, beat: Pick<BeatDefinition, "offset">): SaidWord[] {
  const offset = beat.offset !== undefined ? parseDuration(beat.offset) : undefined;
  const start = offset ? sub(hook.range.start, offset) : hook.range.start;
  const end = offset ? sub(hook.range.end, offset) : hook.range.end;
  if (cmp(start, end) >= 0) return [];
  let low = 0;
  let high = words.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const candidate = words[mid];
    if (candidate && cmp(candidate.caption.start, start) < 0) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  const marked: SaidWord[] = [];
  for (let i = low; i < words.length; i += 1) {
    const word = words[i];
    if (!word || cmp(word.caption.start, end) >= 0) break;
    marked.push(word);
  }
  return marked;
}

// The same words: each the same recorded word, or without facts the same recording saying the same text over a stretch both take part of.
function sameWords(left: readonly SaidWord[], right: readonly SaidWord[]): boolean {
  return left.length === right.length && left.every((word, index) => {
    const other = right[index];
    if (!other || word.recording !== other.recording || word.caption.text !== other.caption.text) return false;
    return word.word !== undefined && other.word !== undefined ? word.word === other.word : word.from < other.to && other.from < word.to;
  });
}

/**
 * The hook a name means among a sequence's hooks: its own, where it has one, as before subcomps
 * lent names; else the one a subcomp lends. Undefined where the name means more than one.
 */
export function hookNamed(hooks: readonly TimelineHook[], name: string): TimelineHook | undefined {
  const named = hooks.filter((hook) => hook.id === name);
  const own = named.filter((hook) => hook.lent !== true);
  const meant = own.length > 0 ? own : named;
  return meant.length === 1 ? meant[0] : undefined;
}

/** The names a sequence gives anchors of its own: a subcomp lending one of them lends it in vain. */
export function ownHookNames(sequence: Pick<CompiledSequence, "hooks">): Set<string> {
  return new Set(sequence.hooks.flatMap((hook) => (hook.lent ? [] : [hook.id])));
}
