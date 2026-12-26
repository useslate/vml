import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { format, parseDocument, renderVmlAttributeValue } from "../src/index.js";
import { fixtureRoot } from "./helpers.js";

describe("parser", () => {
  test("parses transcript prose with inline segments", async () => {
    const transcriptPath = path.join(fixtureRoot, "transcripts", "interview.vmlt");
    const text = await readFile(transcriptPath, "utf8");
    const document = parseDocument(transcriptPath, text);

    expect(document.diagnostics).toEqual([]);
    expect(document.kind).toBe("transcript");
    expect(document.nodes.filter((node) => node.kind === "element" && node.name === "Segment")).toHaveLength(4);
    expect(document.nodes.some((node) => node.kind === "element" && node.name === "SegmentGroup")).toBe(false);
    expect(document.nodes.some((node) => node.kind === "text" && node.text.includes("Right here we go"))).toBe(true);
  });

  test("a string attribute keeps any words, quote marks and backslashes included, through writing and reading", () => {
    const prompt = 'Sitting at the kitchen island: the "bare minimum" setup & a C:\\ path,\nthen 2 > 1.';
    const document = parseDocument("/project/main.vml", `<Asset id="b-roll" file="./media/b.mp4" prompt=${renderVmlAttributeValue({ kind: "string", value: prompt })} />\n`);

    expect(document.diagnostics).toEqual([]);
    const asset = document.nodes.find((node) => node.kind === "element" && node.name === "Asset");
    expect(asset?.kind === "element" && asset.attrs.find((attr) => attr.name === "prompt")?.value).toEqual({ kind: "string", value: prompt });
  });

  test("formats source into a parseable surface", async () => {
    const sourcePath = path.join(fixtureRoot, "main.vml");
    const text = await readFile(sourcePath, "utf8");
    const document = parseDocument(sourcePath, text);
    const formatted = format(document);
    const reparsed = parseDocument(sourcePath, formatted);

    expect(document.diagnostics).toEqual([]);
    expect(reparsed.diagnostics).toEqual([]);
    expect(format(reparsed)).toBe(formatted);
  });

  test("rejects executable attribute expressions", () => {
    const document = parseDocument("/project/main.vml", `<Asset id={"bad" + "idea"} file="./clip.mov" />`);

    expect(document.diagnostics.map((diagnostic) => diagnostic.code)).toContain("VML_ATTR_VALUE");
  });

  test("rejects duplicate attributes", () => {
    const document = parseDocument("/project/main.vml", `<Asset id="a" id="b" file="./clip.mov" />`);

    expect(document.diagnostics.map((diagnostic) => diagnostic.code)).toContain("VML_DUPLICATE_ATTR");
  });

  test("reports a syntax error where it is written, in source and transcript alike", () => {
    const source = parseDocument("main.vml", `<Project>\n  <Sequence id="main">\n    <Clip ref="a" />\n  </Sequenc>\n</Project>\n`);
    expect(source.diagnostics).toEqual([
      {
        code: "VML_SYNTAX",
        message: "Expected corresponding JSX closing tag for 'Sequence'.",
        severity: "error",
        range: { file: "main.vml", start: { line: 4, column: 5, offset: 58 }, end: { line: 4, column: 12, offset: 65 } }
      }
    ]);

    const transcript = parseDocument("take.vmlt", `Hello <Segment id="a">there`);
    expect(transcript.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message, diagnostic.range?.start.offset])).toEqual([
      ["VML_SYNTAX", "JSX fragment has no corresponding closing tag.", 0],
      ["VML_SYNTAX", "Identifier expected.", 27],
      ["VML_SYNTAX", "'</' expected.", 27]
    ]);
  });
});
