import type { Story, StoryBlock, StoryRange } from "./story-projection.js";
import type { StoryEdit, StoryParagraph, StoryPlace } from "./story.js";

/**
 * Two versions of a story that both started from `base`, as one. Each block is merged field
 * by field — its kind, its words, the footage it plays — and where both sides changed the
 * same field, `local` wins. A block one side removed stays removed unless the other side
 * changed it. The order is the remote one unless the local order moved, with each side's new
 * blocks placed after the block they follow there.
 */
export function mergeStory(base: Story, local: Story, remote: Story): Story {
  const inBase = byId(base);
  const inLocal = byId(local);
  const inRemote = byId(remote);

  const merged = new Map<string, StoryBlock>();
  for (const id of new Set([...inLocal.keys(), ...inRemote.keys()])) {
    const before = inBase.get(id);
    const mine = inLocal.get(id);
    const theirs = inRemote.get(id);
    if (mine && theirs) {
      merged.set(id, mergeBlock(before, mine, theirs));
    } else if (mine) {
      // Removed remotely: gone, unless it was changed here since.
      if (!before || !sameBlock(before, mine)) merged.set(id, mine);
    } else if (theirs) {
      // Removed here: gone, unless it was changed there since.
      if (!before || !sameBlock(before, theirs)) merged.set(id, theirs);
    }
  }

  const common = (story: Story) => story.blocks.map((block) => block.id).filter((id) => inBase.has(id) && inLocal.has(id) && merged.has(id));
  const localMoved = common(local).join("\n") !== common(base).join("\n");
  const [primary, secondary] = localMoved ? [local, remote] : [remote, local];

  const order = primary.blocks.map((block) => block.id).filter((id) => merged.has(id));
  const placed = new Set(order);
  let follows: string | undefined;
  for (const block of secondary.blocks) {
    if (placed.has(block.id)) {
      follows = block.id;
    } else if (merged.has(block.id)) {
      order.splice(follows === undefined ? 0 : order.indexOf(follows) + 1, 0, block.id);
      placed.add(block.id);
      follows = block.id;
    }
  }

  return { blocks: order.flatMap((id) => merged.get(id) ?? []) };
}

/**
 * A checkout and a script that meet for the first time, as one story. The script says what
 * the story is — its blocks, their order, their words. The checkout says what was cut: a
 * paragraph it records keeps the footage it plays here. What only the checkout has comes
 * first, in its own order.
 */
export function adoptStory(local: Story, remote: Story): Story {
  const inLocal = byId(local);
  const inRemote = byId(remote);
  return {
    blocks: [
      ...local.blocks.filter((block) => !inRemote.has(block.id)),
      ...remote.blocks.map((block): StoryBlock => {
        const mine = inLocal.get(block.id);
        return block.kind === "paragraph" && mine?.kind === "paragraph" && mine.ranges.length > 0 ? { ...block, ranges: mine.ranges } : block;
      })
    ]
  };
}

/**
 * Which of a checkout's recorded paragraphs are paragraphs the script already has: each one
 * that plays footage a script paragraph plays is that paragraph — the one it shares the most
 * footage with. Answers the script's id for each such checkout paragraph.
 */
export function adoptedParagraphs(local: Story, remote: Story): Record<string, string> {
  const known = byId(remote);
  const adopted: Record<string, string> = {};
  for (const block of local.blocks) {
    if (block.kind !== "paragraph" || block.ranges.length === 0 || known.has(block.id)) continue;
    let best: { id: string; shared: number } | undefined;
    for (const candidate of remote.blocks) {
      if (candidate.kind !== "paragraph") continue;
      const shared = sharedFootage(block.ranges, candidate.ranges);
      if (shared > 0 && (!best || shared > best.shared)) best = { id: candidate.id, shared };
    }
    if (best) adopted[block.id] = best.id;
  }
  return adopted;
}

function sharedFootage(left: readonly StoryRange[], right: readonly StoryRange[]): number {
  let shared = 0;
  for (const mine of left) {
    for (const theirs of right) {
      if ((mine.clip ?? mine.asset) !== (theirs.clip ?? theirs.asset)) continue;
      shared += Math.max(0, Math.min(mine.end, theirs.end) - Math.max(mine.start, theirs.start));
    }
  }
  return shared;
}

function mergeBlock(base: StoryBlock | undefined, local: StoryBlock, remote: StoryBlock): StoryBlock {
  const pick = <Value>(before: Value | undefined, mine: Value, theirs: Value, same: (left: Value, right: Value) => boolean): Value =>
    before !== undefined && same(before, mine) ? theirs : mine;

  if (local.kind === "heading" && remote.kind === "heading") {
    const before = base?.kind === "heading" ? base : undefined;
    return {
      id: local.id,
      kind: "heading",
      level: pick(before?.level, local.level, remote.level, Object.is),
      text: pick(before?.text, local.text, remote.text, Object.is)
    };
  }
  if (local.kind === "paragraph" && remote.kind === "paragraph") {
    const before = base?.kind === "paragraph" ? base : undefined;
    return {
      id: local.id,
      kind: "paragraph",
      text: pick(before?.text, local.text, remote.text, Object.is),
      ranges: pick(before?.ranges, local.ranges, remote.ranges, sameRanges)
    };
  }
  // One side made it a heading, the other kept a paragraph: the side that changed its kind
  // has it. What it says is still merged on its own.
  const kind = base && base.kind === local.kind ? remote : local;
  return { ...kind, text: pick(base?.text, local.text, remote.text, Object.is) };
}

/**
 * What it takes to make a checkout that tells `current` tell `target`: the edits to its
 * paragraphs, and the order they then play in.
 */
export function storyEditsToward(current: Story, target: Story): { edits: StoryEdit[]; order: StoryPlace[] } {
  const now = byId(current);
  const wanted = byId(target);
  const edits: StoryEdit[] = [];

  for (const block of current.blocks) {
    const next = wanted.get(block.id);
    // A block that changes kind is taken out and written again: a heading has no footage to keep.
    if (!next || next.kind !== block.kind) edits.push({ kind: "remove", block: block.id });
  }

  let anchor: string | undefined;
  let writing: StoryParagraph[] = [];
  const insert = () => {
    if (writing.length > 0) edits.push({ kind: "insert", paragraphs: writing, ...(anchor !== undefined ? { after: { block: anchor } } : {}) });
    writing = [];
  };
  for (const block of target.blocks) {
    const before = now.get(block.id);
    if (!before || before.kind !== block.kind) {
      writing.push(paragraphOf(block));
      continue;
    }
    insert();
    anchor = block.id;
    if (block.kind === "heading" && before.kind === "heading") {
      if (block.level !== before.level || block.text !== before.text) edits.push({ kind: "rewrite", paragraph: paragraphOf(block) });
    } else if (block.kind === "paragraph" && before.kind === "paragraph") {
      if (block.text !== before.text) edits.push({ kind: "setText", block: block.id, text: block.text });
      if (!sameRanges(block.ranges, before.ranges)) edits.push({ kind: "setRanges", block: block.id, ranges: block.ranges.map(clipRange) });
    }
  }
  insert();

  return {
    edits,
    order: target.blocks.map((block) => (block.kind === "paragraph" ? { block: block.id, ranges: block.ranges.map(clipRange) } : { block: block.id }))
  };
}

function paragraphOf(block: StoryBlock): StoryParagraph {
  return block.kind === "heading"
    ? { block: block.id, as: "heading", level: block.level, text: block.text }
    : { block: block.id, as: "draft", text: block.text, ranges: block.ranges.map(clipRange) };
}

function clipRange(range: StoryRange): { asset: string; start: number; end: number } {
  return { asset: range.asset, start: range.start, end: range.end };
}

function byId(story: Story): Map<string, StoryBlock> {
  return new Map(story.blocks.map((block) => [block.id, block]));
}

function sameBlock(left: StoryBlock, right: StoryBlock): boolean {
  if (left.kind === "heading" && right.kind === "heading") return left.level === right.level && left.text === right.text;
  if (left.kind === "paragraph" && right.kind === "paragraph") return left.text === right.text && sameRanges(left.ranges, right.ranges);
  return false;
}

function sameRanges(left: readonly StoryRange[], right: readonly StoryRange[]): boolean {
  return (
    left.length === right.length &&
    left.every((range, index) => {
      const other = right[index];
      return other !== undefined && range.asset === other.asset && range.start === other.start && range.end === other.end;
    })
  );
}
