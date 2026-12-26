import { toFrames } from "./rational.js";
import type { CompiledPlan, EditableCapabilities, EditorItem, EditorTimeline, RenderTrack } from "./types.js";

export interface EditorTimelineOptions {
  sequenceId?: string;
}

export function toEditorTimeline(plan: CompiledPlan, options: EditorTimelineOptions = {}): EditorTimeline {
  const sequenceId = options.sequenceId ?? plan.root;
  const sequence = sequenceId ? plan.sequences.find((candidate) => candidate.id === sequenceId) : undefined;
  if (!sequence || !sequenceId) {
    throw new Error(`Unknown sequence "${sequenceId ?? ""}".`);
  }

  const profile = sequence.profile ?? plan.profile;
  const tracks: RenderTrack[] = sequence.tracks.map((track) => ({ ...track, zIndex: zIndexForTrack(track.id) })).sort((left, right) => left.zIndex - right.zIndex || left.id.localeCompare(right.id));
  const items: EditorItem[] = sequence.operations.map((operation) => ({
    ...(operation.uid !== undefined ? { uid: operation.uid } : {}),
    id: operation.id,
    kind: operation.kind,
    startFrame: toFrames(operation.start, profile),
    durationFrames: Math.max(1, toFrames(operation.duration, profile)),
    trackId: operation.trackId ?? defaultTrackId(operation.kind),
    lane: operation.lane,
    ...(operation.source?.range !== undefined ? { sourceRange: operation.source.range } : {}),
    origin: operation.origin,
    editable: editableCapabilities(operation.kind, operation.locked === true)
  }));

  return {
    version: "vml/editor-timeline@3",
    sequenceId,
    durationFrames: Math.max(1, toFrames(sequence.duration, profile)),
    tracks,
    items,
    diagnostics: []
  };
}

export function editableCapabilities(kind: EditorItem["kind"], locked: boolean): EditableCapabilities {
  const visual = kind === "clip" || kind === "image" || kind === "title" || kind === "text" || kind === "shape" || kind === "group" || kind === "component";
  // A subcomp is placed, blended and animated as one picture; its layout and style belong to what is inside it.
  const picture = visual || kind === "sequence";
  // What takes pixel effects. An adjustment draws nothing itself: it grades what is beneath it.
  const graded = kind === "clip" || kind === "image" || kind === "sequence" || kind === "adjustment";
  const text = kind === "title" || kind === "text";
  return {
    transform: picture && !locked,
    layout: visual && !locked,
    style: visual && !locked,
    typography: text && !locked,
    timing: kind !== "marker" && !locked,
    trim: (graded || kind === "audio") && !locked,
    keyframes: (picture || graded) && !locked,
    text: text && !locked,
    motion: visual && !locked,
    grade: graded && !locked,
    composite: picture && !locked
  };
}

function defaultTrackId(kind: EditorItem["kind"]): string {
  if (kind === "audio") return "audio";
  if (kind === "title" || kind === "text" || kind === "shape" || kind === "component") return "graphics";
  return "storyline";
}

function zIndexForTrack(trackId: string): number {
  if (trackId === "audio") return 0;
  if (trackId === "music") return 1;
  if (trackId === "storyline") return 10;
  if (trackId === "v2") return 20;
  if (trackId === "graphics") return 30;
  if (trackId === "captions") return 40;
  return 20 + stableTrackOffset(trackId);
}

function stableTrackOffset(trackId: string): number {
  let value = 0;
  for (const char of trackId) value += char.charCodeAt(0);
  return value % 10;
}
