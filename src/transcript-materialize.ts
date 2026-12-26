import { renderVmlAttributeValue } from "./formatter.js";
import type { ResolvedProject } from "./model.js";
import type { PlanOperation, ProjectGraph, ReplaceTextPatch, SourceRange, VmlElement, VmlNode } from "./types.js";

export interface MaterializedTranscriptLines {
  lines: string[];
  indexOf(segmentId: string): number;
}

export function shorthandLocation(graph: ProjectGraph, operation: PlanOperation): VmlElement | undefined {
  const document = graph.documents.get(operation.sourceMap.file);
  if (!document) {
    return undefined;
  }
  const element = findElement(document.nodes, (candidate) => sameRange(candidate.range, operation.sourceMap));
  return element?.name === "Transcript" ? element : undefined;
}

export function materializeTranscriptLines(project: ResolvedProject, transcriptElement: VmlElement): MaterializedTranscriptLines {
  const refPath = transcriptRefPath(project.graph, transcriptElement);
  const transcript = project.transcripts.get(refPath);
  if (!transcript) {
    throw new Error(`Unknown transcript "${refPath}".`);
  }

  const assetMatches = [...project.assets.values()].filter((asset) => asset.transcript === refPath);
  if (assetMatches.length === 0) {
    throw new Error("bind the transcript to an asset with transcript= to edit its cuts");
  }
  if (assetMatches.length > 1) {
    throw new Error(`Transcript "${refPath}" is bound to more than one asset.`);
  }
  const asset = assetMatches[0];
  if (!asset) {
    throw new Error("bind the transcript to an asset with transcript= to edit its cuts");
  }

  const segmentIds = transcript.segments.map((segment) => segment.id);
  const lines = transcript.segments.map((segment) =>
    `<Clip ref=${quote(asset.id)} segment=${quote(segment.id)} uid=${quote(segment.uid ?? defaultUid("ln", segment.id))} />`
  );

  return {
    lines,
    indexOf(segmentId: string): number {
      const index = segmentIds.indexOf(segmentId);
      if (index < 0) {
        throw new Error(`Unknown transcript segment "${segmentId}".`);
      }
      return index;
    }
  };
}

export function materializedReplaceText(graph: ProjectGraph, transcriptElement: VmlElement, lines: string[]): ReplaceTextPatch {
  const document = graph.documents.get(transcriptElement.range.file);
  if (!document) {
    throw new Error(`source document not loaded: ${transcriptElement.range.file}`);
  }
  const indent = indentFor(document.text, transcriptElement.range.start.offset);
  return {
    kind: "replaceText",
    range: transcriptElement.range,
    text: lines.join(`\n${indent}`)
  };
}

function transcriptRefPath(graph: ProjectGraph, transcriptElement: VmlElement): string {
  const document = graph.documents.get(transcriptElement.range.file);
  if (!document) {
    throw new Error(`source document not loaded: ${transcriptElement.range.file}`);
  }
  if (document.kind !== "source") {
    throw new Error("Transcript shorthand must be authored in a .vml source file.");
  }
  const ref = identifierAttribute(transcriptElement, "ref");
  const binding = ref ? document.imports.find((candidate) => candidate.name === ref) : undefined;
  if (!binding) {
    throw new Error("Transcript ref must resolve to an import.");
  }
  return binding.path;
}

function quote(value: string): string {
  return renderVmlAttributeValue({ kind: "string", value });
}

function defaultUid(prefix: string, id: string): string {
  return `${prefix}_${id.replace(/[^A-Za-z0-9_-]+/g, "_")}`;
}

function findElement(nodes: VmlNode[], predicate: (element: VmlElement) => boolean): VmlElement | undefined {
  for (const node of nodes) {
    if (node.kind === "text") {
      continue;
    }
    if (predicate(node)) {
      return node;
    }
    const child = findElement(node.children, predicate);
    if (child) {
      return child;
    }
  }
  return undefined;
}

function sameRange(left: SourceRange, right: SourceRange): boolean {
  return left.file === right.file && left.start.offset === right.start.offset && left.end.offset === right.end.offset;
}

function identifierAttribute(element: VmlElement, name: string): string | undefined {
  const value = element.attrs.find((attribute) => attribute.name === name)?.value;
  return value?.kind === "identifier" ? value.value : undefined;
}

function indentFor(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  const line = text.slice(lineStart, offset);
  return line.match(/^\s*/)?.[0] ?? "";
}
