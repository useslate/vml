import type { AttributeValue, ProjectGraph, VmlAttribute, VmlDocument, VmlElement, VmlNode } from "./types.js";

export function format(input: VmlDocument | ProjectGraph): string {
  if ("documents" in input) {
    return [...input.documents.values()].map((document) => `// ${document.path}\n${format(document)}`).join("\n\n");
  }

  if (input.kind === "transcript") {
    return input.nodes.map(renderNode).join("").trim();
  }

  const imports = input.imports.map((binding) =>
    binding.name ? `import ${binding.name} from ${JSON.stringify(binding.path)}` : `import ${JSON.stringify(binding.path)}`
  );
  const nodes = input.nodes.map(renderNode);
  return [...imports, ...nodes].join("\n\n").trim();
}

function renderNode(node: VmlNode): string {
  if (node.kind === "text") {
    return node.text;
  }

  return renderElement(node);
}

export function renderElement(element: VmlElement): string {
  const attrs = element.attrs.map(renderAttr).join(" ");
  const open = attrs.length > 0 ? `<${element.name} ${attrs}` : `<${element.name}`;

  if (element.selfClosing || element.children.length === 0) {
    return `${open} />`;
  }

  return `${open}>${element.children.map(renderNode).join("")}</${element.name}>`;
}

function renderAttr(attr: VmlAttribute): string {
  return `${attr.name}=${renderVmlAttributeValue(attr.value)}`;
}

/**
 * The single source of truth for rendering an attribute value back to VML source.
 * `string` → a quoted literal; `identifier` → a `{name}` JSX expression; `literal`
 * → a `{<json>}` JSX expression (so an object prop round-trips as `props={{"x":1}}`).
 */
export function renderVmlAttributeValue(value: AttributeValue): string {
  if (value.kind === "identifier") {
    return `{${value.value}}`;
  }

  if (value.kind === "literal") {
    return `{${JSON.stringify(value.value)}}`;
  }

  // A quoted JSX attribute takes its characters as they are, with no backslash escapes: a quote
  // mark is written as an entity, and the parser reads it back (decodeJsxEntities).
  return `"${value.value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`;
}

/** The words of a `<Title>` or `<Text>` as its source holds them: the characters markup takes, and an `&` that would start an entity, are written as entities, which the model reads back. */
export function renderVmlText(text: string): string {
  return text
    .replace(/&(?=(?:#\d+|#x[0-9a-f]+|[a-z]+);)/gi, "&amp;")
    .replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\{/g, "&#123;").replace(/\}/g, "&#125;");
}
