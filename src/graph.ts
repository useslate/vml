import { dirname, resolve } from "pathe";
import { error, warning } from "./diagnostics.js";
import { DRAWING_COMPONENT, drawingFile } from "./drawing.js";
import { parseDocument, parseDrawing, stringAttr } from "./parser.js";
import type { FileHost, ProjectGraph, VmlDocument, VmlNode } from "./types.js";

/** The ink files the timelines name, wherever in the edit a drawing is placed. */
export function drawingsNamed(nodes: readonly VmlNode[]): Set<string> {
  const files = new Set<string>();
  const visit = (node: VmlNode): void => {
    if (node.kind !== "element") return;
    const file = node.name === "Component" && stringAttr(node, "name") === DRAWING_COMPONENT ? drawingFile(stringAttr(node, "src")) : undefined;
    if (file) files.add(file);
    node.children.forEach(visit);
  };
  nodes.forEach(visit);
  return files;
}

export async function loadProject(entry: string, host: FileHost): Promise<ProjectGraph> {
  const documents = new Map<string, VmlDocument>();
  const diagnostics: ProjectGraph["diagnostics"] = [];
  const visiting: string[] = [];
  const entryPath = resolve(entry);

  async function visit(file: string): Promise<void> {
    const resolved = resolve(file);
    const cycleStart = visiting.indexOf(resolved);
    if (cycleStart >= 0) {
      diagnostics.push(error("VML_IMPORT_CYCLE", `Import cycle: ${[...visiting.slice(cycleStart), resolved].join(" -> ")}`));
      return;
    }

    if (documents.has(resolved)) {
      return;
    }

    visiting.push(resolved);

    let text = "";
    try {
      text = await host.readFile(resolved);
    } catch (cause) {
      diagnostics.push(error("VML_READ_FILE", cause instanceof Error ? cause.message : String(cause)));
      visiting.pop();
      return;
    }

    const document = parseDocument(resolved, text);
    documents.set(resolved, document);

    for (const imported of document.imports) {
      const importPath = host.resolve(resolved, imported.path);
      imported.path = importPath;
      await visit(importPath);
    }

    if (document.kind === "source") {
      for (const node of document.nodes) {
        if (node.kind !== "element" || node.name !== "Asset") {
          continue;
        }
        const transcript = node.attrs.find((candidate) => candidate.name === "transcript");
        if (transcript?.value.kind !== "string") {
          continue;
        }
        const transcriptPath = host.resolve(resolved, transcript.value.value);
        transcript.value.value = transcriptPath;
        await visit(transcriptPath);
      }
    }

    visiting.pop();
  }

  await visit(entryPath);
  for (const src of drawingsNamed([...documents.values()].flatMap((document) => document.kind === "source" ? document.nodes : []))) {
    const file = resolve(dirname(entryPath), src);
    if (documents.has(file)) continue;
    try {
      documents.set(file, parseDrawing(file, await host.readFile(file)));
    } catch {
      documents.set(file, { kind: "drawing", path: file, text: "", imports: [], nodes: [], missing: true, diagnostics: [warning("VML_DRAWING_INK", `The drawing "${src}" is not in the project.`)] });
    }
  }

  return {
    entry: entryPath,
    documents,
    diagnostics: [...diagnostics, ...[...documents.values()].flatMap((document) => document.diagnostics)]
  };
}
