import { stableHash } from "./hash.js";
import { writtenOrder } from "./written-order.js";
import { toNumber } from "./rational.js";
import type { CompiledSequence, PlanOperation, Rational, StoryMarker } from "./types.js";

/** A stretch of a recording a paragraph keeps: the asset it plays, the clip Slate knows it as, and source milliseconds. */
export interface StoryRange {
  asset: string;
  clip?: string;
  start: number;
  end: number;
}

/**
 * One block of the story. A heading, or a paragraph: what was written for it and the
 * stretches of footage that record it. A paragraph with no ranges is still a draft.
 */
export type StoryBlock =
  | { id: string; kind: "heading"; level: number; text: string }
  | { id: string; kind: "paragraph"; text: string; ranges: StoryRange[] };

export interface Story {
  blocks: StoryBlock[];
}

/**
 * The story a compiled sequence tells, in playing order: what the script and the cut share.
 * Everything that is only presentation — grades, transforms, speed, b-roll, gaps, titles,
 * where a clip was bladed without moving its words — is left out, so two edits that differ
 * only in presentation project to the same story.
 */
export function projectStory(sequence: CompiledSequence, assets: ReadonlyArray<{ id: string; slate?: string }>): Story {
  const slate = new Map(assets.map((asset) => [asset.id, asset.slate]));
  const written = new Map(sequence.markers.flatMap((marker) => (marker.kind === "draft" && marker.block !== undefined ? [[marker.block, marker.text] as const] : [])));
  const recorded = new Set(sequence.operations.filter(isStoryClipOperation).map((operation) => operation.block));

  type Placed = { at: Rational; item: StoryMarker | PlanOperation; block: StoryBlock };
  const placed: Placed[] = [];
  for (const marker of sequence.markers) {
    const id = requireBlock(marker.block, marker.kind);
    if (marker.kind === "heading") {
      placed.push({ at: marker.at, item: marker, block: { id, kind: "heading", level: marker.level ?? 1, text: marker.text } });
    } else if (!recorded.has(id)) {
      placed.push({ at: marker.at, item: marker, block: { id, kind: "paragraph", text: marker.text, ranges: [] } });
    }
  }
  for (const operation of sequence.operations) {
    if (operation.track !== "storyline") continue;
    if (operation.kind === "draft") {
      placed.push({ at: operation.start, item: operation, block: { id: requireBlock(operation.block, "draft"), kind: "paragraph", text: operation.text ?? "", ranges: [] } });
    } else if (isStoryClipOperation(operation)) {
      const id = requireBlock(operation.block, "clip");
      const clip = slate.get(operation.source.assetId);
      placed.push({
        at: operation.start,
        item: operation,
        block: {
          id,
          kind: "paragraph",
          text: written.get(id) ?? "",
          ranges: [{ asset: operation.source.assetId, ...(clip !== undefined ? { clip } : {}), start: milliseconds(operation.source.range.start), end: milliseconds(operation.source.range.end) }]
        }
      });
    }
  }

  // Items that share an instant (a heading and the clip after it) keep the order they are written in.
  placed.sort((left, right) => toNumber(left.at) - toNumber(right.at) || writtenOrder(sequence, left.item, right.item));

  const blocks: StoryBlock[] = [];
  for (const { block } of placed) {
    const previous = blocks.at(-1);
    if (block.kind === "paragraph" && previous?.kind === "paragraph" && previous.id === block.id) {
      for (const range of block.ranges) keep(previous.ranges, range);
    } else {
      blocks.push(block);
    }
  }
  return { blocks };
}

// A blade through a clip leaves two clips that play the same stretch: one range.
function keep(ranges: StoryRange[], range: StoryRange): void {
  const last = ranges.at(-1);
  if (last && last.asset === range.asset && last.end === range.start) last.end = range.end;
  else ranges.push({ ...range });
}

/** Stretches of footage as a story holds them: two that meet on the same footage are one. */
export function joinStoryRanges(ranges: readonly StoryRange[]): StoryRange[] {
  const joined: StoryRange[] = [];
  for (const range of ranges) keep(joined, range);
  return joined;
}

/** Changes exactly when the story does: the identity of what the script and the cut share. */
export function storyKey(story: Story): string {
  return stableHash(story);
}

export type StoryClip = PlanOperation & { source: { assetId: string; file: string; range: NonNullable<NonNullable<PlanOperation["source"]>["range"]> } };

/**
 * Whether a compiled operation is a clip that tells part of the story: it plays a cut of a
 * take that has words, heard. A whole asset placed uncut, or a muted clip, is presentation.
 */
export function isStoryClipOperation(operation: PlanOperation): operation is StoryClip {
  return (
    operation.kind === "clip" &&
    operation.track === "storyline" &&
    operation.transcript !== undefined &&
    operation.source?.range !== undefined &&
    // A synced clip is heard from its recording, which its picture names in `sound`.
    (operation.media?.audio !== undefined || operation.sound !== undefined)
  );
}

/** Whether a compiled operation is an item of the story: a draft still to be recorded on the storyline, or a clip that tells part of it. */
export function tellsStory(operation: PlanOperation): boolean {
  return (operation.kind === "draft" && operation.track === "storyline") || isStoryClipOperation(operation);
}

function requireBlock(block: string | undefined, kind: string): string {
  if (block === undefined) {
    throw new Error(`A story ${kind} has no paragraph id yet; the story is projected after its paragraphs are assigned.`);
  }
  return block;
}

function milliseconds(value: Rational): number {
  return Math.round(toNumber(value) * 1000);
}
