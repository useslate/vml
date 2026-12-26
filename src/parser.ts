import ts from "typescript";
import { error, warning } from "./diagnostics.js";
import { readDrawing } from "./drawing.js";
import type {
  AttributeValue,
  Diagnostic,
  DrawingDocument,
  ImportBinding,
  JsonValue,
  SourceDocument,
  SourcePosition,
  SourceRange,
  TranscriptDocument,
  VmlAttribute,
  VmlDocument,
  VmlElement,
  VmlNode,
} from "./types.js";

const TRANSCRIPT_PREFIX = "<>";
const TRANSCRIPT_SUFFIX = "</>";
/** How many ink files stay read. */
const KEPT_DRAWINGS = 200;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export function parseDocument(path: string, text: string): VmlDocument {
  return path.endsWith(".vmlt") ? parseTranscript(path, text) : parseSource(path, text);
}

const readDrawings = new Map<string, DrawingDocument>();

/** A drawing's ink file, read once and kept until its text changes. */
export function parseDrawing(path: string, text: string): DrawingDocument {
  const kept = readDrawings.get(path);
  if (kept?.text === text) return kept;
  const { nodes, diagnostics } = parseSource(path, text);
  const read = readDrawing(text, nodes, diagnostics);
  const document: DrawingDocument = {
    kind: "drawing", path, text, imports: [], nodes: [],
    ...("ink" in read ? { ink: read.ink, diagnostics: [] } : { diagnostics: [warning("VML_DRAWING_INK", `The drawing "${path.replace(/^.*\//, "")}" can't be read: ${read.fault}.`)] })
  };
  readDrawings.delete(path);
  readDrawings.set(path, document);
  if (readDrawings.size > KEPT_DRAWINGS) readDrawings.delete(readDrawings.keys().next().value!);
  return document;
}

function parseSource(path: string, text: string): SourceDocument {
  const importPrelude = createSourceFile(path, text);
  const importEnd = importPrelude.statements
    .filter(ts.isImportDeclaration)
    .reduce((end, statement) => Math.max(end, statement.getEnd()), 0);
  const markupStart = skipWhitespace(text, importEnd);
  const wrappedText = `${text.slice(0, markupStart)}${TRANSCRIPT_PREFIX}${text.slice(markupStart)}${TRANSCRIPT_SUFFIX}`;
  const sourceFile = createSourceFile(path, wrappedText);
  const diagnostics = syntaxDiagnostics(sourceFile, path, text, {
    insertionOffset: markupStart,
    insertedLength: TRANSCRIPT_PREFIX.length
  });
  const imports: ImportBinding[] = [];
  const nodes: VmlNode[] = [];
  const markupOffset = TRANSCRIPT_PREFIX.length;

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      const imported = parseImport(statement, sourceFile, path, text, 0, diagnostics);
      if (imported) {
        imports.push(imported);
      }
      continue;
    }

    if (ts.isExpressionStatement(statement)) {
      if (ts.isJsxFragment(statement.expression)) {
        for (const node of parseChildren(statement.expression.children, sourceFile, path, text, markupOffset, diagnostics)) {
          if (node.kind === "text") {
            if (node.text.trim().length > 0) {
              diagnostics.push(error("VML_EXECUTABLE_SYNTAX", "VML source files only support markup elements outside imports.", node.range));
            }
            continue;
          }

          nodes.push(node);
        }
        continue;
      }

      const node = parseExpression(statement.expression, sourceFile, path, text, markupOffset, diagnostics);
      if (node) {
        nodes.push(node);
      }
      continue;
    }

    diagnostics.push(error("VML_EXECUTABLE_SYNTAX", "VML source only supports imports and markup elements.", rangeFor(sourceFile, statement, path, text, 0)));
  }

  return { kind: "source", path, text, imports, nodes, diagnostics };
}

function parseTranscript(path: string, text: string): TranscriptDocument {
  const wrapped = `${TRANSCRIPT_PREFIX}${text}${TRANSCRIPT_SUFFIX}`;
  const sourceFile = createSourceFile(path, wrapped);
  const diagnostics = syntaxDiagnostics(sourceFile, path, text, {
    insertionOffset: 0,
    insertedLength: TRANSCRIPT_PREFIX.length
  });
  const imports: ImportBinding[] = [];
  const nodes: VmlNode[] = [];

  for (const statement of sourceFile.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isJsxFragment(statement.expression)) {
      diagnostics.push(error("VMLT_MARKUP", "Transcript files support prose and Segment tags only.", rangeFor(sourceFile, statement, path, text, TRANSCRIPT_PREFIX.length)));
      continue;
    }

    nodes.push(...parseChildren(statement.expression.children, sourceFile, path, text, TRANSCRIPT_PREFIX.length, diagnostics));
  }

  return { kind: "transcript", path, text, imports, nodes, diagnostics };
}

function createSourceFile(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function syntaxDiagnostics(
  sourceFile: ts.SourceFile,
  path: string,
  originalText: string,
  inserted: { insertionOffset: number; insertedLength: number }
): Diagnostic[] {
  // The syntax errors the parse already found, read through a program of that one file: nothing is
  // parsed again or emitted.
  const host: ts.CompilerHost = {
    getSourceFile: () => sourceFile,
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => undefined,
    getCurrentDirectory: () => "",
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => false,
    getNewLine: () => "\n",
    fileExists: () => true,
    readFile: () => ""
  };
  const program = ts.createProgram([sourceFile.fileName], { noLib: true, noResolve: true, allowNonTsExtensions: true, jsx: ts.JsxEmit.Preserve }, host);

  return program.getSyntacticDiagnostics(sourceFile).map((diagnostic) => {
    const start = diagnostic.start ?? 0;
    const length = diagnostic.length ?? 1;
    const originalStart = generatedToOriginal(start, inserted);
    const originalEnd = generatedToOriginal(start + length, inserted);
    return error(
      "VML_SYNTAX",
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      rangeFromOffsets(path, originalText, originalStart, originalEnd)
    );
  });
}

function generatedToOriginal(offset: number, inserted: { insertionOffset: number; insertedLength: number }): number {
  if (offset <= inserted.insertionOffset) {
    return offset;
  }

  return offset - inserted.insertedLength;
}

function parseImport(
  statement: ts.ImportDeclaration,
  sourceFile: ts.SourceFile,
  path: string,
  text: string,
  offset: number,
  diagnostics: Diagnostic[]
): ImportBinding | undefined {
  if (!ts.isStringLiteral(statement.moduleSpecifier)) {
    diagnostics.push(error("VML_IMPORT", "VML imports must use a default binding and a string path.", rangeFor(sourceFile, statement, path, text, offset)));
    return undefined;
  }

  if (!statement.importClause) {
    return {
      path: statement.moduleSpecifier.text,
      range: rangeFor(sourceFile, statement, path, text, offset)
    };
  }

  if (!statement.importClause.name) {
    diagnostics.push(error("VML_IMPORT", "VML imports must use a default binding and a string path.", rangeFor(sourceFile, statement, path, text, offset)));
    return undefined;
  }

  return {
    name: statement.importClause.name.text,
    path: statement.moduleSpecifier.text,
    range: rangeFor(sourceFile, statement, path, text, offset)
  };
}

function parseExpression(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  path: string,
  text: string,
  offset: number,
  diagnostics: Diagnostic[]
): VmlNode | undefined {
  if (ts.isJsxSelfClosingElement(expression) || ts.isJsxElement(expression)) {
    return parseElement(expression, sourceFile, path, text, offset, diagnostics);
  }

  diagnostics.push(error("VML_EXECUTABLE_SYNTAX", "VML expressions must be markup elements.", rangeFor(sourceFile, expression, path, text, offset)));
  return undefined;
}

function parseElement(
  element: ts.JsxElement | ts.JsxSelfClosingElement,
  sourceFile: ts.SourceFile,
  path: string,
  text: string,
  offset: number,
  diagnostics: Diagnostic[]
): VmlElement {
  const opening = ts.isJsxElement(element) ? element.openingElement : element;
  const name = opening.tagName.getText(sourceFile);
  const attrs = parseAttrs(opening.attributes, sourceFile, path, text, offset, diagnostics);
  const children = ts.isJsxElement(element) ? parseChildren(element.children, sourceFile, path, text, offset, diagnostics) : [];

  if (!NAME_RE.test(name)) {
    diagnostics.push(error("VML_TAG_NAME", `Invalid tag name "${name}".`, rangeFor(sourceFile, opening.tagName, path, text, offset)));
  }

  return {
    kind: "element",
    name,
    attrs,
    children,
    selfClosing: ts.isJsxSelfClosingElement(element),
    range: rangeFor(sourceFile, element, path, text, offset)
  };
}

function parseChildren(
  children: ts.NodeArray<ts.JsxChild>,
  sourceFile: ts.SourceFile,
  path: string,
  text: string,
  offset: number,
  diagnostics: Diagnostic[]
): VmlNode[] {
  const nodes: VmlNode[] = [];

  for (const child of children) {
    if (ts.isJsxText(child)) {
      const range = rangeFor(sourceFile, child, path, text, offset);
      nodes.push({ kind: "text", text: child.getText(sourceFile), range });
      continue;
    }

    if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) {
      nodes.push(parseElement(child, sourceFile, path, text, offset, diagnostics));
      continue;
    }

    if (ts.isJsxExpression(child) && child.expression === undefined) {
      continue;
    }

    diagnostics.push(error("VML_EXECUTABLE_SYNTAX", "VML children may only be text or markup elements.", rangeFor(sourceFile, child, path, text, offset)));
  }

  return nodes;
}

function parseAttrs(
  attributes: ts.JsxAttributes,
  sourceFile: ts.SourceFile,
  path: string,
  text: string,
  offset: number,
  diagnostics: Diagnostic[]
): VmlAttribute[] {
  const attrs: VmlAttribute[] = [];
  const seen = new Set<string>();

  for (const property of attributes.properties) {
    if (!ts.isJsxAttribute(property)) {
      diagnostics.push(error("VML_SPREAD_ATTR", "VML does not support spread attributes.", rangeFor(sourceFile, property, path, text, offset)));
      continue;
    }

    if (!ts.isIdentifier(property.name)) {
      diagnostics.push(error("VML_ATTR_NAME", "VML attribute names must be identifiers.", rangeFor(sourceFile, property, path, text, offset)));
      continue;
    }

    const name = property.name.text;
    if (seen.has(name)) {
      diagnostics.push(error("VML_DUPLICATE_ATTR", `Duplicate attribute "${name}".`, rangeFor(sourceFile, property, path, text, offset)));
    }
    seen.add(name);

    const value = parseAttrValue(property, sourceFile, path, text, offset, diagnostics);
    if (!value) {
      continue;
    }

    attrs.push({
      name,
      value,
      range: rangeFor(sourceFile, property, path, text, offset)
    });
  }

  return attrs;
}

function parseAttrValue(
  attr: ts.JsxAttribute,
  sourceFile: ts.SourceFile,
  path: string,
  text: string,
  offset: number,
  diagnostics: Diagnostic[]
): AttributeValue | undefined {
  if (!attr.initializer) {
    diagnostics.push(error("VML_ATTR_VALUE", `Attribute "${attributeName(attr)}" must have a value.`, rangeFor(sourceFile, attr, path, text, offset)));
    return undefined;
  }

  if (ts.isStringLiteral(attr.initializer)) {
    return { kind: "string", value: decodeJsxEntities(attr.initializer.text) };
  }

  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expression = attr.initializer.expression;
    if (ts.isIdentifier(expression)) {
      return { kind: "identifier", value: expression.text };
    }

    const literal = parseLiteralExpression(expression);
    if (literal !== NOT_LITERAL) {
      return { kind: "literal", value: literal };
    }
  }

  diagnostics.push(error("VML_ATTR_VALUE", `Attribute "${attributeName(attr)}" only supports string values, imported identifiers, or JSON literal expressions.`, rangeFor(sourceFile, attr.initializer, path, text, offset)));
  return undefined;
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

// A quoted JSX attribute holds entities, not escapes: `&quot;` is how one carries a quote mark.
// TypeScript keeps them as written, so they are read here the way JSX reads them.
export function decodeJsxEntities(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (entity, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
    const code = decimal !== undefined ? Number(decimal) : hex !== undefined ? Number.parseInt(hex, 16) : undefined;
    // A number no character has stays as written.
    if (code !== undefined) return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : entity;
    return (name !== undefined && NAMED_ENTITIES[name.toLowerCase()]) || entity;
  });
}

// A sentinel distinct from any valid JsonValue (including null), so a `{null}`
// literal is accepted while a non-literal expression is rejected.
const NOT_LITERAL = Symbol("not-literal");

function parseLiteralExpression(expression: ts.Expression): JsonValue | typeof NOT_LITERAL {
  if (ts.isStringLiteralLike(expression)) {
    return expression.text;
  }

  if (ts.isNumericLiteral(expression)) {
    return Number(expression.text);
  }

  if (expression.kind === ts.SyntaxKind.TrueKeyword) {
    return true;
  }

  if (expression.kind === ts.SyntaxKind.FalseKeyword) {
    return false;
  }

  if (expression.kind === ts.SyntaxKind.NullKeyword) {
    return null;
  }

  // Negative numbers: a unary minus over a numeric literal.
  if (
    ts.isPrefixUnaryExpression(expression) &&
    expression.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(expression.operand)
  ) {
    return -Number(expression.operand.text);
  }

  if (ts.isArrayLiteralExpression(expression)) {
    const items: JsonValue[] = [];
    for (const element of expression.elements) {
      if (ts.isOmittedExpression(element)) {
        return NOT_LITERAL;
      }
      const value = parseLiteralExpression(element);
      if (value === NOT_LITERAL) {
        return NOT_LITERAL;
      }
      items.push(value);
    }
    return items;
  }

  if (ts.isObjectLiteralExpression(expression)) {
    const record: { [key: string]: JsonValue } = {};
    for (const property of expression.properties) {
      if (!ts.isPropertyAssignment(property)) {
        return NOT_LITERAL;
      }
      const key = literalPropertyName(property.name);
      if (key === undefined) {
        return NOT_LITERAL;
      }
      const value = parseLiteralExpression(property.initializer);
      if (value === NOT_LITERAL) {
        return NOT_LITERAL;
      }
      record[key] = value;
    }
    return record;
  }

  return NOT_LITERAL;
}

function literalPropertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function attributeName(attr: ts.JsxAttribute): string {
  return ts.isIdentifier(attr.name) ? attr.name.text : attr.name.getText();
}

function rangeFor(sourceFile: ts.SourceFile, node: ts.Node, path: string, originalText: string, offset: number): SourceRange {
  return rangeFromOffsets(path, originalText, node.getStart(sourceFile) - offset, node.getEnd() - offset);
}

function rangeFromOffsets(path: string, text: string, startOffset: number, endOffset: number): SourceRange {
  const start = positionFromOffset(text, clamp(startOffset, 0, text.length));
  const end = positionFromOffset(text, clamp(endOffset, 0, text.length));
  return { file: path, start, end };
}

// Where each line of the text being parsed starts. A parse asks for the position of every element and attribute of one
// text, so its lines are found once instead of rescanning the text from its start for each.
let lineStarts: { text: string; starts: number[] } | undefined;

function positionFromOffset(text: string, offset: number): SourcePosition {
  if (lineStarts?.text !== text) {
    const starts = [0];
    for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) starts.push(index + 1);
    lineStarts = { text, starts };
  }
  const { starts } = lineStarts;
  // The last line starting at or before the offset.
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return { line: low + 1, column: offset - starts[low]! + 1, offset };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function skipWhitespace(text: string, offset: number): number {
  let index = offset;
  while (index < text.length && /\s/.test(text[index] ?? "")) {
    index += 1;
  }

  return index;
}

export function textContent(nodes: VmlNode[]): string {
  return nodes.map((node) => (node.kind === "text" ? node.text : textContent(node.children))).join("");
}

export function attr(element: VmlElement, name: string): AttributeValue | undefined {
  return element.attrs.find((candidate) => candidate.name === name)?.value;
}

export function stringAttr(element: VmlElement, name: string): string | undefined {
  const value = attr(element, name);
  return value?.kind === "string" ? value.value : undefined;
}

export function identifierAttr(element: VmlElement, name: string): string | undefined {
  const value = attr(element, name);
  return value?.kind === "identifier" ? value.value : undefined;
}

export function compactText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Each line tidied on its own, with the breaks between them. */
export function compactLines(value: string): string {
  return value.split(/\r?\n/).map(compactText).join("\n").trim();
}

export function elements(nodes: VmlNode[]): VmlElement[] {
  return nodes.filter((node): node is VmlElement => node.kind === "element");
}
