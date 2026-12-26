import { renderVmlAttributeValue } from "./formatter.js";
import { authoredAnchorNames, isStoryClip, placedAnchors, resolveGraph, storylineAnchors, type AssetDefinition, type ResolvedProject, type SequenceDefinition, type TimelineItem } from "./model.js";
import { parseRange, rational, seconds, toNumber } from "./rational.js";
import { sameRange } from "./source-patch.js";
import { materializedReplaceText, materializeTranscriptLines } from "./transcript-materialize.js";
import type { ProjectGraph, SourcePatch, SourceRange, VmlElement } from "./types.js";

/** The title inserted by Create text card. Its text follows the draft until edited separately. */
export const TEXT_CARD_COMPONENT = "claim-slam";

/**
 * The story of a sequence is what its storyline says, paragraph by paragraph: headings,
 * drafts still to be recorded, and the clips that record a paragraph. A title that carries a
 * paragraph's id stands for that paragraph until it is recorded, and travels with it.
 * Everything else on the storyline — b-roll, gaps, other titles, a whole take placed uncut —
 * is presentation.
 */
export type StoryItem =
  | { kind: "heading"; block?: string; level: number; text: string; element: VmlElement }
  | { kind: "draft"; block?: string; text: string; element: VmlElement }
  | { kind: "clip"; block?: string; element: VmlElement; ref: string; id?: string; range?: string; segment?: string }
  | { kind: "title"; block: string; element: VmlElement };

export function storyItems(graph: ProjectGraph, sequenceId: string): StoryItem[] {
  const project = resolveGraph(graph);
  const sequence = project.sequences.get(sequenceId);
  if (!sequence) {
    throw new Error(`unknown sequence "${sequenceId}"`);
  }
  return sequenceStoryItems(project, sequence);
}

function sequenceStoryItems(project: ResolvedProject, sequence: SequenceDefinition): StoryItem[] {
  return sequence.storyline.flatMap((item): StoryItem[] => {
    if (item.kind === "heading") return [{ kind: "heading", level: item.level, text: item.text, element: item.element, ...blockOf(item) }];
    if (item.kind === "draft") return [{ kind: "draft", text: item.text, element: item.element, ...blockOf(item) }];
    if (item.kind === "clip" && isStoryClip(item, project.assets)) {
      return [
        {
          kind: "clip",
          element: item.element,
          ref: item.ref,
          ...(item.id !== undefined ? { id: item.id } : {}),
          ...(item.range !== undefined ? { range: item.range } : {}),
          ...(item.segment !== undefined ? { segment: item.segment } : {}),
          ...blockOf(item)
        }
      ];
    }
    if (item.kind === "component" && item.block !== undefined) return [{ kind: "title", block: item.block, element: item.element }];
    return [];
  });
}

function blockOf(item: { block?: string | undefined }): { block?: string } {
  return item.block !== undefined ? { block: item.block } : {};
}

/**
 * Patches that give every story item the paragraph it belongs to. A heading or draft
 * without an id gets one. A clip without one joins the paragraph of the clips either side
 * of it when they share one, and is otherwise a paragraph of its own. A paragraph plays in
 * one place: where an id comes back after another paragraph, the later run gets a new one.
 */
export function normalizeStoryPatches(graph: ProjectGraph, mint: () => string): SourcePatch[] {
  const project = resolveGraph(graph);
  return [...project.sequences.values()].flatMap((sequence) => [
    ...paragraphPatches(sequenceStoryItems(project, sequence), mint),
    ...writtenOutTranscripts(project, sequence, mint)
  ]);
}

// A take placed whole as `<Transcript ref>` stands for one clip per cut of it, none of which
// the source names. It is written out as those clips, each a paragraph of its own, so the
// story can say which is which.
function writtenOutTranscripts(project: ResolvedProject, sequence: SequenceDefinition, mint: () => string): SourcePatch[] {
  return sequence.storyline.flatMap((item): SourcePatch[] => {
    if (item.kind !== "transcript") return [];
    // Only a transcript bound to one asset plays footage; any other is left as written.
    if ([...project.assets.values()].filter((asset) => asset.transcript === item.refPath).length !== 1) return [];
    const lines = materializeTranscriptLines(project, item.element).lines.map((line) =>
      line.replace(/ \/>$/, ` block=${renderVmlAttributeValue({ kind: "string", value: mint() })} />`)
    );
    return [materializedReplaceText(project.graph, item.element, lines)];
  });
}

/**
 * Patches that give every paragraph of a sequence a new id, the same one to all the items
 * of a paragraph. The story stays the same story under new names — for a project that is
 * about to share it with a script that never knew the old ones.
 */
export function relabelStoryPatches(graph: ProjectGraph, sequenceId: string, renamed: (block: string) => string): SourcePatch[] {
  const items = storyItems(graph, sequenceId);
  const project = resolveGraph(graph);
  const sequence = project.sequences.get(sequenceId);
  const blocks = new Set(items.flatMap((item) => (item.block === undefined ? [] : [item.block])));
  // A name an authored anchor has is that anchor's, not the paragraph's: what names it stays.
  const claimed = sequence ? authoredAnchorNames(sequence, project) : new Set<string>();
  const rename = (element: VmlElement, name: "block" | "on" | "after", from: string): SourcePatch[] => {
    const to = renamed(from);
    return to === from ? [] : [{ kind: "setAttribute", target: { sourceRange: element.range }, name, value: { kind: "string", value: to } }];
  };
  return [
    ...items.flatMap((item) => (item.block === undefined ? [] : rename(item.element, "block", item.block))),
    // What hangs on a paragraph names it by its id, and follows it to the new one.
    ...hookReferences(sequence, project).flatMap((reference) => (blocks.has(reference.hook) && !claimed.has(reference.hook) ? rename(reference.element, reference.attribute, reference.hook) : []))
  ];
}

type Reference = { element: VmlElement; attribute: "on" | "after"; hook: string; anchors: string[] };

// Everything in a sequence that names a hook, with the anchors it is itself once placed:
// connected items and anchored audio by `on`, a beat by `on` or `after`.
export function hookReferences(sequence: SequenceDefinition | undefined, project: Pick<ResolvedProject, "assets" | "transcripts">): Reference[] {
  if (!sequence) return [];
  const anchors = placedAnchors(sequence, project);
  return [
    ...sequence.connected.flatMap((connected): Reference[] => ("on" in connected && connected.on !== undefined ? [{ element: connected.element, attribute: "on", hook: connected.on, anchors: anchors.get(connected.element) ?? [] }] : [])),
    ...sequence.audio.flatMap((track): Reference[] => (track.on !== undefined ? [{ element: track.element, attribute: "on", hook: track.on, anchors: anchors.get(track.element) ?? [] }] : [])),
    ...sequence.beats.flatMap((beat): Reference[] => {
      if (beat.after !== undefined) return [{ element: beat.element, attribute: "after", hook: beat.after, anchors: [beat.id] }];
      return beat.on !== undefined ? [{ element: beat.element, attribute: "on", hook: beat.on, anchors: [beat.id] }] : [];
    })
  ];
}

/** What hangs on these hooks, directly or by way of anchors hung on them, and every hook that goes with them. */
export function hungOnHooks(sequence: SequenceDefinition, hooks: ReadonlySet<string>, project: Pick<ResolvedProject, "assets" | "transcripts">): { elements: VmlElement[]; hooks: Set<string> } {
  const gone = new Set(hooks);
  const hung: VmlElement[] = [];
  const all = hookReferences(sequence, project);
  for (let found = true; found; ) {
    found = false;
    for (const reference of all) {
      if (!gone.has(reference.hook) || hung.includes(reference.element)) continue;
      hung.push(reference.element);
      reference.anchors.forEach((anchor) => gone.add(anchor));
      found = true;
    }
  }
  return { elements: hung, hooks: gone };
}

function paragraphPatches(items: StoryItem[], mint: () => string): SourcePatch[] {
  const patches: SourcePatch[] = [];
  // Ids already spoken for: headings, and paragraphs that have ended.
  const closed = new Set<string>();
  // The paragraph the last item is in, and the id its items carry in the source: a run that
  // was given a new id is still one run.
  let open: { block: string; written: string | undefined } | undefined;

  for (const [index, item] of items.entries()) {
    const run = open;
    const continues = (item.kind === "clip" || item.kind === "title") && run !== undefined && item.block !== undefined && item.block === run.written;
    const next = items[index + 1];
    const joins = item.kind === "clip" && run !== undefined && item.block === undefined && run.written !== undefined && next?.kind === "clip" && next.block === run.written;
    const taken = item.block !== undefined && (item.block === run?.block || closed.has(item.block));
    const block = run !== undefined && (continues || joins) ? run.block : item.block === undefined || taken ? mint() : item.block;

    if (block !== item.block) {
      patches.push({ kind: "setAttribute", target: { sourceRange: item.element.range }, name: "block", value: { kind: "string", value: block } });
    }
    if (run !== undefined && run.block !== block) closed.add(run.block);
    if (item.kind === "heading") {
      closed.add(block);
      open = undefined;
    } else if (run === undefined || run.block !== block) {
      open = { block, written: item.block };
    }
  }

  return patches;
}

/** Where a new story paragraph goes: after a paragraph, or after the storyline item at a source range. */
export type StoryAnchor = { block: string } | { element: SourceRange };

/** A stretch of a recording a paragraph plays: the asset, and source milliseconds. */
export interface StoryClipRange {
  asset: string;
  start: number;
  end: number;
}

/** A paragraph to write into the story. One with ranges is written as the clips that record it. */
export interface StoryParagraph {
  block: string;
  as: "draft" | "heading";
  level?: number;
  text: string;
  ranges?: StoryClipRange[];
}

export type StoryEdit =
  /** What a paragraph says as written. A recorded paragraph with nothing written yet gets its words above its clips. */
  | { kind: "setText"; block: string; text: string }
  /** New paragraphs, in order, after the anchor — or at the top of the storyline without one. */
  | { kind: "insert"; paragraphs: StoryParagraph[]; after?: StoryAnchor }
  /** The paragraph taken out: what was written, the clips that record it, and what was laid over them. */
  | { kind: "remove"; block: string }
  /** The paragraph written over: its words, and whether it is a heading. */
  | { kind: "rewrite"; paragraph: StoryParagraph }
  /** The stretches of footage a paragraph plays. */
  | { kind: "setRanges"; block: string; ranges: StoryClipRange[] };

/**
 * Edits to what a sequence's story says, as source patches. They are read against the
 * story as it is, so together they make one change: Enter is the paragraph retyped up to
 * the caret plus a new one after it; Backspace at a paragraph's start is the one before
 * retyped with both texts plus the removal.
 */
/** The stretch of its source a clip plays, in milliseconds, for a clip that does not say so itself (one cut by a `<Segment>`). */
export type ClipSpanLookup = (clip: VmlElement) => { start: number; end: number } | undefined;

export function storyEditPatches(graph: ProjectGraph, sequenceId: string, edits: StoryEdit[], spanOfSegmentClip: ClipSpanLookup = () => undefined): SourcePatch[] {
  const items = storyItems(graph, sequenceId);
  const project = resolveGraph(graph);
  const sequence = project.sequences.get(sequenceId);
  if (!sequence) {
    throw new Error(`unknown sequence "${sequenceId}"`);
  }

  const patches: SourcePatch[] = [];
  // New lines by the element they follow, so several edits writing after one element land in
  // the order they were made rather than racing for the same spot.
  const after = new Map<VmlElement, string[]>();
  const top: string[] = [];
  const writeAfter = (element: VmlElement, lines: string[]) => after.set(element, [...(after.get(element) ?? []), ...lines]);
  const inBlock = (block: string) => items.filter((item) => item.block === block);
  const removed = new Set<VmlElement>();
  const removeElement = (element: VmlElement) => {
    if (removed.has(element)) return;
    removed.add(element);
    patches.push(removeLine(graph, element));
  };
  const saidBy = (element: VmlElement) => {
    const item = sequence.storyline.find((candidate) => candidate.element === element);
    return item ? storylineAnchors(sequence, item, project) : [];
  };
  const remove = (item: StoryItem) => {
    removeElement(item.element);
    // A transition joins the two items it sits between: without one of them it goes too.
    const at = sequence.storyline.findIndex((candidate) => candidate.element === item.element);
    for (const beside of [sequence.storyline[at - 1], sequence.storyline[at + 1]]) {
      if (beside?.kind === "transition") removeElement(beside.element);
    }
    // What was laid over a clip goes with it.
    if (item.kind !== "clip") return;
    for (const element of laidOver(sequence, item.element, project)) removeElement(element);
  };
  const played = (clip: StoryClip) => (clip.range !== undefined ? spanOf(clip.range) : spanOfSegmentClip(clip.element));

  // A paragraph's own clips are written before the paragraphs that follow it.
  for (const edit of edits) {
    if (edit.kind !== "setRanges") continue;
    const own = inBlock(edit.block);
    if (own.length === 0) {
      throw new Error(`no paragraph "${edit.block}" in sequence "${sequenceId}"`);
    }
    const clips = own.filter((item): item is StoryClip => item.kind === "clip");
    // A reading laid over a draft stood in for its recording: once the paragraph is recorded,
    // it goes, and with it the length it gave the draft.
    if (clips.length === 0 && edit.ranges.length > 0) {
      const readings = sequence.audio.filter((track) => track.role === "voiceover" && track.on === edit.block);
      for (const track of readings) removeElement(track.element);
      const written = own.find((item) => item.kind === "draft");
      if (readings.length > 0 && written) {
        patches.push({ kind: "setAttribute", target: { sourceRange: written.element.range }, name: "duration", value: null });
      }
      // So did a title: the recording plays in its place.
      for (const item of own) if (item.kind === "title") remove(item);
    }
    const kept = new Set<StoryItem>();
    const added: StoryClipRange[] = [];
    for (const range of edit.ranges) {
      // Every clip that already plays part of the stretch keeps playing its part of it: a
      // stretch cut by a blade is still several clips, each with its own look and what is
      // laid over it. Together they are made to cover the stretch from end to end.
      const playing = clips
        .flatMap((clip) => {
          const span = kept.has(clip) || clip.ref !== range.asset ? undefined : played(clip);
          return span && Math.min(span.end, range.end) > Math.max(span.start, range.start) ? [{ clip, span }] : [];
        })
        .sort((left, right) => left.span.start - right.span.start);
      if (playing.length === 0) {
        added.push(range);
        continue;
      }
      const starts = playing.map(({ span }, index) => (index === 0 ? range.start : Math.min(Math.max(span.start, range.start), range.end)));
      playing.forEach(({ clip, span }, index) => {
        const part = { start: starts[index] ?? range.start, end: starts[index + 1] ?? range.end };
        if (part.end <= part.start) return;
        kept.add(clip);
        // A clip that already plays the stretch is left as it is written.
        if (sameSpan(span, part)) return;
        patches.push({ kind: "setAttribute", target: { sourceRange: clip.element.range }, name: "range", value: { kind: "string", value: clipRangeText(part) } });
        // A clip cut by a <Segment> now says its own stretch. It keeps the hook the segment gave it.
        if (clip.segment !== undefined) {
          patches.push({ kind: "setAttribute", target: { sourceRange: clip.element.range }, name: "segment", value: null });
          if (clip.id === undefined) {
            patches.push({ kind: "setAttribute", target: { sourceRange: clip.element.range }, name: "id", value: { kind: "string", value: clip.segment } });
          } else if (clip.id !== clip.segment && saidBy(clip.element).includes(clip.segment)) {
            // It says the segment under the segment's name too: what names that follows it to its id.
            const id = clip.id;
            for (const reference of hookReferences(sequence, project)) {
              if (reference.hook === clip.segment) patches.push({ kind: "setAttribute", target: { sourceRange: reference.element.range }, name: reference.attribute, value: { kind: "string", value: id } });
            }
          }
        }
      });
    }
    for (const clip of clips) {
      if (!kept.has(clip)) remove(clip);
    }
    const written = own.some(isWritten);
    const first = own[0];
    if (added.length > 0) {
      const anchor = own.filter((item) => isWritten(item) || kept.has(item)).at(-1) ?? own.at(-1);
      if (anchor) writeAfter(anchor.element, added.map((range) => clipMarkup(graph, sequence, edit.block, range)));
    } else if (kept.size === 0 && !written && first) {
      // A recording with nothing written for it, played no more: the paragraph stays, as an empty draft.
      patches.push(insertBefore(graph, first.element, [draftMarkup(edit.block, "")]));
    }
  }

  for (const edit of edits) {
    if (edit.kind === "setRanges") continue;
    if (edit.kind === "insert") {
      const lines = edit.paragraphs.flatMap((paragraph) => storyMarkup(graph, sequence, paragraph));
      const anchor = edit.after === undefined ? undefined : anchorElement(sequence, items, edit.after);
      if (anchor) writeAfter(anchor, lines);
      else top.push(...lines);
      continue;
    }

    const block = edit.kind === "rewrite" ? edit.paragraph.block : edit.block;
    const own = inBlock(block);
    const written = own.find(isWritten);
    if (edit.kind === "remove") {
      if (own.length === 0) {
        throw new Error(`no paragraph "${block}" in sequence "${sequenceId}"`);
      }
      for (const item of own) remove(item);
      // What was hung on the paragraph itself goes with it, and on anything hung on that.
      for (const element of hungOnHooks(sequence, new Set([block]), project).elements) removeElement(element);
      continue;
    }
    if (edit.kind === "setText" && !written) {
      const first = own[0];
      if (!first) {
        throw new Error(`no paragraph "${block}" in sequence "${sequenceId}"`);
      }
      patches.push(insertBefore(graph, first.element, [draftMarkup(block, edit.text)]));
      continue;
    }
    if (!written) {
      throw new Error(`no written paragraph "${block}" in sequence "${sequenceId}"`);
    }
    // A matching paragraph title follows the script. Never rewrite custom
    // copy, ordinary graphics or a title a recording is replacing in this edit.
    if (written.kind === "draft" && !own.some(item => item.kind === "clip") &&
        (edit.kind === "setText" || (edit.paragraph.as === "draft" && !edit.paragraph.ranges?.length))) {
      const titles = own.filter(item => item.kind === "title");
      const title = titles.length === 1 ? sequence.storyline.find(item => item.element === titles[0]?.element) : undefined;
      if (title?.kind === "component" && title.name === TEXT_CARD_COMPONENT && !title.locked &&
          !removed.has(title.element) && title.props.text === written.text) {
        const text = edit.kind === "setText" ? edit.text : edit.paragraph.text;
        const quoted = title.element.attrs.find(attr => attr.name === "text")?.value.kind === "string";
        patches.push({ kind: "setAttribute", target: { sourceRange: title.element.range }, name: "text",
          value: quoted ? { kind: "string", value: text } : { kind: "literal", value: text } });
      }
    }
    patches.push(
      edit.kind === "setText"
        ? { kind: "setAttribute", target: { sourceRange: written.element.range }, name: "text", value: { kind: "literal", value: edit.text } }
        : { kind: "replaceText", range: written.element.range, text: storyMarkup(graph, sequence, edit.paragraph).join(`\n${indentOf(graph, written.element)}`) }
    );
  }

  for (const [element, lines] of after) patches.push(insertAfter(graph, element, lines));
  if (top.length > 0) {
    const first = sequence.storyline[0];
    patches.push(first ? insertBefore(graph, first.element, top) : fillStoryline(graph, sequence, top));
  }
  return patches;
}

/**
 * Patches that take a take's uncut clips off the storyline. A take placed whole is a
 * placeholder for its cut: once the story plays kept stretches of it, the whole take goes.
 */
export function uncutClipPatches(graph: ProjectGraph, sequenceId: string, assets: ReadonlySet<string>): SourcePatch[] {
  const project = resolveGraph(graph);
  const sequence = project.sequences.get(sequenceId);
  if (!sequence) {
    throw new Error(`unknown sequence "${sequenceId}"`);
  }
  const removed = new Set<VmlElement>();
  sequence.storyline.forEach((item, index) => {
    if (item.kind !== "clip" || !assets.has(item.ref) || item.range !== undefined || item.segment !== undefined || item.moment !== undefined) return;
    removed.add(item.element);
    // A transition joins the two items it sits between: without one of them it goes too.
    for (const beside of [sequence.storyline[index - 1], sequence.storyline[index + 1]]) {
      if (beside?.kind === "transition") removed.add(beside.element);
    }
    for (const element of laidOver(sequence, item.element, project)) removed.add(element);
  });
  return [...removed].map((element) => removeLine(graph, element));
}

type StoryClip = Extract<StoryItem, { kind: "clip" }>;

/** What a paragraph says as written: its heading or its draft, not what plays it. */
function isWritten(item: StoryItem): boolean {
  return item.kind === "heading" || item.kind === "draft";
}

/** A paragraph in the order of the story: its id, and for a recorded one the stretches it plays, in order. */
export interface StoryPlace {
  block: string;
  ranges?: StoryClipRange[];
}

/**
 * A story item with the storyline lines that travel with it, or a subcomp placement that tells
 * paragraphs, with its own. A line that is not part of the story travels with the story item it
 * sits beside: a gap with the one before it, anything else with the one after; what follows the
 * last item travels with that one.
 */
export type StoryChunk =
  | { kind: "item"; item: StoryItem; lines: TimelineItem[] }
  | { kind: "placement"; placement: Extract<TimelineItem, { kind: "sequence" }>; lines: TimelineItem[] };

/** A sequence's storyline as story chunks, in the order they are written. `tells` picks the subcomp placements that tell paragraphs. */
export function storyChunks(project: ResolvedProject, sequence: SequenceDefinition, tells: (placement: Extract<TimelineItem, { kind: "sequence" }>) => boolean = () => false): StoryChunk[] {
  const story = new Map(sequenceStoryItems(project, sequence).map((item) => [item.element, item]));
  const chunks: StoryChunk[] = [];
  let leading: TimelineItem[] = [];
  for (const item of sequence.storyline) {
    const own = story.get(item.element);
    const before = chunks.at(-1);
    if (own) {
      chunks.push({ kind: "item", item: own, lines: [...leading, item] });
      leading = [];
    } else if (item.kind === "sequence" && tells(item)) {
      chunks.push({ kind: "placement", placement: item, lines: [...leading, item] });
      leading = [];
    } else if (item.kind === "gap" && before) {
      before.lines.push(item);
    } else {
      leading.push(item);
    }
  }
  // What follows the last story item has nothing after it to travel with.
  chunks.at(-1)?.lines.push(...leading);
  return chunks;
}

/**
 * Where a story item of a paragraph goes among the paragraph's items: what was written first, then
 * the clips in the order the paragraph plays its stretches. A blade splits one stretch into several
 * clips, all in the same place.
 */
export function placeInParagraph(item: StoryItem, place: StoryPlace): number {
  if (item.kind !== "clip") return -1;
  const span = item.range === undefined ? undefined : spanOf(item.range);
  const at = span === undefined ? -1 : (place.ranges ?? []).findIndex((wanted) => wanted.asset === item.ref && span.start >= wanted.start && span.end <= wanted.end);
  return at < 0 ? Number.MAX_SAFE_INTEGER : at;
}

/**
 * The patch that puts a sequence's paragraphs, and each paragraph's clips, in this order.
 * The storyline is written again from its own lines, each kept as it is: a line that is not
 * part of the story travels with the story item it sits beside — a gap with the one before
 * it, anything else with the one after. Nothing is patched when the order already holds.
 */
export function storyOrderPatches(graph: ProjectGraph, sequenceId: string, order: StoryPlace[]): SourcePatch[] {
  const project = resolveGraph(graph);
  const sequence = project.sequences.get(sequenceId);
  if (!sequence) {
    throw new Error(`unknown sequence "${sequenceId}"`);
  }
  const chunks = storyChunks(project, sequence);
  if (chunks.length === 0) return [];
  const placed = new Set<StoryChunk>();
  const ordered: StoryChunk[] = [];
  for (const place of order) {
    const own = chunks.filter((chunk) => chunk.kind === "item" && chunk.item.block === place.block);
    if (own.length === 0) {
      throw new Error(`no paragraph "${place.block}" in sequence "${sequenceId}"`);
    }
    const where = (chunk: StoryChunk) => (chunk.kind === "item" ? placeInParagraph(chunk.item, place) : -1);
    for (const chunk of [...own].sort((left, right) => where(left) - where(right))) {
      placed.add(chunk);
      ordered.push(chunk);
    }
  }
  if (placed.size !== chunks.length) {
    throw new Error(`the order given for sequence "${sequenceId}" leaves paragraphs out`);
  }
  return storylinePatches(graph, sequence, keptTransitions(sequence, ordered.flatMap((chunk) => chunk.lines.map((item) => ({ item })))));
}

/** A line of a storyline written again: an item as written, or the item written anew as `text` (keeping what was written before it when `note`). */
export interface StorylineLine {
  item: TimelineItem;
  text?: string;
  note?: boolean;
}

/**
 * The patch that writes a sequence's storyline again as these lines, read from the same resolved
 * project as `sequence`, with the transitions it keeps already chosen (`keptTransitions`). What was
 * written between two lines (a comment, a blank line) goes with the line after it. Nothing is
 * patched when the lines are the storyline as it is.
 */
export function storylinePatches(graph: ProjectGraph, sequence: SequenceDefinition, lines: StorylineLine[]): SourcePatch[] {
  const first = sequence.storyline[0];
  const last = sequence.storyline.at(-1);
  if (!first || !last) return [];
  if (lines.length === sequence.storyline.length && lines.every((line, index) => line.text === undefined && line.item === sequence.storyline[index])) return [];

  const text = graph.documents.get(first.element.range.file)?.text ?? "";
  const indent = indentOf(graph, first.element);
  const before = new Map(
    sequence.storyline.map((item, index) => {
      const previous = sequence.storyline[index - 1];
      return [item, previous ? text.slice(previous.element.range.end.offset, item.element.range.start.offset) : ""] as const;
    })
  );
  const line = ({ item, text: written, note = true }: StorylineLine, index: number): string => {
    const between = note ? (before.get(item) ?? "") : "";
    const comment = between.trim();
    const blank = (between.match(/\n/g)?.length ?? 0) > 1 ? "\n" : "";
    const source = written ?? text.slice(item.element.range.start.offset, item.element.range.end.offset);
    const lead = index === 0 ? "" : `${blank}\n${indent}`;
    return comment === "" ? `${lead}${source}` : `${lead}${comment}\n${indent}${source}`;
  };
  return [
    {
      kind: "replaceText",
      range: { file: first.element.range.file, start: first.element.range.start, end: last.element.range.end },
      text: lines.map(line).join("")
    }
  ];
}

/** The lines with every transition left out whose two items, from the same resolved `sequence`, are no longer side by side as written. */
export function keptTransitions(sequence: SequenceDefinition, lines: StorylineLine[]): StorylineLine[] {
  const beside = new Map(sequence.storyline.map((item, index) => [item, [sequence.storyline[index - 1], sequence.storyline[index + 1]]] as const));
  return lines.filter((line, index) => {
    if (line.item.kind !== "transition") return true;
    const [previous, next] = beside.get(line.item) ?? [];
    const left = lines[index - 1];
    const right = lines[index + 1];
    return left?.text === undefined && right?.text === undefined && left?.item === previous && right?.item === next;
  });
}

function draftMarkup(block: string, text: string): string {
  return `<Draft block=${renderVmlAttributeValue({ kind: "string", value: block })} text=${renderVmlAttributeValue({ kind: "literal", value: text })} />`;
}

// A paragraph as the lines that hold it: a heading, or what was written and the clips that record it.
function storyMarkup(graph: ProjectGraph, sequence: SequenceDefinition, paragraph: StoryParagraph): string[] {
  if (paragraph.as === "heading") {
    const id = renderVmlAttributeValue({ kind: "string", value: paragraph.block });
    return [`<Heading block=${id} level={${paragraph.level ?? 1}} text=${renderVmlAttributeValue({ kind: "literal", value: paragraph.text })} />`];
  }
  const clips = (paragraph.ranges ?? []).map((range) => clipMarkup(graph, sequence, paragraph.block, range));
  // A recording with nothing written for it is its clips alone.
  return clips.length > 0 && paragraph.text === "" ? clips : [draftMarkup(paragraph.block, paragraph.text), ...clips];
}

/** How a kept stretch is written: seconds to the millisecond. */
function clipRangeText(range: { start: number; end: number }): string {
  return `${seconds(rational(range.start, 1000))}..${seconds(rational(range.end, 1000))}`;
}

function spanOf(range: string): { start: number; end: number } {
  const parsed = parseRange(range);
  return { start: Math.round(toNumber(parsed.start) * 1000), end: Math.round(toNumber(parsed.end) * 1000) };
}

function sameSpan(left: { start: number; end: number }, right: { start: number; end: number }): boolean {
  return left.start === right.start && left.end === right.end;
}

// What is laid over a clip: the connected items and the audio anchored on its hook — the id it
// is given, or the segment that cuts it.
// What hangs on a storyline item's anchors (its id, its moments, the segment it says), and on anything hung on that.
function laidOver(sequence: SequenceDefinition, element: VmlElement, project: ResolvedProject): VmlElement[] {
  const item = sequence.storyline.find((candidate) => candidate.element === element);
  return item ? hungOnHooks(sequence, new Set(storylineAnchors(sequence, item, project)), project).elements : [];
}

// What a clip looks like, as opposed to what it plays: carried over to a new clip of the same footage.
const LOOK_ATTRS = new Set(["class", "gain", "captions"]);
const LOOK_CHILDREN = new Set(["Transform", "Layout", "Style"]);

// A new clip of a paragraph. It takes its look from the nearest clip of the same footage
// on the storyline, so a take graded once stays graded as more of it is kept.
function clipMarkup(graph: ProjectGraph, sequence: SequenceDefinition, block: string, range: StoryClipRange): string {
  const sibling = nearestClip(sequence.storyline, range);
  const text = sibling ? (graph.documents.get(sibling.element.range.file)?.text ?? "") : "";
  const source = (node: { range: SourceRange }) => text.slice(node.range.start.offset, node.range.end.offset);
  const look = sibling ? sibling.element.attrs.filter((attr) => LOOK_ATTRS.has(attr.name)).map((attr) => ` ${source(attr)}`) : [];
  const children = sibling
    ? sibling.element.children.flatMap((child) => (child.kind === "element" && LOOK_CHILDREN.has(child.name) ? [source(child)] : []))
    : [];
  const open = `<Clip ref=${renderVmlAttributeValue({ kind: "string", value: range.asset })} range="${clipRangeText(range)}" block=${renderVmlAttributeValue({ kind: "string", value: block })}${look.join("")}`;
  return children.length > 0 ? `${open}>${children.join("")}</Clip>` : `${open} />`;
}

function nearestClip(storyline: readonly TimelineItem[], range: StoryClipRange): Extract<TimelineItem, { kind: "clip" }> | undefined {
  let nearest: { clip: Extract<TimelineItem, { kind: "clip" }>; distance: number } | undefined;
  for (const item of storyline) {
    if (item.kind !== "clip" || item.ref !== range.asset || item.range === undefined) continue;
    const span = spanOf(item.range);
    const distance = Math.max(0, span.start - range.end, range.start - span.end);
    if (!nearest || distance < nearest.distance) nearest = { clip: item, distance };
  }
  return nearest?.clip;
}

// The element new paragraphs are written after.
function anchorElement(sequence: SequenceDefinition, items: StoryItem[], after: StoryAnchor): VmlElement {
  if ("element" in after) {
    const anchor = sequence.storyline.find((item) => sameRange(item.element.range, after.element));
    if (!anchor) {
      throw new Error("the storyline item to write after is no longer there");
    }
    return anchor.element;
  }
  // A recorded paragraph's clips follow what was written for it: the new one goes after them
  // all, and after the gaps that trail them.
  const last = items.filter((item) => item.block === after.block).at(-1);
  if (!last) {
    throw new Error(`no paragraph "${after.block}" in sequence "${sequence.id}"`);
  }
  let at = sequence.storyline.findIndex((item) => item.element === last.element);
  while (sequence.storyline[at + 1]?.kind === "gap") at += 1;
  return sequence.storyline[at]?.element ?? last.element;
}

function insertAfter(graph: ProjectGraph, element: VmlElement, markup: string[]): SourcePatch {
  const end = element.range.end;
  const indent = indentOf(graph, element);
  return { kind: "replaceText", range: { file: element.range.file, start: end, end }, text: markup.map((line) => `\n${indent}${line}`).join("") };
}

function insertBefore(graph: ProjectGraph, element: VmlElement, markup: string[]): SourcePatch {
  const text = graph.documents.get(element.range.file)?.text ?? "";
  const start = element.range.start;
  const indent = indentOf(graph, element);
  const lineStart = text.lastIndexOf("\n", start.offset - 1) + 1;
  // On a line of its own, the new lines are written ahead of that line: the element may be taken out in the same change.
  if (lineStart > 0 && text.slice(lineStart, start.offset).trim() === "") {
    const at = { ...start, offset: lineStart - 1 };
    return { kind: "replaceText", range: { file: element.range.file, start: at, end: at }, text: markup.map((line) => `\n${indent}${line}`).join("") };
  }
  return { kind: "replaceText", range: { file: element.range.file, start, end: start }, text: markup.map((line) => `${line}\n${indent}`).join("") };
}

// The first lines of a storyline that holds nothing yet.
function fillStoryline(graph: ProjectGraph, sequence: SequenceDefinition, markup: string[]): SourcePatch {
  const storyline = sequence.element.children.find((child): child is VmlElement => child.kind === "element" && child.name === "Storyline");
  if (!storyline) {
    throw new Error(`sequence "${sequence.id}" has no storyline`);
  }
  const indent = indentOf(graph, storyline);
  return {
    kind: "replaceText",
    range: storyline.range,
    text: `<Storyline>${markup.map((line) => `\n${indent}  ${line}`).join("")}\n${indent}</Storyline>`
  };
}

// Takes an element out together with the line it stood alone on.
export function removeLine(graph: ProjectGraph, element: VmlElement): SourcePatch {
  const text = graph.documents.get(element.range.file)?.text ?? "";
  const start = element.range.start;
  const lineStart = text.lastIndexOf("\n", start.offset - 1) + 1;
  const alone = lineStart > 0 && text.slice(lineStart, start.offset).trim() === "";
  return {
    kind: "replaceText",
    range: { file: element.range.file, start: alone ? { ...start, offset: lineStart - 1 } : start, end: element.range.end },
    text: ""
  };
}

function indentOf(graph: ProjectGraph, element: VmlElement): string {
  const text = graph.documents.get(element.range.file)?.text ?? "";
  const lineStart = text.lastIndexOf("\n", element.range.start.offset - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart, element.range.start.offset))?.[0] ?? "";
}

