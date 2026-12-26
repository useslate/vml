import { renderVmlAttributeValue } from "./formatter.js";
import { seconds } from "./rational.js";
import { hungExtents, isStorylineOperation, playedBlocks, resolveGraph, type ResolvedProject, type SequenceDefinition, type TimelineItem } from "./model.js";
import { parseDocument } from "./parser.js";
import { materializedReplaceText, materializeTranscriptLines } from "./transcript-materialize.js";
import { COLOR_PARAMETER_NAMES, COLOR_PARAMETERS } from "./color-grade.js";
import { childEdits, effectMarkup, holdsNotes, keysEdit, voiceMarkup, type MarkupGroup } from "./effects-markup.js";
import type {
  AttributeValue,
  ColorGrade,
  Diagnostic,
  Keyframe,
  PatchResult,
  PatchTarget,
  ProjectGraph,
  SetVoicePatch,
  SourcePatch,
  SourceRange,
  VmlDocument,
  VmlElement,
  VmlNode
} from "./types.js";

interface PendingPatch {
  file: string;
  start: number;
  end: number;
  text: string;
}

interface SourceEdit extends PendingPatch {
  patchIndex: number;
  kind: SourcePatch["kind"] | "injectUid";
  injected: boolean;
  injectedUidKey?: string;
  injectedUid?: string;
}

interface ElementTarget {
  document: VmlDocument;
  element: VmlElement;
}

interface OperationElementTarget {
  element: VmlElement;
  shorthand?: {
    segmentId: string;
  };
}

interface PatchPlan {
  edits: SourceEdit[];
  target?: ElementTarget;
  patch: SourcePatch;
}

interface ApplySourcePatchOptions {
  injectUids?: boolean;
}

export function applySourcePatch(graph: ProjectGraph, patch: SourcePatch, options?: ApplySourcePatchOptions): PatchResult {
  return applySourcePatches(graph, [patch], options);
}

export function applySourcePatches(graph: ProjectGraph, patches: SourcePatch[], options: ApplySourcePatchOptions = {}): PatchResult {
  const materialized = materializeShorthandTargets(graph, patches);
  const opened = openSharedSelfClosingTargets(materialized.graph, materialized.patches);
  // An opened tag is written only with the edits that land in its file.
  const result = applyPatchesToGraph(opened.graph, opened.patches, options);
  return { ...result, files: { ...materialized.files, ...result.files } };
}

// A self-closing element takes its first child by being rewritten whole, and no other edit to it
// can share that rewrite. Where one batch writes such an element more than once, or a transform
// brings its keyframes along, spell its closing tag out first, so each child is inserted on its
// own. The other patches' offsets in that file move with the text.
function openSharedSelfClosingTargets(graph: ProjectGraph, patches: SourcePatch[]): { graph: ProjectGraph; patches: SourcePatch[] } {
  if (!patches.some(addsChild) || (patches.length === 1 && !(patches[0]?.kind === "setTransform" && patches[0].animations?.length))) return { graph, patches };

  // Index the original coordinates once. A shared uid still uses the ordinary
  // resolver, which disambiguates a transcript segment from its timeline clip.
  const byUid = new Map<string, VmlElement | null>();
  const byRange = new Map<string, VmlElement>();
  for (const element of allGraphElements(graph)) {
    const uid = patchUid(element);
    if (uid) byUid.set(uid, byUid.has(uid) ? null : element);
    if (element.selfClosing) byRange.set(elementDescriptor(element), element);
  }
  const writes = new Set<VmlElement>();
  const children = new Set<VmlElement>();
  const files = new Map<string, Set<VmlElement>>();
  for (const patch of patches) {
    const target = patchTargetOf(patch);
    const uid = ((patch.kind === "setTransform" || patch.kind === "setTypography" || patch.kind === "setKeyframes") ? patch.uid : undefined) ?? target?.uid;
    const range = target && "sourceRange" in target ? target.sourceRange : undefined;
    const match = uid !== undefined ? byUid.get(uid) : range && byRange.get(rangeDescriptor(range));
    const element = match === null ? patchElement(graph, patch)?.element : match;
    if (!element?.selfClosing) continue;
    if (addsChild(patch)) children.add(element);
    if (children.has(element) && (writes.has(element) || (patch.kind === "setTransform" && patch.animations?.length))) {
      const file = element.range.file;
      const opening = files.get(file) ?? new Set<VmlElement>();
      opening.add(element);
      files.set(file, opening);
    }
    writes.add(element);
  }

  const documents = new Map(graph.documents);
  let pending = patches;
  for (const [file, opening] of files) {
    const document = documents.get(file)!;
    const shifts: Array<{ end: number; delta: number }> = [];
    const parts: string[] = [];
    let cursor = 0, delta = 0;
    for (const element of [...opening].sort((a, b) => a.range.start.offset - b.range.start.offset)) {
      const start = element.range.start.offset, end = element.range.end.offset;
      const tag = document.text.slice(start, end).replace(/\s*\/>$/, ">") + `</${element.name}>`;
      parts.push(document.text.slice(cursor, start), tag);
      cursor = end;
      delta += tag.length - (end - start);
      shifts.push({ end, delta });
    }
    parts.push(document.text.slice(cursor));
    documents.set(file, reparsed(document, parts.join("")));
    const offset = (value: number) => {
      let low = 0, high = shifts.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (shifts[mid]!.end <= value) low = mid + 1;
        else high = mid;
      }
      return value + (shifts[low - 1]?.delta ?? 0);
    };
    pending = pending.map((patch) => shiftPatch(patch, file, offset));
  }
  return { graph: { ...graph, documents }, patches: pending };
}

function addsChild(patch: SourcePatch): boolean {
  return patch.kind === "setTransform" || patch.kind === "setLayout" || patch.kind === "setStyle" || patch.kind === "setTypography" || (patch.kind === "setBackdrop" && patch.backdrop !== null) ||
    (patch.kind === "setColor" && patch.color !== null && COLOR_PARAMETER_NAMES.some((name) => patch.color?.[name] !== undefined && patch.color[name] !== COLOR_PARAMETERS[name].neutral)) ||
    (patch.kind === "setSound" && patch.sound !== null) || (patch.kind === "setEffects" && patch.effects.length > 0) || (patch.kind === "setVoice" && Object.values(patch.voice).some((processor) => processor)) || (patch.kind === "setKeyframes" && patch.keys.length > 0);
}

function patchElement(graph: ProjectGraph, patch: SourcePatch): ElementTarget | undefined {
  if ((patch.kind === "setTransform" || patch.kind === "setTypography" || patch.kind === "setKeyframes") && patch.uid !== undefined) return findElementByPatchUid(graph, patch.uid);
  const target = patchTargetOf(patch);
  return target ? findElementByTarget(graph, target) : undefined;
}

// A segment clip expanded from `<Transcript ref>` has no element of its own: its uid names a
// segment and its range is the shorthand. Spell each targeted shorthand out as one
// `<Clip segment>` per segment first, so every patch kind finds its clip by uid. The other
// patches' offsets in that file move with the text.
function materializeShorthandTargets(graph: ProjectGraph, patches: SourcePatch[]): { graph: ProjectGraph; patches: SourcePatch[]; files: Record<string, string> } {
  let current = graph;
  let pending = patches;
  const files: Record<string, string> = {};
  for (let index = 0; index < pending.length; index += 1) {
    const target = patchTargetOf(pending[index]!);
    if (!target || !("sourceRange" in target) || target.uid === undefined || elementsByPatchUid(current, target.uid, isTimelineElement).length > 0) continue;
    const shorthand = findElementByRange(current, target.sourceRange);
    if (shorthand?.element.name !== "Transcript") continue;
    const lines = materializeTranscriptLines(resolveGraph(current), shorthand.element).lines;
    const replacement = materializedReplaceText(current, shorthand.element, lines);
    const { path: file, text: before } = shorthand.document;
    const text = `${before.slice(0, replacement.range.start.offset)}${replacement.text}${before.slice(replacement.range.end.offset)}`;
    files[file] = text;
    current = { ...current, documents: new Map(current.documents).set(file, reparsed(shorthand.document, text)) };
    pending = pending.map((patch) => shiftPatch(patch, file, (value) => value >= replacement.range.end.offset ? value + text.length - before.length : value));
  }
  return { graph: current, patches: pending, files };
}

/**
 * The project as these files now read (the `files` of a patch result): each one parsed again, its
 * imports and transcripts keeping the paths they were loaded with. Nothing is read from disk.
 */
export function patchedGraph(graph: ProjectGraph, files: Readonly<Record<string, string>>): ProjectGraph {
  const documents = new Map(graph.documents);
  for (const [file, text] of Object.entries(files)) {
    const document = documents.get(file);
    if (document) documents.set(file, reparsed(document, text));
  }
  return { ...graph, documents };
}

// A `<Segment>` shares its uid with the `<Clip segment>` line that plays it; the clip is the
// occurrence on the timeline.
function isTimelineElement(document: VmlDocument): boolean {
  return document.kind !== "transcript";
}

// The loader resolves import and transcript paths in place. Spelling out a shorthand changes
// neither, so the reparsed document keeps the loaded ones.
function reparsed(document: VmlDocument, text: string): VmlDocument {
  const next = parseDocument(document.path, text);
  if (next.kind !== "source" || document.kind !== "source") return next;
  next.imports.forEach((binding, index) => {
    const loaded = document.imports[index];
    if (loaded) binding.path = loaded.path;
  });
  const loadedAssets = assetElements(document.nodes);
  assetElements(next.nodes).forEach((asset, index) => {
    const transcript = asset.attrs.find((attr) => attr.name === "transcript")?.value;
    const loaded = loadedAssets[index]?.attrs.find((attr) => attr.name === "transcript")?.value;
    if (transcript?.kind === "string" && loaded?.kind === "string") transcript.value = loaded.value;
  });
  return next;
}

function assetElements(nodes: VmlNode[]): VmlElement[] {
  return nodes.flatMap((node) => (node.kind === "element" && node.name === "Asset" ? [node] : []));
}

function shiftPatch(patch: SourcePatch, file: string, offset: (value: number) => number): SourcePatch {
  const range = (value: SourceRange): SourceRange =>
    value.file === file ? { ...value, start: { ...value.start, offset: offset(value.start.offset) }, end: { ...value.end, offset: offset(value.end.offset) } } : value;
  const target = (value: PatchTarget): PatchTarget => ("sourceRange" in value ? { ...value, sourceRange: range(value.sourceRange) } : value);
  switch (patch.kind) {
    case "replaceText":
      return { ...patch, range: range(patch.range) };
    case "insertMarkup":
      return patch;
    case "moveElement":
      return {
        ...patch,
        target: target(patch.target),
        destinationOffset: "sourceRange" in patch.target && patch.target.sourceRange.file === file ? offset(patch.destinationOffset) : patch.destinationOffset
      };
    case "setTransform":
    case "setTypography":
    case "setKeyframes":
      return patch.target ? { ...patch, target: target(patch.target) } : patch;
    default:
      return { ...patch, target: target(patch.target) };
  }
}

function patchTargetOf(patch: SourcePatch): PatchTarget | undefined {
  switch (patch.kind) {
    case "replaceText":
    case "insertMarkup":
      return undefined;
    default:
      return patch.target;
  }
}

function applyPatchesToGraph(graph: ProjectGraph, patches: SourcePatch[], options: ApplySourcePatchOptions): PatchResult {
  const diagnostics: Diagnostic[] = [];
  const edits: SourceEdit[] = [];
  const uidAllocator = createUidAllocator(graph);
  const injectedElements = new Map<string, string>();
  const injectedUidKeys = new Set<string>();

  for (let index = 0; index < patches.length; index += 1) {
    const patch = patches[index];
    if (!patch) continue;

    const diagnosticCount = diagnostics.length;
    const plan = planForPatch(graph, patch, index, diagnostics);
    if (!plan) {
      if (diagnostics.length === diagnosticCount) {
        diagnostics.push(targetDiagnostic(patch));
      }
      continue;
    }

    if (options.injectUids && plan.target && shouldInjectUid(plan.patch)) {
      const injected = injectedUidForTarget(plan.target, uidAllocator, injectedElements);
      if (injected && !injectedUidKeys.has(injected.key)) {
        if (plan.patch.kind === "moveElement") {
          if (injectUidIntoMovePlan(plan, injected)) {
            injectedUidKeys.add(injected.key);
          }
        } else if (injectUidIntoElementReplacementPlan(plan, injected)) {
          injectedUidKeys.add(injected.key);
        } else {
          edits.push(uidInjectionEdit(plan.target, index, injected));
          injectedUidKeys.add(injected.key);
        }
      }
    }

    edits.push(...plan.edits);
  }

  const files = new Map<string, string>();
  for (const document of graph.documents.values()) {
    files.set(document.path, document.text);
  }

  const editsByFile = new Map<string, SourceEdit[]>();
  for (const edit of edits) {
    const list = editsByFile.get(edit.file) ?? [];
    list.push(edit);
    editsByFile.set(edit.file, list);
  }

  const acceptedEdits: SourceEdit[] = [];
  for (const [file, fileEdits] of editsByFile) {
    const original = files.get(file);
    if (original === undefined) {
      continue;
    }
    const accepted = acceptedFileEdits(original, fileEdits, diagnostics);
    acceptedEdits.push(...accepted);

    let text = original;
    // Back to front, so earlier offsets stay true. Where an insertion sits at the start of a
    // replaced range, the range goes first and the insertion lands before what replaced it.
    for (const edit of [...accepted].sort((left, right) => right.start - left.start || right.end - left.end)) {
      text = `${text.slice(0, edit.start)}${edit.text}${text.slice(edit.end)}`;
    }
    files.set(file, text);
  }

  const changedFiles = Object.fromEntries([...files.entries()].filter(([file, text]) => text !== graph.documents.get(file)?.text));
  const injectedUids = Object.fromEntries(
    acceptedEdits
      .filter((edit): edit is SourceEdit & { injectedUidKey: string; injectedUid: string } => edit.injectedUidKey !== undefined && edit.injectedUid !== undefined)
      .map((edit) => [edit.injectedUidKey, edit.injectedUid])
  );
  const result = {
    version: "vml/patch-result@2" as const,
    files: changedFiles,
    diagnostics
  };
  return Object.keys(injectedUids).length > 0 ? { ...result, injectedUids } : result;
}

function planForPatch(graph: ProjectGraph, patch: SourcePatch, patchIndex: number, diagnostics: Diagnostic[]): PatchPlan | undefined {
  if (patch.kind === "replaceText") {
    return graph.documents.has(patch.range.file)
      ? { patch, edits: [sourceEdit(patch.range.file, patch.range.start.offset, patch.range.end.offset, patch.text, patchIndex, patch.kind)] }
      : undefined;
  }

  if (patch.kind === "insertMarkup") {
    const edit = insertMarkupPatch(graph, patch);
    return edit ? { patch, edits: [withMetadata(edit, patchIndex, patch.kind)] } : undefined;
  }

  if (patch.kind === "setTransform" || patch.kind === "setTypography" || patch.kind === "setKeyframes") {
    const target = findElementByIntentPatch(graph, patch, diagnostics);
    if (!target) {
      return undefined;
    }

    if (patch.kind === "setTransform") {
      const edit = childReplacement(target.document, target.element, "Transform", serializeTag("Transform", patch.transform));
      if (!edit) return undefined;
      const edits = [withMetadata(edit, patchIndex, patch.kind)];
      for (const animation of patch.animations ?? []) {
        const animationEdit = animation.keys.length === 0
          ? animationRemoval(target.document, target.element, animation.property)
          : animationReplacement(target.document, target.element, animation.property, animation.keys);
        if (animationEdit) edits.push(withMetadata(animationEdit, patchIndex, patch.kind));
      }
      return { patch, target, edits };
    }

    if (patch.kind === "setTypography") {
      const edit = childReplacement(target.document, target.element, "Typography", serializeTag("Typography", patch.typography));
      return edit ? { patch, target, edits: [withMetadata(edit, patchIndex, patch.kind)] } : undefined;
    }

    if (patch.keys.length === 0) {
      const edit = animationRemoval(target.document, target.element, patch.property);
      return { patch, target, edits: edit ? [withMetadata(edit, patchIndex, patch.kind)] : [] };
    }

    const edit = animationReplacement(target.document, target.element, patch.property, patch.keys);
    return edit ? { patch, target, edits: [withMetadata(edit, patchIndex, patch.kind)] } : undefined;
  }

  const target = findElementByTarget(graph, patch.target);
  if (!target) {
    return undefined;
  }

  if (patch.kind === "setAttribute") {
    return {
      patch,
      target,
      edits: [withMetadata(attributePatchForElement(target.document.text, target.element, patch.name, patch.value), patchIndex, patch.kind)]
    };
  }

  if (patch.kind === "setLayout") {
    const edit = childReplacement(target.document, target.element, "Layout", serializeTag("Layout", patch.layout));
    return edit ? { patch, target, edits: [withMetadata(edit, patchIndex, patch.kind)] } : undefined;
  }

  if (patch.kind === "setStyle") {
    const edit = childReplacement(target.document, target.element, "Style", serializeTag("Style", patch.style));
    return edit ? { patch, target, edits: [withMetadata(edit, patchIndex, patch.kind)] } : undefined;
  }

  if (patch.kind === "setColor") {
    return { patch, target, edits: colorEdits(target.document, target.element, patch.color).map((edit) => withMetadata(edit, patchIndex, patch.kind)) };
  }

  if (patch.kind === "setEffects" || patch.kind === "setVoice") {
    const written = findChildElement(target.element, "Effects");
    const groups = patch.kind === "setEffects"
      ? [{ names: ["Effects"], next: patch.effects.length > 0 || (written && holdsNotes(target.document.text, written)) ? [{ name: "Effects", attrs: [], children: patch.effects.map(effectMarkup) }] : [] }]
      : voiceGroups(patch.voice);
    return { patch, target, edits: childEdits(target.document.text, target.element, groups).map((edit) => withMetadata({ file: target.document.path, ...edit }, patchIndex, patch.kind)) };
  }

  if (patch.kind === "setSound") {
    if (!patch.sound) {
      const child = findChildElement(target.element, "Sound");
      return { patch, target, edits: child ? [withMetadata(childRemoval(target.document, child), patchIndex, patch.kind)] : [] };
    }
    const edit = childReplacement(target.document, target.element, "Sound", serializeTag("Sound", { ref: patch.sound.ref, offset: seconds(patch.sound.offset) }));
    return edit ? { patch, target, edits: [withMetadata(edit, patchIndex, patch.kind)] } : undefined;
  }

  if (patch.kind === "setBackdrop") {
    const child = findChildElement(target.element, "Backdrop");
    if (!patch.backdrop) return { patch, target, edits: child ? [withMetadata(childRemoval(target.document, child), patchIndex, patch.kind)] : [] };
    const edit = childReplacement(target.document, target.element, "Backdrop", serializeTag("Backdrop", patch.backdrop));
    return edit ? { patch, target, edits: [withMetadata(edit, patchIndex, patch.kind)] } : undefined;
  }

  if (patch.kind === "setElementText") {
    return {
      patch,
      target,
      edits: [withMetadata(elementTextPatch(target.document.text, target.element.range, patch.text), patchIndex, patch.kind)]
    };
  }

  if (patch.kind === "removeElement") {
    return {
      patch,
      target,
      edits: [sourceEdit(target.document.path, target.element.range.start.offset, target.element.range.end.offset, "", patchIndex, patch.kind)]
    };
  }

  if (target.document.path.endsWith(".vmlt") && patch.kind === "moveElement") {
    throw new Error("Computed move edits cannot target .vmlt files.");
  }

  return {
    patch,
    target,
    edits: moveElementPatches(target.document.text, target.element.range, patch.destinationOffset).map((edit) => withMetadata(edit, patchIndex, patch.kind))
  };
}

function voiceGroups({ eq, deEsser, compressor }: SetVoicePatch["voice"]): MarkupGroup[] {
  return [
    ...(eq !== undefined ? [{ names: ["EQ"], next: voiceMarkup(eq ? { eq } : {}) }] : []),
    ...(deEsser !== undefined ? [{ names: ["DeEsser"], next: voiceMarkup(deEsser ? { deEsser } : {}) }] : []),
    ...(compressor !== undefined ? [{ names: ["Compressor"], next: voiceMarkup(compressor ? { compressor } : {}) }] : [])
  ];
}

/** The edits that give an item this color grade: see `SetColorPatch`. */
function colorEdits(document: VmlDocument, element: VmlElement, grade: ColorGrade | null): PendingPatch[] {
  const values = COLOR_PARAMETER_NAMES.flatMap((name) => {
    const value = grade?.[name];
    return value === undefined || value === COLOR_PARAMETERS[name].neutral ? [] : [[name, value] as const];
  });
  const effects = findChildElement(element, "Effects");
  const color = effects ? findChildElement(effects, "Color") : undefined;
  if (color) {
    const kept = color.attrs.filter((attribute) => !COLOR_PARAMETER_NAMES.some((name) => name === attribute.name));
    const childElements = color.children.filter((child) => child.kind === "element");
    if (values.length === 0 && kept.length === 0 && childElements.length === 0 && !holdsNotes(document.text, color)) {
      const others = (effects?.children ?? []).filter((child) => child.kind === "element" && child !== color);
      return [childRemoval(document, others.length === 0 && effects && !holdsNotes(document.text, effects) ? effects : color)];
    }
    const attributes = [...kept.map((attribute) => `${attribute.name}=${renderVmlAttributeValue(attribute.value)}`), ...values.map(([name, value]) => `${name}=${serializeValue(value)}`)];
    const opening = `<Color${attributes.length ? ` ${attributes.join(" ")}` : ""}`;
    if (color.selfClosing) return [{ file: document.path, start: color.range.start.offset, end: color.range.end.offset, text: `${opening} />` }];
    const attributesEnd = color.attrs.reduce((end, attribute) => Math.max(end, attribute.range.end.offset), color.range.start.offset + "<Color".length);
    const openingEnd = document.text.indexOf(">", attributesEnd);
    if (openingEnd < 0 || openingEnd > color.range.end.offset) return [];
    return [{ file: document.path, start: color.range.start.offset, end: openingEnd + 1, text: `${opening}>` }];
  }
  if (values.length === 0) return [];
  const tag = serializeTag("Color", Object.fromEntries(values));
  if (!effects) {
    const indent = `${indentFor(document.text, element.range.start.offset)}  `;
    const edit = childInsertion(document, element, `<Effects>\n${indent}  ${tag}\n${indent}</Effects>`);
    return edit ? [edit] : [];
  }
  // A grade comes first in the chain: the look a LUT or a blur is chosen for starts from it.
  const first = effects.children.find((child): child is VmlElement => child.kind === "element");
  if (!first) {
    const edit = childInsertion(document, effects, tag);
    return edit ? [edit] : [];
  }
  return [{ file: document.path, start: first.range.start.offset, end: first.range.start.offset, text: `${tag}\n${indentFor(document.text, first.range.start.offset)}` }];
}

function insertMarkupPatch(graph: ProjectGraph, patch: Extract<SourcePatch, { kind: "insertMarkup" }>): PendingPatch | undefined {
  const project = resolveGraph(graph);
  const sequence = project.sequences.get(patch.sequenceId);
  if (!sequence) {
    return undefined;
  }

  const before = patch.beforeOperationId ? operationElementById(project, sequence, patch.beforeOperationId) : undefined;
  if (patch.beforeOperationId && !before) {
    return undefined;
  }

  if (before?.shorthand) {
    const materialized = materializeTranscriptLines(project, before.element);
    const lines = [...materialized.lines];
    lines.splice(materialized.indexOf(before.shorthand.segmentId), 0, patch.markup.trim());
    const replacement = materializedReplaceText(graph, before.element, lines);
    return {
      file: replacement.range.file,
      start: replacement.range.start.offset,
      end: replacement.range.end.offset,
      text: replacement.text
    };
  }

  const target = before?.element ?? insertMarkupTarget(sequence, patch.slot);
  if (!target) {
    return undefined;
  }
  if (target.range.file.endsWith(".vmlt")) {
    throw new Error("Computed insert edits cannot target .vmlt files.");
  }
  const document = graph.documents.get(target.range.file);
  if (!document) {
    return undefined;
  }

  const tag = patch.slot === "storyline" ? "Storyline" : "Sequence";
  const offset = before ? target.range.start.offset : closingTagOffset(document.text, target, tag);
  // A closing tag on its own line takes the new child on a line above it, one level in.
  const lineStart = document.text.lastIndexOf("\n", offset - 1) + 1;
  if (!before && lineStart + indentFor(document.text, offset).length === offset) {
    return { file: target.range.file, start: lineStart, end: lineStart, text: `${indentFor(document.text, offset)}  ${patch.markup.trim()}\n` };
  }
  return {
    file: target.range.file,
    start: offset,
    end: offset,
    text: `\n    ${patch.markup.trim()}\n  `
  };
}

function insertMarkupTarget(sequence: SequenceDefinition, slot: Extract<SourcePatch, { kind: "insertMarkup" }>["slot"]): VmlElement | undefined {
  return slot === "storyline" ? findChildElement(sequence.element, "Storyline") : sequence.element;
}

function operationElementById(project: ResolvedProject, sequence: SequenceDefinition, operationId: string): OperationElementTarget | undefined {
  const state = { count: 0, ids: new Set<string>() };
  const played = playedBlocks(sequence.storyline, project.assets);
  const hung = hungExtents(sequence.connected);

  for (const item of sequence.storyline) {
    // Ids count operations, so items the compiler makes none for are passed over.
    if (!isStorylineOperation(item, played, hung)) continue;
    const found = storylineOperationElementById(project, sequence.id, item, operationId, state);
    if (found) return found;
  }

  for (let index = 0; index < sequence.connected.length; index += 1) {
    const item = sequence.connected[index];
    if (item && `${sequence.id}:connected:${index}` === operationId) {
      return { element: item.element };
    }
  }

  return undefined;
}

function storylineOperationElementById(
  project: ResolvedProject,
  sequenceId: string,
  item: TimelineItem,
  operationId: string,
  state: { count: number; ids: Set<string> }
): OperationElementTarget | undefined {
  if (item.kind === "transcript") {
    const transcript = project.transcripts.get(item.refPath);
    for (const segment of transcript?.segments ?? []) {
      const base = `${sequenceId}:${segment.id}`;
      const id = state.ids.has(base) ? `${base}:${state.count}` : base;
      const found = registerOperationElement(id, item.element, operationId, state);
      if (found) {
        return { ...found, shorthand: { segmentId: segment.id } };
      }
    }
    return undefined;
  }

  if (item.kind === "clip" && item.segment) {
    const base = `${sequenceId}:${item.id ?? item.segment}`;
    const id = state.ids.has(base) ? `${base}:${state.count}` : base;
    return registerOperationElement(id, item.element, operationId, state);
  }

  return registerOperationElement(`${sequenceId}:${state.count}`, item.element, operationId, state);
}

function registerOperationElement(id: string, element: VmlElement, operationId: string, state: { count: number; ids: Set<string> }): OperationElementTarget | undefined {
  state.ids.add(id);
  state.count += 1;
  return id === operationId ? { element } : undefined;
}

function childReplacement(document: VmlDocument, element: VmlElement, childName: string, replacement: string): PendingPatch | undefined {
  const child = element.children.find((node): node is VmlElement => node.kind === "element" && (node.name === childName || (childName === "Animate" && node.name === "Animation")));
  if (child) {
    return {
      file: document.path,
      start: child.range.start.offset,
      end: child.range.end.offset,
      text: replacement
    };
  }

  return childInsertion(document, element, replacement);
}

function animationReplacement(document: VmlDocument, element: VmlElement, property: string, keys: Keyframe[]): PendingPatch | undefined {
  const child = animationChild(element, property);
  return child ? { file: document.path, ...keysEdit(document.text, child, keys) } : childInsertion(document, element, serializeAnimation(property, keys));
}

function animationRemoval(document: VmlDocument, element: VmlElement, property: string): PendingPatch | undefined {
  const child = animationChild(element, property);
  return child ? childRemoval(document, child) : undefined;
}

function animationChild(element: VmlElement, property: string): VmlElement | undefined {
  return element.children.find(
    (node): node is VmlElement =>
      node.kind === "element" && (node.name === "Animate" || node.name === "Animation") && stringAttribute(node, "property") === property
  );
}

function childRemoval(document: VmlDocument, child: VmlElement): PendingPatch {
  const text = document.text;
  let start = child.range.start.offset;
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  if (/^[ \t]*$/.test(text.slice(lineStart, start))) {
    start = lineStart;
  }

  let end = child.range.end.offset;
  while (end < text.length && text[end] !== "\n" && /[ \t]/.test(text[end] ?? "")) {
    end += 1;
  }
  if (text[end] === "\n") {
    end += 1;
  }

  return {
    file: document.path,
    start,
    end,
    text: ""
  };
}

function childInsertion(document: VmlDocument, element: VmlElement, replacement: string): PendingPatch | undefined {
  const elementIndent = indentFor(document.text, element.range.start.offset);
  const childIndent = `${elementIndent}  `;

  if (element.selfClosing) {
    const source = document.text.slice(element.range.start.offset, element.range.end.offset);
    const open = source.replace(/\s*\/>\s*$/, ">");
    return {
      file: document.path,
      start: element.range.start.offset,
      end: element.range.end.offset,
      text: `${open}\n${childIndent}${replacement}\n${elementIndent}</${element.name}>`
    };
  }

  const close = document.text.lastIndexOf(`</${element.name}>`, element.range.end.offset);
  if (close < element.range.start.offset) {
    return undefined;
  }
  return {
    file: document.path,
    start: close,
    end: close,
    text: `\n${childIndent}${replacement}\n${elementIndent}`
  };
}

function attributePatchForElement(text: string, element: VmlElement, name: string, value: AttributeValue | string | null): PendingPatch {
  const renderedValue = value === null ? null : renderWorkspaceAttributeValue(value);
  const attr = element.attrs.find((candidate) => candidate.name === name);
  if (attr) {
    if (renderedValue === null) {
      let start = attr.range.start.offset;
      while (start > element.range.start.offset && /\s/.test(text[start - 1] ?? "")) {
        start -= 1;
      }
      return {
        file: element.range.file,
        start,
        end: attr.range.end.offset,
        text: ""
      };
    }
    return {
      file: element.range.file,
      start: attr.range.start.offset,
      end: attr.range.end.offset,
      text: `${name}=${renderedValue}`
    };
  }
  if (renderedValue === null) {
    return { file: element.range.file, start: element.range.end.offset, end: element.range.end.offset, text: "" };
  }
  // Written text may hold a ">", so the tag is taken to end after its last attribute.
  const openEnd = openingTagEnd(text, element.range, Math.max(element.range.start.offset, ...element.attrs.map((candidate) => candidate.range.end.offset)));
  const open = text.slice(element.range.start.offset, openEnd);
  return attributeInsertionPatch(text, element.range, ` ${name}=${renderedValue}`, openEnd, open.endsWith("/>"));
}

function attributeInsertionPatch(text: string, elementRange: SourceRange, rendered: string, openEnd: number, selfClosing: boolean): PendingPatch {
  const markerStart = selfClosing ? openEnd - 2 : openEnd - 1;
  if (selfClosing) {
    const hasExistingSpace = markerStart > elementRange.start.offset && /\s/.test(text[markerStart - 1] ?? "");
    return {
      file: elementRange.file,
      start: markerStart,
      end: markerStart,
      text: `${hasExistingSpace ? rendered.trimStart() : rendered} `
    };
  }

  let start = markerStart;
  while (start > elementRange.start.offset && /\s/.test(text[start - 1] ?? "")) {
    start -= 1;
  }
  return {
    file: elementRange.file,
    start,
    end: markerStart,
    text: selfClosing ? `${rendered} ` : rendered
  };
}

function uidAttributePatchForElement(element: VmlElement, uid: string): PendingPatch {
  const start = element.range.start.offset + element.name.length + 1;
  return {
    file: element.range.file,
    start,
    end: start,
    text: ` uid=${renderVmlAttributeValue({ kind: "string", value: uid })}`
  };
}

function elementTextPatch(text: string, elementRange: SourceRange, value: string): PendingPatch {
  const openEnd = openingTagEnd(text, elementRange);
  const closeStart = text.lastIndexOf("</", elementRange.end.offset);
  if (closeStart < openEnd) {
    throw new Error("cannot set text on a self-closing element");
  }
  return { file: elementRange.file, start: openEnd, end: closeStart, text: value };
}

function moveElementPatches(text: string, elementRange: SourceRange, destinationOffset: number): PendingPatch[] {
  const chunk = text.slice(elementRange.start.offset, elementRange.end.offset);
  if (destinationOffset >= elementRange.start.offset && destinationOffset <= elementRange.end.offset) {
    return [];
  }
  return [
    { file: elementRange.file, start: elementRange.start.offset, end: elementRange.end.offset, text: "" },
    { file: elementRange.file, start: destinationOffset, end: destinationOffset, text: chunk }
  ];
}

function renderWorkspaceAttributeValue(value: AttributeValue | string): string {
  return renderVmlAttributeValue(typeof value === "string" ? { kind: "string", value } : value);
}

function openingTagEnd(text: string, range: SourceRange, from = range.start.offset): number {
  const end = text.indexOf(">", from);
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

function findElementByTarget(graph: ProjectGraph, target: PatchTarget): ElementTarget | undefined {
  if (!("uid" in target)) return findElementByRange(graph, target.sourceRange);

  const matches = elementsByPatchUid(graph, target.uid);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1 && "sourceRange" in target) {
    const exact = findElementByRange(graph, target.sourceRange);
    if (exact && patchUid(exact.element) === target.uid) return exact;
  }
  const onTimeline = matches.filter((match) => isTimelineElement(match.document));
  return onTimeline.length === 1 ? onTimeline[0] : undefined;
}

type IntentSourcePatch = Extract<SourcePatch, { kind: "setTransform" | "setTypography" | "setKeyframes" }>;

function findElementByIntentPatch(graph: ProjectGraph, patch: IntentSourcePatch, diagnostics: Diagnostic[]): ElementTarget | undefined {
  const hasUid = patch.uid !== undefined;
  const hasTarget = patch.target !== undefined;
  if (hasUid === hasTarget) {
    diagnostics.push(addressDiagnostic(patch));
    return undefined;
  }
  if (patch.uid !== undefined) {
    return findElementByPatchUid(graph, patch.uid);
  }
  return patch.target !== undefined ? findElementByTarget(graph, patch.target) : undefined;
}

function findElementByRange(graph: ProjectGraph, range: SourceRange): ElementTarget | undefined {
  const document = graph.documents.get(range.file);
  if (!document) {
    return undefined;
  }
  const element = findElement(document.nodes, (candidate) => sameRange(candidate.range, range));
  return element ? { document, element } : undefined;
}

function findElementByPatchUid(
  graph: ProjectGraph,
  uid: string,
  filter: (document: VmlDocument, element: VmlElement, ancestors: VmlElement[]) => boolean = () => true
): ElementTarget | undefined {
  const matches = elementsByPatchUid(graph, uid, filter);
  return matches.length === 1 ? matches[0] : undefined;
}

function elementsByPatchUid(
  graph: ProjectGraph,
  uid: string,
  filter: (document: VmlDocument, element: VmlElement, ancestors: VmlElement[]) => boolean = () => true
): ElementTarget[] {
  const matches: ElementTarget[] = [];
  for (const document of graph.documents.values()) {
    collectElementsByUid(document.nodes, document, uid, filter, matches);
  }
  return matches;
}

function collectElementsByUid(
  nodes: VmlNode[],
  document: VmlDocument,
  uid: string,
  filter: (document: VmlDocument, element: VmlElement, ancestors: VmlElement[]) => boolean,
  matches: ElementTarget[],
  ancestors: VmlElement[] = []
): void {
  for (const node of nodes) {
    if (node.kind === "text") continue;
    if (patchUid(node) === uid && filter(document, node, ancestors)) matches.push({ document, element: node });
    collectElementsByUid(node.children, document, uid, filter, matches, [...ancestors, node]);
  }
}

function findElement(nodes: VmlNode[], predicate: (element: VmlElement, ancestors: VmlElement[]) => boolean, ancestors: VmlElement[] = []): VmlElement | undefined {
  for (const node of nodes) {
    if (node.kind === "text") {
      continue;
    }
    if (predicate(node, ancestors)) {
      return node;
    }
    const child = findElement(node.children, predicate, [...ancestors, node]);
    if (child) {
      return child;
    }
  }
  return undefined;
}

function findChildElement(element: VmlElement, name: string): VmlElement | undefined {
  return element.children.find((node): node is VmlElement => node.kind === "element" && node.name === name);
}

export function sameRange(left: SourceRange, right: SourceRange): boolean {
  return left.file === right.file && left.start.offset === right.start.offset && left.end.offset === right.end.offset;
}

function patchUid(element: VmlElement): string | undefined {
  const uid = stringAttribute(element, "uid");
  if (uid !== undefined) {
    return uid;
  }
  return undefined;
}

function shouldInjectUid(patch: SourcePatch): boolean {
  return patch.kind !== "removeElement" && !(patch.kind === "setAttribute" && patch.name === "uid" && patch.value !== null);
}

interface InjectedUid {
  key: string;
  uid: string;
}

function injectedUidForTarget(
  target: ElementTarget,
  allocator: () => string,
  injectedElements: Map<string, string>
): InjectedUid | undefined {
  if (stringAttribute(target.element, "uid") !== undefined || patchUid(target.element) !== undefined) {
    return undefined;
  }

  const key = elementDescriptor(target.element);
  const uid = injectedElements.get(key) ?? allocator();
  injectedElements.set(key, uid);
  return { key, uid };
}

function uidInjectionEdit(target: ElementTarget, patchIndex: number, injected: InjectedUid): SourceEdit {
  return {
    ...uidAttributePatchForElement(target.element, injected.uid),
    patchIndex,
    kind: "injectUid",
    injected: true,
    injectedUidKey: injected.key,
    injectedUid: injected.uid
  };
}

function injectUidIntoMovePlan(plan: PatchPlan, injected: InjectedUid): boolean {
  const insertion = plan.edits.find((edit) => edit.kind === "moveElement" && edit.start === edit.end && edit.text.length > 0);
  if (!insertion || !plan.target) {
    return false;
  }

  const offset = plan.target.element.name.length + 1;
  insertion.text = `${insertion.text.slice(0, offset)} uid=${renderVmlAttributeValue({ kind: "string", value: injected.uid })}${insertion.text.slice(offset)}`;
  insertion.injectedUidKey = injected.key;
  insertion.injectedUid = injected.uid;
  return true;
}

function injectUidIntoElementReplacementPlan(plan: PatchPlan, injected: InjectedUid): boolean {
  const target = plan.target;
  if (!target) {
    return false;
  }

  const replacement = plan.edits.find(
    (edit) =>
      edit.start === target.element.range.start.offset &&
      edit.end === target.element.range.end.offset &&
      edit.text.startsWith(`<${target.element.name}`)
  );
  if (!replacement) {
    return false;
  }

  const offset = target.element.name.length + 1;
  replacement.text = `${replacement.text.slice(0, offset)} uid=${renderVmlAttributeValue({ kind: "string", value: injected.uid })}${replacement.text.slice(offset)}`;
  replacement.injectedUidKey = injected.key;
  replacement.injectedUid = injected.uid;
  return true;
}

function createUidAllocator(graph: ProjectGraph): () => string {
  const used = new Set<string>();
  let maxCounter = 0;
  for (const element of allGraphElements(graph)) {
    const uid = patchUid(element);
    if (!uid) continue;
    used.add(uid);
    const match = /^u_([0-9a-z]+)$/i.exec(uid);
    if (match?.[1]) {
      maxCounter = Math.max(maxCounter, Number.parseInt(match[1], 36));
    }
  }

  let counter = maxCounter + 1;
  return () => {
    while (true) {
      const uid = `u_${counter.toString(36).padStart(6, "0")}`;
      counter += 1;
      if (!used.has(uid)) {
        used.add(uid);
        return uid;
      }
    }
  };
}

function allGraphElements(graph: ProjectGraph): VmlElement[] {
  return [...graph.documents.values()].flatMap((document) => document.nodes.flatMap((node) => elementAndDescendants(node)));
}

function elementAndDescendants(node: VmlNode): VmlElement[] {
  if (node.kind === "text") {
    return [];
  }
  return [node, ...node.children.flatMap((child) => elementAndDescendants(child))];
}

function elementDescriptor(element: VmlElement): string {
  return rangeDescriptor(element.range);
}

function rangeDescriptor(range: SourceRange): string {
  return `${range.file}:${range.start.offset}-${range.end.offset}`;
}

function acceptedFileEdits(original: string, fileEdits: SourceEdit[], diagnostics: Diagnostic[]): SourceEdit[] {
  const userEdits = fileEdits.filter((edit) => !edit.injected);
  const userPatchIndices = new Set(userEdits.map((edit) => edit.patchIndex));
  const movePatchIndices = new Set(userEdits.filter((edit) => edit.kind === "moveElement").map((edit) => edit.patchIndex));
  if (movePatchIndices.size > 0 && userPatchIndices.size > 1) {
    diagnostics.push({
      code: "VML_PATCH_MOVE_BATCH",
      message: "moveElement cannot be batched with other same-file patches.",
      severity: "error"
    });
    return [];
  }

  const editsByPatch = new Map<number, SourceEdit[]>();
  for (const edit of userEdits) {
    const list = editsByPatch.get(edit.patchIndex) ?? [];
    list.push(edit);
    editsByPatch.set(edit.patchIndex, list);
  }

  const acceptedPatchIndices = new Set<number>();
  const acceptedRanges: Array<{ start: number; end: number; patchIndex: number }> = [];
  for (const patchIndex of [...editsByPatch.keys()].sort((left, right) => left - right)) {
    const edits = editsByPatch.get(patchIndex) ?? [];
    if (edits.some((edit) => !isValidEdit(edit, original))) {
      diagnostics.push({
        code: "VML_PATCH_RANGE",
        message: "Source patch range is outside the source document.",
        severity: "error"
      });
      continue;
    }

    const overlaps = edits.some((edit) => acceptedRanges.some((accepted) => accepted.patchIndex !== edit.patchIndex && rangesOverlap(edit, accepted)));
    if (overlaps) {
      diagnostics.push({
        code: "VML_PATCH_OVERLAP",
        message: "Source patch overlaps an earlier same-file edit; skipping the later edit.",
        severity: "error"
      });
      continue;
    }

    acceptedPatchIndices.add(patchIndex);
    acceptedRanges.push(...edits.map((edit) => ({ start: edit.start, end: edit.end, patchIndex: edit.patchIndex })));
  }

  return fileEdits.filter((edit) => acceptedPatchIndices.has(edit.patchIndex));
}

function isValidEdit(edit: SourceEdit, original: string): boolean {
  return edit.start >= 0 && edit.end >= edit.start && edit.end <= original.length;
}

function rangesOverlap(left: Pick<PendingPatch, "start" | "end">, right: Pick<PendingPatch, "start" | "end">): boolean {
  return left.start < right.end && right.start < left.end;
}

function sourceEdit(file: string, start: number, end: number, text: string, patchIndex: number, kind: SourcePatch["kind"]): SourceEdit {
  return { file, start, end, text, patchIndex, kind, injected: false };
}

function withMetadata(edit: PendingPatch, patchIndex: number, kind: SourcePatch["kind"]): SourceEdit {
  return { ...edit, patchIndex, kind, injected: false };
}

function targetDiagnostic(patch: SourcePatch): Diagnostic {
  return {
    code: "VML_PATCH_TARGET",
    message: `Could not find source item "${targetDescription(patch)}" to patch.`,
    severity: "error"
  };
}

function addressDiagnostic(patch: IntentSourcePatch): Diagnostic {
  return {
    code: "VML_PATCH_ADDRESS",
    message: `${patch.kind} requires exactly one of uid or target.`,
    severity: "error"
  };
}

function targetDescription(patch: SourcePatch): string {
  const kind = patch.kind;
  if (patch.kind === "insertMarkup") {
    return patch.beforeOperationId ? `${patch.sequenceId}:${patch.beforeOperationId}` : patch.sequenceId;
  }
  if (patch.kind === "replaceText") {
    return rangeDescription(patch.range);
  }
  if (patch.kind === "setTransform" || patch.kind === "setTypography" || patch.kind === "setKeyframes") {
    if (patch.uid !== undefined) {
      return patch.uid;
    }
    if (patch.target !== undefined) {
      return "sourceRange" in patch.target ? rangeDescription(patch.target.sourceRange) : patch.target.uid;
    }
    return kind;
  }
  return "sourceRange" in patch.target ? rangeDescription(patch.target.sourceRange) : patch.target.uid;
}

function rangeDescription(range: SourceRange): string {
  return `${range.file}:${range.start.offset}-${range.end.offset}`;
}

function indentFor(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  const line = text.slice(lineStart, offset);
  return line.match(/^\s*/)?.[0] ?? "";
}

function stringAttribute(element: VmlElement, name: string): string | undefined {
  const value = element.attrs.find((attribute) => attribute.name === name)?.value;
  return value?.kind === "string" ? value.value : undefined;
}

function serializeTag(name: string, value: object): string {
  const attributes = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => `${key}=${serializeValue(item)}`)
    .join(" ");
  return attributes.length > 0 ? `<${name} ${attributes} />` : `<${name} />`;
}

function serializeAnimation(property: string, keys: Keyframe[]): string {
  const keyframes = keys
    .map((key) => `\n      <Keyframe at=${serializeValue(typeof key.at === "string" ? key.at : seconds(key.at))} value=${serializeValue(key.value)}${key.easing !== undefined ? ` easing=${serializeValue(key.easing)}` : ""}${key.easingRange ? ` easingRange=${serializeValue(key.easingRange)}` : ""}${key.controls ? ` controls=${serializeValue(key.controls)}` : ""} />`)
    .join("");
  return `<Animate property=${serializeValue(property)}>${keyframes}\n    </Animate>`;
}

function serializeValue(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean") {
    return `{${JSON.stringify(value)}}`;
  }
  if (typeof value === "string") {
    return renderVmlAttributeValue({ kind: "string", value });
  }
  return `{${JSON.stringify(value)}}`;
}
