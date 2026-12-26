import { resolveGraph } from "./model.js";
import { narrativeOf, narrativeOwner, narrativeParagraphItems } from "./narrative.js";
import { storyEditPatches, storyOrderPatches, type ClipSpanLookup, type StoryClipRange, type StoryEdit, type StoryPlace } from "./story.js";
import { windowedOrderPatches } from "./story-windows.js";
import { projectStory, tellsStory, type Story, type StoryRange } from "./story-projection.js";
import { cmp } from "./rational.js";
import { timeMapBounds } from "./time-map.js";
import type { CompiledPlan, HostFacts, PlanOperation, ProjectGraph, SourcePatch } from "./types.js";

/**
 * Story edits made on what a sequence says, written where each paragraph is said: the sequence's
 * own paragraphs in its own file, a subcomp's in the subcomp's. A paragraph a parent trims is
 * edited as the parent shows it: the stretches the trim hides stay in the subcomp as they were.
 * How a subcomp's placement keeps its trim around an edit that changes the subcomp's length is
 * the workspace's to settle once the edit is written.
 */
export function narrativeStoryEditPatches(graph: ProjectGraph, plan: Pick<CompiledPlan, "sequences">, sequenceId: string, edits: StoryEdit[], spanOfSegmentClip?: ClipSpanLookup): SourcePatch[] {
  const owners = paragraphOwners(plan, sequenceId);
  const byFile = resolveGraph(graph).sequenceByPath;
  // A story is read only for a subcomp's recording shown through a trim, and once per sequence.
  const stories = new Map<string, Story>();
  const story = (id: string): Story => {
    const known = stories.get(id);
    if (known) return known;
    const read = projectStory(narrativeOf(plan, id), []);
    stories.set(id, read);
    return read;
  };
  // A paragraph written after the last one a trimmed placement shows, where the trim hides what follows
  // in the subcomp, is written after the placement in this sequence, so it plays.
  let trimmedEnds: Map<string, PlanOperation> | undefined;
  const placedAfter = (block: string): PlanOperation | undefined => (trimmedEnds ??= lastShown(plan, sequenceId, story(sequenceId))).get(block);
  const byOwner = new Map<string, StoryEdit[]>();
  for (const made of edits) {
    const after = made.kind === "insert" && made.after !== undefined && !("element" in made.after) && owners.get(made.after.block) !== sequenceId ? placedAfter(made.after.block) : undefined;
    const edit: StoryEdit = after && made.kind === "insert" ? { ...made, after: { element: after.sourceMap } } : made;
    const owner = ownerOf(edit, owners, byFile) ?? sequenceId;
    const written = edit.kind === "setRanges" && owner !== sequenceId ? { ...edit, ranges: keepingHidden(edit.block, edit.ranges, story(sequenceId), story(owner)) } : edit;
    const own = byOwner.get(owner);
    if (own) own.push(written);
    else byOwner.set(owner, [written]);
  }
  return [...byOwner].flatMap(([owner, own]) => storyEditPatches(graph, owner, own, spanOfSegmentClip));
}

/**
 * The order a sequence's narrative is given, written into the sequence: its own paragraphs move
 * as they always have, each comp that says part of it is put in the order its paragraphs are asked
 * for, and every other placement of those comps moves to what it showed. A subcomp whose paragraphs the order interleaves with others shows in several windows
 * onto it (`windowedOrderPatches`); an order that cannot be written that way is refused with a
 * `StoryOrderRefusal`.
 */
export function narrativeOrderPatches(graph: ProjectGraph, plan: Pick<CompiledPlan, "sequences" | "profile">, sequenceId: string, order: StoryPlace[], facts: HostFacts): SourcePatch[] {
  const told = narrativeOf(plan, sequenceId);
  // The order the story already has changes nothing.
  if (sameOrder(projectStory(told, []), order)) return [];
  // A sequence that tells no subcomp's narrative, and that nothing places, orders its own paragraphs
  // as it always has; a placed one moves its placements to what they showed.
  const placed = plan.sequences.some((sequence) => sequence.operations.some((operation) => operation.refSequenceId === sequenceId));
  if (!placed && told === plan.sequences.find((sequence) => sequence.id === sequenceId)) return storyOrderPatches(graph, sequenceId, order);
  return windowedOrderPatches(graph, plan, sequenceId, order, facts);
}

// Whether an order is the one a story already tells: the same paragraphs, each playing the same stretches.
function sameOrder(story: Story, order: StoryPlace[]): boolean {
  return (
    story.blocks.length === order.length &&
    story.blocks.every((block, index) => {
      const place = order[index];
      const told = block.kind === "paragraph" ? block.ranges : [];
      const asked = place?.ranges ?? [];
      return place?.block === block.id && told.length === asked.length && told.every((range, at) => range.asset === asked[at]?.asset && range.start === asked[at]?.start && range.end === asked[at]?.end);
    })
  );
}

// The last paragraph each trimmed placement shows, where its trim hides the rest of its subcomp.
function lastShown(plan: Pick<CompiledPlan, "sequences">, sequenceId: string, story: Story): Map<string, PlanOperation> {
  // A paragraph two placements show in turn ends in the later one.
  const told = narrativeOf(plan, sequenceId);
  const finalPlacement = new Map<string, PlanOperation>();
  for (const operation of [...told.operations].filter(tellsStory).sort((left, right) => cmp(left.start, right.start))) {
    const placement = operation.block !== undefined ? narrativeOwner(plan, sequenceId, operation).placement : undefined;
    if (operation.block !== undefined && placement) finalPlacement.set(operation.block, placement);
  }
  const placementOf = paragraphPlacements(plan, sequenceId);
  const last = new Map<PlanOperation, string>();
  for (const block of story.blocks) {
    const placement = finalPlacement.get(block.id) ?? placementOf.get(block.id);
    if (placement) last.set(placement, block.id);
  }
  const ends = new Map<string, PlanOperation>();
  for (const [placement, block] of last) {
    const child = plan.sequences.find((sequence) => sequence.id === placement.refSequenceId);
    if (child && placement.timeMap && cmp(timeMapBounds(placement.timeMap).end, child.duration) < 0) ends.set(block, placement);
  }
  return ends;
}

// The subcomp placement on a sequence's storyline that tells each paragraph a subcomp says.
function paragraphPlacements(plan: Pick<CompiledPlan, "sequences">, sequenceId: string): Map<string, PlanOperation> {
  const placements = new Map<string, PlanOperation>();
  for (const { block, placement } of narrativeParagraphItems(plan, sequenceId)) if (placement && !placements.has(block)) placements.set(block, placement);
  return placements;
}

// The sequence that says each paragraph of a sequence's narrative.
function paragraphOwners(plan: Pick<CompiledPlan, "sequences">, sequenceId: string): Map<string, string> {
  const owners = new Map<string, string>();
  for (const { block, sequenceId: owner } of narrativeParagraphItems(plan, sequenceId)) if (!owners.has(block)) owners.set(block, owner);
  return owners;
}

// The sequence an edit writes to: where its paragraph is said, or where the item it follows is written.
function ownerOf(edit: StoryEdit, owners: Map<string, string>, byFile: ReadonlyMap<string, { id: string }>): string | undefined {
  if (edit.kind !== "insert") return owners.get(edit.kind === "rewrite" ? edit.paragraph.block : edit.block);
  if (edit.after === undefined) return undefined;
  return "element" in edit.after ? byFile.get(edit.after.element.file)?.id : owners.get(edit.after.block);
}

// A paragraph's new stretches as the parent shows them, with what the parent's trim hides of its
// recording kept on either side.
function keepingHidden(block: string, ranges: StoryClipRange[], shown: Story, whole: Story): StoryClipRange[] {
  const visible = recorded(shown, block);
  const full = recorded(whole, block);
  const first = visible[0];
  const last = visible.at(-1);
  if (!first || !last) return ranges;
  const head = full.findIndex((range) => range.asset === first.asset && range.start <= first.start && first.start < range.end);
  const tail = full.findIndex((range) => range.asset === last.asset && range.start < last.end && last.end <= range.end);
  if (head < 0 || tail < 0) return ranges;
  const before = [...full.slice(0, head), ...(full[head]!.start < first.start ? [{ ...full[head]!, end: first.start }] : [])];
  const after = [...(last.end < full[tail]!.end ? [{ ...full[tail]!, start: last.end }] : []), ...full.slice(tail + 1)];
  return [...before, ...ranges, ...after].map(({ asset, start, end }) => ({ asset, start, end }));
}

function recorded(story: Story, block: string): StoryRange[] {
  const paragraph = story.blocks.find((candidate) => candidate.id === block);
  return paragraph?.kind === "paragraph" ? paragraph.ranges : [];
}
