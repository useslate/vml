import { error } from "./diagnostics.js";
import { renderVmlAttributeValue } from "./formatter.js";
import type {
  AttributeValue,
  Diagnostic,
  HostFacts,
  MigrationResult,
  ProjectGraph,
  SourceDocument,
  TranscriptDocument,
  VmlAttribute,
  VmlElement,
  VmlNode
} from "./types.js";

interface Edit {
  start: number;
  end: number;
  text: string;
}

interface PendingAssetTranscript {
  asset: VmlElement;
  path: string;
}

export function migrateProjectToV2(graph: ProjectGraph, _facts?: HostFacts): MigrationResult {
  const diagnostics: Diagnostic[] = [];
  const files: Record<string, string> = {};

  for (const document of graph.documents.values()) {
    if (document.kind === "drawing") continue;
    files[document.path] = document.kind === "transcript" ? migrateTranscript(document) : migrateSource(document, diagnostics);
  }

  return {
    version: "vml/migration@2",
    files,
    diagnostics
  };
}

function migrateTranscript(document: TranscriptDocument): string {
  return applyEdits(document.text, segmentGroupEdits(document.text, document.nodes));
}

function migrateSource(document: SourceDocument, diagnostics: Diagnostic[]): string {
  const edits: Edit[] = [];
  const assets = assetsById(document);
  const assetTranscripts = new Map<string, PendingAssetTranscript>();

  collectSourceEdits(document, document.nodes, undefined, edits, assets, assetTranscripts, diagnostics);
  for (const [assetId, pending] of assetTranscripts) {
    if (attribute(pending.asset, "transcript")) {
      continue;
    }
    const edit = assetTranscriptEdit(pending.asset, pending.path);
    if (edit) {
      edits.push(edit);
    } else {
      diagnostics.push(error("VML_MIGRATION_ASSET", `Could not add transcript to Asset "${assetId}".`, pending.asset.range));
    }
  }

  return applyEdits(document.text, edits);
}

function collectSourceEdits(
  document: SourceDocument,
  nodes: VmlNode[],
  parent: VmlElement | undefined,
  edits: Edit[],
  assets: Map<string, VmlElement>,
  assetTranscripts: Map<string, PendingAssetTranscript>,
  diagnostics: Diagnostic[]
): void {
  for (const node of nodes) {
    if (node.kind !== "element") {
      continue;
    }

    if (parent?.name === "Storyline" && node.name === "Transcript") {
      migrateStorylineTranscript(document, node, edits, assets, assetTranscripts, diagnostics);
      continue;
    }

    if (parent?.name === "Storyline" && node.name === "Pause") {
      edits.push(renameElementEdit(document.text, node, "Gap"));
      continue;
    }

    collectSourceEdits(document, node.children, node, edits, assets, assetTranscripts, diagnostics);
  }
}

function migrateStorylineTranscript(
  document: SourceDocument,
  element: VmlElement,
  edits: Edit[],
  assets: Map<string, VmlElement>,
  assetTranscripts: Map<string, PendingAssetTranscript>,
  diagnostics: Diagnostic[]
): void {
  const source = stringAttribute(element, "source");
  const ref = identifierAttribute(element, "ref");
  const transcriptPath = ref ? importPath(document, ref) : undefined;
  if (source && transcriptPath) {
    const asset = assets.get(source);
    if (asset) {
      assetTranscripts.set(source, { asset, path: relativeImportPath(document.path, transcriptPath) });
    } else {
      diagnostics.push(error("VML_MIGRATION_ASSET", `Could not find Asset "${source}" for migrated Transcript source.`, element.range));
    }
  }

  if (elementChildren(element).length > 0) {
    if (!source) {
      diagnostics.push(error("VML_MIGRATION_TRANSCRIPT_SOURCE", "Transcript assembly migration requires a source asset.", element.range));
      return;
    }
    edits.push({
      start: element.range.start.offset,
      end: element.range.end.offset,
      text: assemblyReplacement(document.text, element, source, diagnostics)
    });
    return;
  }

  if (attribute(element, "expose") || attribute(element, "source")) {
    const refAttr = attribute(element, "ref");
    if (!refAttr) {
      diagnostics.push(error("VML_MIGRATION_TRANSCRIPT_REF", "Transcript migration requires a ref attribute.", element.range));
      return;
    }
    edits.push({
      start: element.range.start.offset,
      end: element.range.end.offset,
      text: `<Transcript ${document.text.slice(refAttr.range.start.offset, refAttr.range.end.offset)} />`
    });
  }
}

function assemblyReplacement(text: string, transcript: VmlElement, sourceAssetId: string, diagnostics: Diagnostic[]): string {
  const indent = indentationAt(text, transcript.range.start.offset);
  const items = assemblyItems(text, transcript.children, sourceAssetId, indent, diagnostics);
  return items.join(`\n${indent}`);
}

function assemblyItems(text: string, nodes: VmlNode[], sourceAssetId: string, indent: string, diagnostics: Diagnostic[]): string[] {
  const items: string[] = [];
  for (const node of nodes) {
    if (node.kind !== "element") {
      continue;
    }

    if (node.name === "SegmentGroup") {
      items.push(...assemblyItems(text, node.children, sourceAssetId, indent, diagnostics));
      continue;
    }

    if (node.name === "Line") {
      const item = lineClip(node, sourceAssetId, diagnostics);
      if (item) {
        items.push(item);
      }
      continue;
    }

    if (node.name === "Pause") {
      items.push(renameElementMarkup(elementMarkup(text, node), "Pause", "Gap"));
      continue;
    }

    items.push(reindentElementMarkup(text, node, indent));
  }
  return items;
}

function lineClip(line: VmlElement, sourceAssetId: string, diagnostics: Diagnostic[]): string | undefined {
  const ref = stringAttribute(line, "ref");
  if (!ref) {
    diagnostics.push(error("VML_MIGRATION_LINE_REF", "Line migration requires a ref attribute.", line.range));
    return undefined;
  }

  const attrs = [
    `ref=${stringValue(sourceAssetId)}`,
    `segment=${stringValue(ref)}`,
    `uid=${attributeValue(attribute(line, "uid")?.value ?? { kind: "string", value: `ln_${ref}` })}`
  ];
  const classAttr = attribute(line, "class");
  if (classAttr) {
    attrs.push(`class=${attributeValue(classAttr.value)}`);
  }
  return `<Clip ${attrs.join(" ")} />`;
}

function segmentGroupEdits(text: string, nodes: VmlNode[]): Edit[] {
  const edits: Edit[] = [];
  for (const node of nodes) {
    if (node.kind !== "element") {
      continue;
    }
    if (node.name === "SegmentGroup") {
      edits.push({
        start: node.range.start.offset,
        end: node.range.end.offset,
        text: unwrapSegmentGroup(text, node)
      });
      continue;
    }
    edits.push(...segmentGroupEdits(text, node.children));
  }
  return edits;
}

function unwrapSegmentGroup(text: string, group: VmlElement): string {
  const indent = indentationAt(text, group.range.start.offset);
  const inner = childrenContent(text, group.children);
  return trimWrapperWhitespace(dedentOneLevel(inner, indent), indent);
}

function childrenContent(text: string, nodes: VmlNode[]): string {
  if (nodes.length === 0) {
    return "";
  }
  const start = nodes[0]?.range.start.offset ?? 0;
  const end = nodes[nodes.length - 1]?.range.end.offset ?? start;
  let cursor = start;
  let result = "";

  for (const node of nodes) {
    result += text.slice(cursor, node.range.start.offset);
    result += node.kind === "element" && node.name === "SegmentGroup" ? unwrapSegmentGroup(text, node) : text.slice(node.range.start.offset, node.range.end.offset);
    cursor = node.range.end.offset;
  }

  return `${result}${text.slice(cursor, end)}`;
}

function dedentOneLevel(text: string, parentIndent: string): string {
  const oneLevel = `${parentIndent}  `;
  return text
    .split("\n")
    .map((line) => (line.startsWith(oneLevel) ? `${parentIndent}${line.slice(oneLevel.length)}` : line))
    .join("\n");
}

function trimWrapperWhitespace(text: string, indent: string): string {
  let result = text.startsWith("\n") ? text.slice(1) : text;
  const trailingIndent = `\n${indent}`;
  if (result.endsWith(trailingIndent)) {
    result = result.slice(0, -trailingIndent.length);
  } else if (indent === "" && result.endsWith("\n")) {
    result = result.slice(0, -1);
  }
  return result;
}

function assetsById(document: SourceDocument): Map<string, VmlElement> {
  const assets = new Map<string, VmlElement>();
  for (const node of document.nodes) {
    if (node.kind !== "element" || node.name !== "Asset") {
      continue;
    }
    const id = stringAttribute(node, "id");
    if (id) {
      assets.set(id, node);
    }
  }
  return assets;
}

function assetTranscriptEdit(asset: VmlElement, transcriptPath: string): Edit | undefined {
  const file = attribute(asset, "file");
  const target = file ?? asset.attrs[asset.attrs.length - 1];
  if (!target) {
    return undefined;
  }
  return {
    start: target.range.end.offset,
    end: target.range.end.offset,
    text: ` transcript=${stringValue(transcriptPath)}`
  };
}

function renameElementEdit(text: string, element: VmlElement, name: string): Edit {
  return {
    start: element.range.start.offset,
    end: element.range.end.offset,
    text: renameElementMarkup(elementMarkup(text, element), element.name, name)
  };
}

function renameElementMarkup(markup: string, from: string, to: string): string {
  return markup.replace(new RegExp(`^<${from}(?=[\\s/>])`), `<${to}`).replace(new RegExp(`</${from}>$`), `</${to}>`);
}

function reindentElementMarkup(text: string, element: VmlElement, indent: string): string {
  const markup = elementMarkup(text, element);
  const originalIndent = indentationAt(text, element.range.start.offset);
  if (originalIndent.length === 0) {
    return markup;
  }
  return markup
    .split("\n")
    .map((line, index) => (index > 0 && line.startsWith(originalIndent) ? `${indent}${line.slice(originalIndent.length)}` : line))
    .join("\n");
}

function applyEdits(text: string, edits: Edit[]): string {
  let result = text;
  for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
    result = `${result.slice(0, edit.start)}${edit.text}${result.slice(edit.end)}`;
  }
  return result;
}

function elementMarkup(text: string, element: VmlElement): string {
  return text.slice(element.range.start.offset, element.range.end.offset);
}

function elementChildren(element: VmlElement): VmlElement[] {
  return element.children.filter((node): node is VmlElement => node.kind === "element");
}

function attribute(element: VmlElement, name: string): VmlAttribute | undefined {
  return element.attrs.find((candidate) => candidate.name === name);
}

function stringAttribute(element: VmlElement, name: string): string | undefined {
  const value = attribute(element, name)?.value;
  return value?.kind === "string" ? value.value : undefined;
}

function identifierAttribute(element: VmlElement, name: string): string | undefined {
  const value = attribute(element, name)?.value;
  return value?.kind === "identifier" ? value.value : undefined;
}

function importPath(document: SourceDocument, name: string): string | undefined {
  return document.imports.find((binding) => binding.name === name)?.path;
}

function indentationAt(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  return text.slice(lineStart, offset);
}

/** The import specifier for `toFile` written in `fromFile`. */
export function relativeImportPath(fromFile: string, toFile: string): string {
  const from = dirname(fromFile).split(/[\\/]/).filter(Boolean);
  const to = normalizePath(toFile).split("/").filter(Boolean);
  let index = 0;
  while (index < from.length && index < to.length && from[index] === to[index]) {
    index += 1;
  }
  const parts = [...from.slice(index).map(() => ".."), ...to.slice(index)];
  const relative = parts.join("/") || basename(toFile);
  return relative.startsWith(".") ? relative : `./${relative}`;
}

function dirname(file: string): string {
  const normalized = normalizePath(file);
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(0, index) : "";
}

function basename(file: string): string {
  const normalized = normalizePath(file);
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function normalizePath(file: string): string {
  return file.replaceAll("\\", "/");
}

function stringValue(value: string): string {
  return attributeValue({ kind: "string", value });
}

function attributeValue(value: AttributeValue): string {
  return renderVmlAttributeValue(value);
}
