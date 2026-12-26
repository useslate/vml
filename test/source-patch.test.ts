import { describe, expect, test } from "vitest";
import { applySourcePatches, compile, loadProject, rational, type BackdropIntent, type ProjectGraph, type SourcePatch, type SourceRange, type VmlElement, type VmlNode } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "interview.vmlt");

async function loadSource(text: string, extraFiles: Record<string, string> = {}): Promise<ProjectGraph> {
  return loadProject(entry, memoryHost({ [entry]: text, ...extraFiles }, root));
}

const assetFacts = { assets: { a: { duration: "10s" } } };

function lines(items: string[]): string {
  return items.join("\n");
}

function elementByUid(graph: ProjectGraph, uid: string): VmlElement {
  const found = allElements(graph).find((element) => stringAttribute(element, "uid") === uid);
  if (!found) throw new Error(`missing element with uid ${uid}`);
  return found;
}

function firstElement(graph: ProjectGraph, name: string): VmlElement {
  const found = allElements(graph).find((element) => element.name === name);
  if (!found) throw new Error(`missing element ${name}`);
  return found;
}

function allElements(graph: ProjectGraph): VmlElement[] {
  return [...graph.documents.values()].flatMap((document) => document.nodes.flatMap(elements));
}

function elements(node: VmlNode): VmlElement[] {
  if (node.kind === "text") return [];
  return [node, ...node.children.flatMap(elements)];
}

function stringAttribute(element: VmlElement, name: string): string | undefined {
  const value = element.attrs.find((attr) => attr.name === name)?.value;
  return value?.kind === "string" ? value.value : undefined;
}

function textRange(text: string, startText: string, endText = startText): SourceRange {
  const start = text.indexOf(startText);
  const endStart = text.indexOf(endText, start);
  if (start < 0 || endStart < 0) throw new Error("missing text range");
  const end = endStart + endText.length;
  return {
    file: entry,
    start: position(text, start),
    end: position(text, end)
  };
}

function position(text: string, offset: number): SourceRange["start"] {
  let line = 1;
  let column = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text[index] === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column, offset };
}

function injectedKey(range: SourceRange): string {
  return `${range.file}:${range.start.offset}-${range.end.offset}`;
}

describe("applySourcePatches primitive edits", () => {
  test("sets and removes attributes with workspace value rendering", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip uid="clip_1" ref="a" fit="cover" opacity={1} region="full" class="featured" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "setAttribute", target: { uid: "clip_1" }, name: "fit", value: { kind: "string", value: "contain" } },
      { kind: "setAttribute", target: { uid: "clip_1" }, name: "opacity", value: { kind: "literal", value: 0.72 } },
      { kind: "setAttribute", target: { uid: "clip_1" }, name: "region", value: { kind: "literal", value: { x: 0.58, y: 0.6, width: 0.34, height: 0.3 } } },
      { kind: "setAttribute", target: { uid: "clip_1" }, name: "class", value: null }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain('<Clip uid="clip_1" ref="a" fit="contain" opacity={0.72} region={{"x":0.58,"y":0.6,"width":0.34,"height":0.3}} />');
  });

  test("prefers an exact source range when a duplicate uid is also present", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip uid="duplicate" ref="a" />',
      '  </Storyline>',
      '  <Component uid="duplicate" name="shimmer-sweep" text="Generating" />',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);
    const component = firstElement(graph, "Component");

    const result = applySourcePatches(graph, [{
      kind: "setAttribute",
      target: { sourceRange: component.range, uid: "duplicate" },
      name: "text",
      value: { kind: "string", value: "Edited" }
    }]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain('<Clip uid="duplicate" ref="a" />');
    expect(result.files[entry]).toContain('<Component uid="duplicate" name="shimmer-sweep" text="Edited" />');
  });

  test("uses a unique uid when the supplied source range is stale", async () => {
    const source = '<Sequence id="main"><Storyline><Title uid="stable">Hello</Title></Storyline></Sequence>';
    const graph = await loadSource(source);
    const title = firstElement(graph, "Title");
    const staleRange = {
      ...title.range,
      start: { ...title.range.start, offset: title.range.start.offset + 5 },
      end: { ...title.range.end, offset: title.range.end.offset + 5 }
    };

    const result = applySourcePatches(graph, [{
      kind: "setAttribute",
      target: { sourceRange: staleRange, uid: "stable" },
      name: "duration",
      value: { kind: "string", value: "2s" }
    }]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain('<Title uid="stable" duration="2s">Hello</Title>');
  });

  test("rejects an ambiguous uid-only target", async () => {
    const source = lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Title uid="duplicate">First</Title>',
      '    <Title uid="duplicate">Second</Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [{
      kind: "setAttribute",
      target: { uid: "duplicate" },
      name: "duration",
      value: { kind: "string", value: "2s" }
    }]);

    expect(result.files).toEqual({});
    expect(result.diagnostics).toEqual([expect.objectContaining({ code: "VML_PATCH_TARGET", severity: "error" })]);
  });

  test("inserts a missing attribute before a self-closing marker", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main"><Storyline><Clip uid="clip_1" ref="a" /></Storyline></Sequence>'
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "setAttribute", target: { uid: "clip_1" }, name: "fit", value: { kind: "string", value: "contain" } }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain('<Clip uid="clip_1" ref="a" fit="contain" />');
  });

  test("inserts file onto a slate asset without an authored file", async () => {
    const source = '<Asset id="a" slate="interview/take-1" />';
    const graph = await loadSource(source);
    const asset = firstElement(graph, "Asset");

    const result = applySourcePatches(graph, [
      { kind: "setAttribute", target: { sourceRange: asset.range }, name: "file", value: { kind: "string", value: "./chosen.mov" } }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toBe('<Asset id="a" slate="interview/take-1" file="./chosen.mov" />');
  });

  test("targets elements by exact source range", async () => {
    const source = lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Title>Hello</Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);
    const title = firstElement(graph, "Title");

    const result = applySourcePatches(graph, [
      { kind: "setElementText", target: { sourceRange: title.range }, text: "Goodbye" }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain("<Title>Goodbye</Title>");
  });

  test("removes an element by deleting exactly its element range", async () => {
    const source = lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Gap uid="gap_1" duration="1s" />',
      '    <Title uid="title_1">Hello</Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "removeElement", target: { uid: "gap_1" } }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toBe(lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    ',
      '    <Title uid="title_1">Hello</Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]));
  });

  test("moves an element with the same cut and insert patches as the workspace helper", async () => {
    const source = '<Sequence id="main"><Storyline><Clip uid="first" ref="a" /><Clip uid="second" ref="b" /></Storyline></Sequence>';
    const graph = await loadSource(source);
    const first = elementByUid(graph, "first");

    const result = applySourcePatches(graph, [
      { kind: "moveElement", target: { uid: "second" }, destinationOffset: first.range.start.offset }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toBe('<Sequence id="main"><Storyline><Clip uid="second" ref="b" /><Clip uid="first" ref="a" /></Storyline></Sequence>');
  });

  test("moves an element forward using the pre-edit destination offset", async () => {
    const source = '<Sequence id="main"><Storyline><Clip uid="first" ref="a" /><Clip uid="second" ref="b" /><Clip uid="third" ref="c" /></Storyline></Sequence>';
    const graph = await loadSource(source);
    const third = elementByUid(graph, "third");

    const result = applySourcePatches(graph, [
      { kind: "moveElement", target: { uid: "first" }, destinationOffset: third.range.start.offset }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toBe('<Sequence id="main"><Storyline><Clip uid="second" ref="b" /><Clip uid="first" ref="a" /><Clip uid="third" ref="c" /></Storyline></Sequence>');
  });

  test("injects uid into the moved chunk for uid-less moveElement targets", async () => {
    const source = '<Sequence id="main"><Storyline><Clip ref="a" /><Clip ref="b" /></Storyline></Sequence>';
    const graph = await loadSource(source);
    const clips = allElements(graph).filter((element) => element.name === "Clip");
    const first = clips[0];
    const second = clips[1];
    if (!first || !second) throw new Error("missing clips");

    const result = applySourcePatches(graph, [
      { kind: "moveElement", target: { sourceRange: second.range }, destinationOffset: first.range.start.offset }
    ], { injectUids: true });

    expect(result.diagnostics).toEqual([]);
    expect(result.injectedUids).toEqual({ [injectedKey(second.range)]: "u_000001" });
    expect(result.files[entry]).toBe('<Sequence id="main"><Storyline><Clip uid="u_000001" ref="b" /><Clip ref="a" /></Storyline></Sequence>');
  });

  test("replaces an existing Layout child wholesale", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip uid="clip_1" ref="a">',
      '      <Layout fit="cover" />',
      '      <Transform x={0.1} />',
      '    </Clip>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "setLayout", target: { uid: "clip_1" }, layout: { fit: "contain", crop: { left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 } } }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain('<Layout fit="contain" crop={{"left":0.1,"top":0.2,"right":0.3,"bottom":0.4}} />');
    expect(result.files[entry]).toContain('<Transform x={0.1} />');
    expect(result.files[entry]).not.toContain('<Layout fit="cover" />');
  });

  test("inserts a missing Layout child into a self-closing element", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip uid="clip_1" ref="a" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "setLayout", target: { uid: "clip_1" }, layout: { width: "50%", fit: "contain" } }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain(lines([
      '    <Clip uid="clip_1" ref="a">',
      '      <Layout width="50%" fit="contain" />',
      '    </Clip>'
    ]));
  });

  test("inserts a missing Layout child into an expanded element", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip uid="clip_1" ref="a"></Clip>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "setLayout", target: { uid: "clip_1" }, layout: { height: 480 } }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain(lines([
      '    <Clip uid="clip_1" ref="a">',
      '      <Layout height={480} />',
      '    </Clip>'
    ]));
  });

  test("replaces an existing Style child wholesale", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip uid="clip_1" ref="a">',
      '      <Style opacity={0.4} backgroundColor="#000000" />',
      '      <Transform x={0.1} />',
      '    </Clip>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "setStyle", target: { uid: "clip_1" }, style: { opacity: 0.8, backgroundColor: "#111111", borderRadius: 12 } }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain('<Style opacity={0.8} backgroundColor="#111111" borderRadius={12} />');
    expect(result.files[entry]).toContain('<Transform x={0.1} />');
    expect(result.files[entry]).not.toContain('<Style opacity={0.4} backgroundColor="#000000" />');
  });

  test("inserts a missing Style child into a self-closing element", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip uid="clip_1" ref="a" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "setStyle", target: { uid: "clip_1" }, style: { opacity: 0.65, blendMode: "screen" } }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain(lines([
      '    <Clip uid="clip_1" ref="a">',
      '      <Style opacity={0.65} blendMode="screen" />',
      '    </Clip>'
    ]));
  });

  test("removes empty keyframes without leaving blank source debris", async () => {
    const source = lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Title uid="title_1">',
      '      <Layout width="50%" />',
      '      <Animate property="opacity">',
      '        <Keyframe at="start" value={0} />',
      '        <Keyframe at="end" value={1} />',
      '      </Animate>',
      '      <Typography fontSize={64} />',
      '    </Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "setKeyframes", target: { uid: "title_1" }, property: "opacity", keys: [] }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toBe(lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Title uid="title_1">',
      '      <Layout width="50%" />',
      '      <Typography fontSize={64} />',
      '    </Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]));
  });

  test("atomically replaces transform and keyed position tracks", async () => {
    const source = lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Title uid="title_1">',
      '      <Transform x={0.1} y={0.2} />',
      '      <Animate property="transform.x">',
      '        <Keyframe at="start" value={0} />',
      '      </Animate>',
      '    </Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [{
      kind: "setTransform",
      target: { uid: "title_1" },
      transform: { x: 0.4, y: 0.5 },
      animations: [{ property: "transform.x", interpolation: "linear", keys: [{ at: "start", value: 0.4 }] }]
    }]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain('<Transform x={0.4} y={0.5} />');
    expect(result.files[entry]).toContain('<Animate property="transform.x">');
    expect(result.files[entry]).toContain('value={0.4}');
  });

  test("does not insert empty keyframes when no matching animation exists", async () => {
    const source = lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Title uid="title_1">',
      '      <Typography fontSize={64} />',
      '    </Title>',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "setKeyframes", target: { uid: "title_1" }, property: "opacity", keys: [] }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files).toEqual({});
  });

  test.each([
    {
      name: "setTransform",
      patch: (target: SourceRange): SourcePatch => ({ kind: "setTransform", target: { sourceRange: target }, transform: { x: 0.25, y: 0.75 } }),
      expected: '<Transform x={0.25} y={0.75} />'
    },
    {
      name: "setTypography",
      patch: (target: SourceRange): SourcePatch => ({ kind: "setTypography", target: { sourceRange: target }, typography: { fontSize: 48, color: "#ffffff" } }),
      expected: '<Typography fontSize={48} color="#ffffff" />'
    },
    {
      name: "setBackdrop",
      patch: (target: SourceRange): SourcePatch => ({ kind: "setBackdrop", target: { sourceRange: target }, backdrop: { kind: "card", color: "#0c0a09cc", corners: 0.3, spacing: 0.46 } }),
      expected: '<Backdrop kind="card" color="#0c0a09cc" corners={0.3} spacing={0.46} />'
    },
    {
      name: "setKeyframes",
      patch: (target: SourceRange): SourcePatch => ({
        kind: "setKeyframes",
        target: { sourceRange: target },
        property: "opacity",
        keys: [
          { at: "start", value: 0 },
          { at: "end", value: 1 }
        ]
      }),
      expected: '<Animate property="opacity">'
    }
  ])("targets uid-less self-closing elements by sourceRange with injectUids for $name", async ({ patch, expected }) => {
    const source = '<Sequence id="main"><Storyline><Title /></Storyline></Sequence>';
    const graph = await loadSource(source);
    const title = firstElement(graph, "Title");

    const result = applySourcePatches(graph, [patch(title.range)], { injectUids: true });

    expect(result.diagnostics).toEqual([]);
    expect(result.injectedUids).toEqual({ [injectedKey(title.range)]: "u_000001" });
    expect(result.files[entry]).toContain('<Title uid="u_000001">');
    expect(result.files[entry]).toContain(expected);
  });

  test("changes and takes away what stands behind the words, and leaves the rest of them", async () => {
    const source = '<Sequence id="main"><Storyline><Text uid="t">Hello<Typography fontSize={48} /></Text></Storyline></Sequence>';
    const set = async (text: string, backdrop: BackdropIntent | null) => {
      const result = applySourcePatches(await loadSource(text), [{ kind: "setBackdrop", target: { uid: "t" }, backdrop }]);
      expect(result.diagnostics).toEqual([]);
      return result.files[entry] ?? text;
    };
    const highlight = await set(source, { kind: "highlight", color: "#ffd60a", corners: 0.16, spacing: 0.22 });
    expect(highlight).toContain('<Backdrop kind="highlight" color="#ffd60a" corners={0.16} spacing={0.22} />');
    const card = await set(highlight, { kind: "card", color: "#0c0a09", corners: 0, spacing: 0.5 });
    expect(card.match(/<Backdrop/g)).toHaveLength(1);
    expect(card).toContain('<Backdrop kind="card" color="#0c0a09" corners={0} spacing={0.5} />');
    const bare = await set(card, null);
    expect(bare).not.toContain("Backdrop");
    expect(bare).toContain("Hello");
    expect(bare).toContain("<Typography fontSize={48} />");
    expect(await set(bare, null)).toBe(bare);
  });

  test("diagnoses intent patches that provide both uid and target or neither", async () => {
    const source = '<Sequence id="main"><Storyline><Title uid="title_1" /></Storyline></Sequence>';
    const graph = await loadSource(source);
    const patches: SourcePatch[] = JSON.parse(
      JSON.stringify([
        { kind: "setTransform", uid: "title_1", target: { uid: "title_1" }, transform: { x: 1 } },
        { kind: "setTypography", typography: { fontSize: 24 } },
        { kind: "setKeyframes", uid: "title_1", target: { uid: "title_1" }, property: "opacity", keys: [] }
      ])
    );

    const result = applySourcePatches(graph, patches);

    expect(result.files).toEqual({});
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "VML_PATCH_ADDRESS", severity: "error" }),
      expect.objectContaining({ code: "VML_PATCH_ADDRESS", severity: "error" }),
      expect.objectContaining({ code: "VML_PATCH_ADDRESS", severity: "error" })
    ]);
  });

  test("replaces arbitrary source text", async () => {
    const source = lines([
      '<Sequence id="main">',
      '  <Storyline><Title>old words</Title></Storyline>',
      '</Sequence>'
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "replaceText", range: textRange(source, "old words"), text: "new words" }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain("<Title>new words</Title>");
  });

  test("inserts markup before a storyline closing tag with workspace formatting", async () => {
    const source = lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip uid="clip_1" ref="a" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "insertMarkup", sequenceId: "main", slot: "storyline", markup: '<Gap duration="1s" />' }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toBe(lines([
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip uid="clip_1" ref="a" />',
      '    <Gap duration="1s" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]));
  });

  test("inserts markup at a beforeOperationId element start offset", async () => {
    const source = '<Sequence id="main"><Storyline><Clip ref="a" /><Clip ref="b" /></Storyline></Sequence>';
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "insertMarkup", sequenceId: "main", slot: "storyline", beforeOperationId: "main:1", markup: '<Gap duration="1s" />' }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toBe('<Sequence id="main"><Storyline><Clip ref="a" />\n    <Gap duration="1s" />\n  <Clip ref="b" /></Storyline></Sequence>');
  });

  test("injects deterministic first-attribute uids without collisions", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip uid="u_000001" ref="a" />',
      '    <Clip ref="a" />',
      '    <Clip ref="a" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);
    const clips = allElements(graph).filter((element) => element.name === "Clip");
    const firstTarget = clips[1];
    const secondTarget = clips[2];
    if (!firstTarget || !secondTarget) throw new Error("missing target clips");

    const patches = [
      { kind: "setAttribute" as const, target: { sourceRange: firstTarget.range }, name: "opacity", value: { kind: "literal" as const, value: 0.5 } },
      { kind: "setAttribute" as const, target: { sourceRange: secondTarget.range }, name: "fit", value: { kind: "string" as const, value: "contain" } }
    ];
    const first = applySourcePatches(graph, patches, { injectUids: true });
    const second = applySourcePatches(graph, patches, { injectUids: true });

    expect(first).toEqual(second);
    expect(first.diagnostics).toEqual([]);
    expect(first.injectedUids).toEqual({
      [injectedKey(firstTarget.range)]: "u_000002",
      [injectedKey(secondTarget.range)]: "u_000003"
    });
    expect(first.files[entry]).toContain('<Clip uid="u_000002" ref="a" opacity={0.5} />');
    expect(first.files[entry]).toContain('<Clip uid="u_000003" ref="a" fit="contain" />');
  });

  test("injects one uid when batching two attributes on the same uid-less element", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip ref="a" range="0s..1s" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);
    const clip = firstElement(graph, "Clip");

    const result = applySourcePatches(graph, [
      { kind: "setAttribute", target: { sourceRange: clip.range }, name: "lut", value: { kind: "string", value: "./luts/look.cube" } },
      { kind: "setAttribute", target: { sourceRange: clip.range }, name: "lutIntensity", value: { kind: "literal", value: 0.5 } }
    ], { injectUids: true });
    const patched = result.files[entry];
    if (!patched) throw new Error("missing patched entry");

    expect(result.diagnostics).toEqual([]);
    expect(result.injectedUids).toEqual({ [injectedKey(clip.range)]: "u_000001" });
    expect((patched.match(/\buid=/g) ?? [])).toHaveLength(1);
    expect(patched).toContain('<Clip uid="u_000001" ref="a" range="0s..1s"');
    expect(patched).toContain('lut="./luts/look.cube"');
    expect(patched).toContain("lutIntensity={0.5}");
    expect(compile(await loadSource(patched)).sequences[0]?.operations[0]?.visual?.lut).toEqual({ file: "./luts/look.cube", intensity: 0.5 });
  });

  test("inserts a <Captions> declaration into the connected slot", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Clip uid="clip_1" ref="a" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "insertMarkup", sequenceId: "main", slot: "connected", markup: '<Captions component="captions" wordsPerChunk={3} />' }
    ]);
    const patched = result.files[entry];
    if (!patched) throw new Error("missing patched entry");

    expect(result.diagnostics).toEqual([]);
    expect(patched).toContain('  </Storyline>\n  <Captions component="captions" wordsPerChunk={3} />\n</Sequence>');
    expect(compile(await loadSource(patched), assetFacts).sequences[0]?.captions).toMatchObject({ component: "captions", wordsPerChunk: 3 });
  });

  test("rewrites a <Captions> attribute by sourceRange and injects a uid the plan reports", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Captions component="captions" wordsPerChunk={1} />',
      '  <Storyline>',
      '    <Clip uid="clip_1" ref="a" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);
    const declaration = firstElement(graph, "Captions");

    const result = applySourcePatches(
      graph,
      [{ kind: "setAttribute", target: { sourceRange: declaration.range }, name: "wordsPerChunk", value: { kind: "literal", value: 4 } }],
      { injectUids: true }
    );
    const patched = result.files[entry];
    if (!patched) throw new Error("missing patched entry");

    expect(result.diagnostics).toEqual([]);
    expect(patched).toContain('<Captions uid="u_000001" component="captions" wordsPerChunk={4} />');
    expect(compile(await loadSource(patched), assetFacts).sequences[0]?.captions).toMatchObject({ uid: "u_000001", wordsPerChunk: 4 });
  });

  test("removes a <Captions> declaration", async () => {
    const source = lines([
      '<Asset id="a" file="./a.mov" />',
      '<Sequence id="main">',
      '  <Captions uid="cap_1" component="captions" />',
      '  <Storyline>',
      '    <Clip uid="clip_1" ref="a" />',
      '  </Storyline>',
      '</Sequence>',
      ''
    ]);
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [{ kind: "removeElement", target: { uid: "cap_1" } }]);
    const patched = result.files[entry];
    if (!patched) throw new Error("missing patched entry");

    expect(result.diagnostics).toEqual([]);
    expect(patched).not.toContain("<Captions");
    expect(compile(await loadSource(patched), assetFacts).sequences[0]?.captions).toBeUndefined();
  });

  test("materializes shorthand Transcript when inserting before an interior segment", async () => {
    const source = lines([
      'import Interview from "./interview.vmlt"',
      '<Asset id="talking" file="./talking.mov" transcript="./interview.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={Interview} />',
      '  </Storyline>',
      '</Sequence>'
    ]);
    const graph = await loadSource(source, {
      [transcript]: '<Segment id="alpha">Alpha</Segment><Segment id="beta">Beta</Segment>'
    });

    const result = applySourcePatches(graph, [
      { kind: "insertMarkup", sequenceId: "main", slot: "storyline", beforeOperationId: "main:beta", markup: '<Clip ref="talking" range="0s..1s" uid="inserted" />' }
    ], { injectUids: true });
    const repeated = applySourcePatches(graph, [
      { kind: "insertMarkup", sequenceId: "main", slot: "storyline", beforeOperationId: "main:beta", markup: '<Clip ref="talking" range="0s..1s" uid="inserted" />' }
    ], { injectUids: true });

    expect(result.diagnostics).toEqual([]);
    expect(repeated.files).toEqual(result.files);
    expect(result.injectedUids).toBeUndefined();
    expect(result.files[entry]).toContain(
      [
        '<Clip ref="talking" segment="alpha" uid="ln_alpha" />',
        '    <Clip ref="talking" range="0s..1s" uid="inserted" />',
        '    <Clip ref="talking" segment="beta" uid="ln_beta" />'
      ].join("\n")
    );
  });

  test("materializes shorthand Transcript when setting a segment clip's attribute", async () => {
    const source = lines([
      'import Interview from "./interview.vmlt"',
      '<Asset id="talking" file="./talking.mov" transcript="./interview.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={Interview} />',
      '  </Storyline>',
      '</Sequence>'
    ]);
    const graph = await loadSource(source, {
      [transcript]: '<Segment id="alpha">Alpha</Segment><Segment id="beta">Beta</Segment>'
    });
    const facts = {
      assets: { talking: { duration: "2s" } },
      transcripts: {
        [transcript]: {
          words: [
            { text: "Alpha", start: rational(0), end: rational(1) },
            { text: "Beta", start: rational(1), end: rational(2) }
          ]
        }
      }
    };
    const [alpha, beta] = compile(graph, facts).sequences[0]!.operations;
    const target = (operation: typeof alpha) => ({ sourceRange: operation!.sourceMap, ...(operation!.uid ? { uid: operation!.uid } : {}) });

    const result = applySourcePatches(graph, [
      { kind: "setAttribute", target: target(beta), name: "captions", value: { kind: "string", value: "off" } },
      { kind: "setAttribute", target: target(alpha), name: "audio", value: { kind: "string", value: "off" } }
    ], { injectUids: true });

    expect(result.diagnostics).toEqual([]);
    expect(result.injectedUids).toBeUndefined();
    expect(result.files[entry]).toContain(
      [
        '<Clip ref="talking" segment="alpha" uid="ln_alpha" audio="off" />',
        '    <Clip ref="talking" segment="beta" uid="ln_beta" captions="off" />'
      ].join("\n")
    );
    const patched = await loadSource(result.files[entry]!, { [transcript]: '<Segment id="alpha">Alpha</Segment><Segment id="beta">Beta</Segment>' });
    expect(compile(patched, facts).sequences[0]!.operations.map((operation) => operation.captionsOn)).toEqual([undefined, false]);
  });

  test("spells out a shorthand segment with an authored uid instead of editing its transcript", async () => {
    const source = lines([
      'import Interview from "./interview.vmlt"',
      '<Asset id="talking" file="./talking.mov" transcript="./interview.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={Interview} />',
      '  </Storyline>',
      '</Sequence>'
    ]);
    const segments = '<Segment id="alpha">Alpha</Segment><Segment id="beta" uid="seg_b">Beta</Segment>';
    const graph = await loadSource(source, { [transcript]: segments });
    const shorthand = firstElement(graph, "Transcript");

    const result = applySourcePatches(graph, [
      { kind: "setAttribute", target: { sourceRange: shorthand.range, uid: "seg_b" }, name: "audio", value: { kind: "string", value: "off" } }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[transcript]).toBeUndefined();
    expect(result.files[entry]).toContain('<Clip ref="talking" segment="beta" uid="seg_b" audio="off" />');
  });

  test("keeps the rest of a batch on target after spelling out a shorthand", async () => {
    const second = projectFile(root, "second.vmlt");
    const source = lines([
      'import Interview from "./interview.vmlt"',
      'import Second from "./second.vmlt"',
      '<Asset id="talking" file="./talking.mov" transcript="./interview.vmlt" />',
      '<Asset id="other" file="./other.mov" transcript="./second.vmlt" />',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={Interview} />',
      '    <Transcript ref={Second} />',
      '  </Storyline>',
      '  <Title on="alpha">Later</Title>',
      '</Sequence>'
    ]);
    const graph = await loadSource(source, {
      [transcript]: '<Segment id="alpha">Alpha</Segment>',
      [second]: '<Segment id="gamma">Gamma</Segment>'
    });
    const [first, last] = allElements(graph).filter((element) => element.name === "Transcript");
    const title = firstElement(graph, "Title");

    const result = applySourcePatches(graph, [
      { kind: "setAttribute", target: { sourceRange: last!.range, uid: "ln_gamma" }, name: "audio", value: { kind: "string", value: "off" } },
      { kind: "setAttribute", target: { sourceRange: first!.range, uid: "ln_alpha" }, name: "captions", value: { kind: "string", value: "off" } },
      { kind: "setAttribute", target: { sourceRange: title.range }, name: "offset", value: { kind: "string", value: "1s" } }
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain('<Clip ref="talking" segment="alpha" uid="ln_alpha" captions="off" />');
    expect(result.files[entry]).toContain('<Clip ref="other" segment="gamma" uid="ln_gamma" audio="off" />');
    expect(result.files[entry]).toContain('<Title on="alpha" offset="1s">Later</Title>');
  });

  test("diagnoses unknown targets", async () => {
    const source = '<Sequence id="main"><Storyline /></Sequence>';
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "setAttribute", target: { uid: "missing" }, name: "fit", value: { kind: "string", value: "cover" } }
    ]);

    expect(result.files).toEqual({});
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "VML_PATCH_TARGET", severity: "error" })
    ]);
  });

  test("throws when a computed move edit targets a transcript file", async () => {
    const source = lines([
      'import Interview from "./interview.vmlt"',
      '<Sequence id="main">',
      '  <Storyline>',
      '    <Transcript ref={Interview} />',
      '  </Storyline>',
      '</Sequence>'
    ]);
    const graph = await loadSource(source, {
      [transcript]: '<Segment id="alpha">Alpha</Segment>'
    });
    const segment = firstElement(graph, "Segment");

    expect(() =>
      applySourcePatches(graph, [
        { kind: "moveElement", target: { sourceRange: segment.range }, destinationOffset: segment.range.end.offset }
      ])
    ).toThrow("Computed move edits cannot target .vmlt files.");
  });

  test("diagnoses overlapping same-file edits and drops the later edit", async () => {
    const source = '<Sequence id="main"><Storyline><Title>abcdef</Title></Storyline></Sequence>';
    const graph = await loadSource(source);

    const result = applySourcePatches(graph, [
      { kind: "replaceText", range: textRange(source, "bcd"), text: "X" },
      { kind: "replaceText", range: textRange(source, "cd"), text: "Y" }
    ]);

    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "VML_PATCH_OVERLAP", severity: "error" })
    ]);
    expect(result.files[entry]).toContain("<Title>aXef</Title>");
  });

  test("rejects same-file moveElement batches with other user patches", async () => {
    const source = '<Sequence id="main"><Storyline><Clip uid="first" ref="a" /><Clip uid="second" ref="b" /></Storyline></Sequence>';
    const graph = await loadSource(source);
    const first = elementByUid(graph, "first");

    const result = applySourcePatches(graph, [
      { kind: "moveElement", target: { uid: "second" }, destinationOffset: first.range.start.offset },
      { kind: "replaceText", range: textRange(source, "ref=\"a\""), text: 'ref="c"' }
    ]);

    expect(result.files).toEqual({});
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "VML_PATCH_MOVE_BATCH", severity: "error" })
    ]);
  });
});

describe("applySourcePatches on a self-closing element written more than once", () => {
  const source = lines([
    '<Asset id="a" file="./a.mov" />',
    '<Sequence id="main">',
    '  <Storyline>',
    '    <Clip uid="clip_1" ref="a" range="0s..2s" />',
    '    <Clip ref="a" range="2s..4s" />',
    '  </Storyline>',
    '</Sequence>',
    ''
  ]);

  test("gives it each child and attribute in one batch", async () => {
    const graph = await loadSource(source);
    const second = elementByUid(graph, "clip_1");
    const plain = allElements(graph).filter((element) => element.name === "Clip")[1]!;

    const result = applySourcePatches(graph, [
      { kind: "setTransform", target: { uid: "clip_1" }, transform: { scale: 1.2 }, animations: [{ property: "transform.x", domain: "local", keys: [{ at: rational(0), value: 0 }, { at: rational(1), value: 0.1 }] }] },
      { kind: "setColor", target: { uid: "clip_1" }, color: { exposure: 0.5 } },
      { kind: "setAttribute", target: { uid: "clip_1" }, name: "fit", value: { kind: "string", value: "contain" } },
      { kind: "setTransform", target: { sourceRange: plain.range }, transform: { scale: 1.2 } },
      { kind: "setColor", target: { sourceRange: plain.range }, color: { exposure: 0.5 } }
    ]);

    expect(second.selfClosing).toBe(true);
    expect(result.diagnostics).toEqual([]);
    const text = result.files[entry]!;
    expect(text).toContain('<Clip uid="clip_1" ref="a" range="0s..2s" fit="contain">');
    expect(text).toContain('<Transform scale={1.2} />');
    expect(text).toContain('<Animate property="transform.x">');
    expect(text).toContain('<Color exposure={0.5} />');
    const after = await loadSource(text);
    const compiled = compile(after, assetFacts).sequences[0]!.operations;
    expect(compiled.map((operation) => operation.transform?.scale)).toEqual([1.2, 1.2]);
    expect(compiled[0]!.animations?.map((animation) => animation.property)).toEqual(["transform.x"]);
    expect(compiled[0]!.visual?.fit).toBe("contain");
    expect(compiled.map((operation) => operation.visualEffects?.some((effect) => effect.kind === "color"))).toEqual([true, true]);
  });

  test("gives it a transform with keyframes from one patch", async () => {
    const graph = await loadSource(source);
    const result = applySourcePatches(graph, [
      { kind: "setTransform", target: { uid: "clip_1" }, transform: { x: 0.2 }, animations: [{ property: "transform.scale", domain: "local", keys: [{ at: rational(0), value: 1 }, { at: rational(1), value: 2 }] }] }
    ]);

    expect(result.diagnostics).toEqual([]);
    const compiled = compile(await loadSource(result.files[entry]!), assetFacts).sequences[0]!.operations[0]!;
    expect(compiled.transform?.x).toBe(0.2);
    expect(compiled.animations?.[0]?.keys.map((key) => key.value)).toEqual([1, 2]);
  });

  test("leaves a single child insertion as it was", async () => {
    const graph = await loadSource(source);
    const result = applySourcePatches(graph, [{ kind: "setTransform", target: { uid: "clip_1" }, transform: { x: 0.2 } }]);

    expect(result.files[entry]).toContain(lines([
      '    <Clip uid="clip_1" ref="a" range="0s..2s">',
      '      <Transform x={0.2} />',
      '    </Clip>'
    ]));
  });
});

test("pastes a large mixed selection in original coordinates without opening untouched tags", async () => {
  const rows = Array.from({ length: 150 }, (_, i) => `    <Clip uid="shot_${i}" ref="a" range="0s..2s" class="push-in"${" ".repeat(i % 4)}/>`);
  const graph = await loadSource(lines(['<Asset id="a" file="./a.mov"/>', '<Sequence id="main"><Storyline>', ...rows, '</Storyline></Sequence>']));
  const clips = allElements(graph).filter((element) => element.name === "Clip");
  const patches = clips.flatMap((element, i): SourcePatch[] => {
    const target = { sourceRange: element.range };
    if (i % 5 === 0) return [
      { kind: "setKeyframes", target, property: "opacity", keys: [] },
      { kind: "setColor", target, color: null }
    ];
    return [
      { kind: "setAttribute", target, name: "opacity", value: { kind: "literal", value: 0.5 } },
      { kind: "setTransform", target: i % 2 ? { uid: `shot_${i}` } : target, transform: { x: i / 1000 },
        animations: [{ property: "transform.y", domain: "local", keys: [{ at: rational(0), value: 0 }, { at: rational(1), value: 0.1 }] }] },
      { kind: "setColor", target, color: { exposure: 0.5 } }
    ];
  });
  const result = applySourcePatches(graph, patches.reverse());
  expect(result.diagnostics).toEqual([]);
  const text = result.files[entry]!;
  const after = compile(await loadSource(text), assetFacts).sequences[0]!.operations;
  expect(after).toHaveLength(rows.length);
  for (const [i, op] of after.entries()) {
    if (i % 5 === 0) expect(text).toContain(rows[i]!);
    else {
      expect(op.uid).toBe(`shot_${i}`);
      expect(op.transform?.x).toBe(i / 1000);
      expect(op.animations?.[0]?.property).toBe("transform.y");
      expect(op.visual?.opacity).toBe(0.5);
      expect(op.visualEffects?.[0]?.kind).toBe("color");
    }
  }
});
