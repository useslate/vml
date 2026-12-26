import { describe, expect, test } from "vitest";
import { applySourcePatches, buildContext, compile, exportFcpXml, exportPremiereXml, explain, loadProject, lowerTimelinePatch, toNumber, type HostFacts } from "../src/index.js";
import { editorialDiagnostics } from "../src/editorial.js";
import { memoryHost } from "./helpers.js";

// The root owns a beat `hit` at 5s; the subcomp before it exports a beat of the same name at 1s.
const WORDS = ["so", "alpha", "so", "beta", "so", "gamma", "so", "delta"];
const files = {
  "/project/main.vml": [
    `import Child from "./child.vml"`,
    `<Asset id="take" file="./take.mov" transcript="./take.vmlt" />`,
    `<Sequence id="main"><Storyline><Child /><Clip id="own" ref="take" range="4s..5s" block="own" /><Clip ref="take" range="5s..8s" block="last" /></Storyline><Beat id="hit" at="5s" /><Component name="Card" on="hit" offset="0.1s" duration="1s" /></Sequence>`
  ].join("\n"),
  "/project/child.vml": `<Sequence id="child"><Storyline><Clip ref="take" range="0s..4s" block="child" /></Storyline><Beat id="hit" at="1s" export={true} /></Sequence>`,
  "/project/take.vmlt": WORDS.join(" ")
};
const facts: HostFacts = {
  assets: { take: { duration: "8s" } },
  transcripts: { "/project/take.vmlt": { words: WORDS.map((text, index) => ({ text, start: { num: index, den: 1 }, end: { num: 2 * index + 1, den: 2 } })) } }
};

function cardStart(plan: ReturnType<typeof compile>): number | undefined {
  const card = plan.sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.kind === "component");
  return card ? toNumber(card.start) : undefined;
}

describe("a name the root has itself, lent too by a subcomp", () => {
  test("explain names the root's own anchor, as the compiler resolves it", async () => {
    const graph = await loadProject("/project/main.vml", memoryHost(files));
    const context = buildContext(graph, facts);
    for (const id of ["hit", "main.hit"]) {
      const explained = explain(context, id);
      expect(explained.hook?.source.file).toBe("/project/main.vml");
      expect(explained.hook && toNumber(explained.hook.range.start)).toBe(5);
    }
  });

  test("the editorial fix starts an overlay on the cut, counting from the root's own anchor", async () => {
    const graph = await loadProject("/project/main.vml", memoryHost(files));
    const plan = compile(graph, facts);
    expect(cardStart(plan)).toBeCloseTo(5.1);
    const fixes = editorialDiagnostics(plan, facts).filter((diagnostic) => diagnostic.code === "VML_OVERLAY_STARTS_AFTER_CUT").flatMap((diagnostic) => diagnostic.fix ?? []);
    expect(fixes.length).toBeGreaterThan(0);
    const applied = applySourcePatches(graph, fixes);
    const fixed = compile(await loadProject("/project/main.vml", memoryHost({ ...files, ...applied.files })), facts);
    expect(cardStart(fixed)).toBe(5);
  });
});

describe("a clip with an id that plays a segment", () => {
  const segments = {
    "/project/main.vml": `<Asset id="take" file="./take.mov" transcript="./take.vmlt"/><Sequence id="main"><Storyline><Clip id="one" ref="take" segment="first"/><Clip id="two" ref="take" segment="last"/></Storyline><Title on="last" duration="1s">Named by its segment</Title></Sequence>`,
    "/project/take.vmlt": `<Segment id="first">one two three four</Segment><Segment id="last">five six seven eight</Segment>`
  };
  const words = "one two three four five six seven eight".split(" ");
  const segmentFacts: HostFacts = {
    assets: { take: { duration: "8s" } },
    transcripts: { "/project/take.vmlt": { words: words.map((text, index) => ({ text, start: { num: index, den: 1 }, end: { num: index + 1, den: 1 } })) } }
  };

  test("is anchored to by its id, whichever of its names an item hangs on, so export finds it", async () => {
    const plan = compile(await loadProject("/project/main.vml", memoryHost(segments)), segmentFacts);
    const title = plan.sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.kind === "title");
    expect(title?.anchorId).toBe("main:two");
    expect(exportFcpXml(plan, { sequenceId: "main", assetSrc: { take: "/tmp/take.mov" } }).content).toContain("Named by its segment");
  });

  test("leaves its segment's name to a beat, a paragraph or another item that has it, as on main", async () => {
    for (const named of [`<Beat id="last" at="1s"/>`, `<Title on="last" duration="1s">Plain</Title>`]) {
      const story = named.startsWith("<Beat") ? `<Clip id="one" ref="take" segment="first"/><Clip id="two" ref="take" segment="last"/>` : `<Clip id="one" ref="take" segment="first" block="last"/><Clip id="two" ref="take" segment="last"/>`;
      const source = `<Asset id="take" file="./take.mov" transcript="./take.vmlt"/><Sequence id="main"><Storyline>${story}</Storyline>${named}<Title on="last" duration="1s">Which</Title></Sequence>`;
      const plan = compile(await loadProject("/project/main.vml", memoryHost({ ...segments, "/project/main.vml": source })), segmentFacts);
      const which = plan.sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.kind === "title" && operation.text === "Which");
      // The beat at 1s, or the paragraph the first clip plays at 0s: never the second clip at 4s.
      expect(which && toNumber(which.start)).toBe(named.startsWith("<Beat") ? 1 : 0);
    }
  });

  test("moved off the storyline, hangs on a neighbour's id, as before segments named it too", async () => {
    const graph = await loadProject("/project/main.vml", memoryHost(segments));
    const plan = compile(graph, segmentFacts);
    const moved = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "moveItem", sequenceId: "main", operationId: "main:one", frame: 90, toTrack: "connected" }));
    expect(moved.files["/project/main.vml"]).toContain(`<Clip id="one" ref="take" on="two"`);
  });
});

describe("what hangs on a name a subcomp lends", () => {
  const take = "/project/take.vmlt";
  const child = `<Sequence id="child"><Storyline><Clip id="one" ref="take" segment="first"/></Storyline></Sequence>`;
  const lentFacts: HostFacts = {
    assets: { take: { duration: "8s" }, b: { duration: "8s" } },
    transcripts: { [take]: { words: "one two three four five six seven eight".split(" ").map((text, index) => ({ text, start: { num: index, den: 1 }, end: { num: index + 1, den: 1 } })) } }
  };
  const sources = (storyline: string, connected: string) => ({
    "/project/main.vml": `import Child from "./child.vml"\n<Asset id="take" file="./take.mov" transcript="./take.vmlt"/><Asset id="b" file="./b.mov"/><Sequence id="main"><Storyline>${storyline}</Storyline>${connected}</Sequence>`,
    "/project/child.vml": child,
    [take]: `<Segment id="first">one two three four five six seven eight</Segment>`
  });

  test("exports to Final Cut, connected where the subcomp plays it, whichever way it is named", async () => {
    for (const on of ["first", "nested.first", "nested"]) {
      const plan = compile(await loadProject("/project/main.vml", memoryHost(sources(`<Child id="nested"/>`, `<Clip ref="b" on="${on}" range="0s..1s"/>`))), lentFacts);
      const exported = exportFcpXml(plan, { sequenceId: "main", assetSrc: { take: "/tmp/take.mov", b: "/tmp/b.mov" } });
      expect([...exported.content.matchAll(/<asset-clip[^>]*name="([^"]*)"/g)].map((match) => match[1])).toEqual(["main:0/child:one", "main:connected:0"]);
      expect(exported.unsupported).toEqual([]);
    }
  });

  test("the editorial fix starts it on the cut, counting from the name it hangs on, not an id the parent shares", async () => {
    const files = sources(`<Clip id="one" ref="take" range="0s..4s"/><Child id="nested"/>`, `<Clip ref="b" on="first" offset="0.5s" range="1s..2s"/>`);
    const graph = await loadProject("/project/main.vml", memoryHost(files));
    const plan = compile(graph, lentFacts);
    const overlay = () => plan.sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.track === "connected");
    expect(toNumber(overlay()!.start)).toBe(4.5);
    const fixes = editorialDiagnostics(plan, lentFacts).filter((diagnostic) => diagnostic.code === "VML_OVERLAY_STARTS_AFTER_CUT").flatMap((diagnostic) => diagnostic.fix ?? []);
    const fixed = compile(await loadProject("/project/main.vml", memoryHost({ ...files, ...applySourcePatches(graph, fixes).files })), lentFacts);
    const start = fixed.sequences.find((sequence) => sequence.id === "main")?.operations.find((operation) => operation.track === "connected")?.start;
    expect(start && toNumber(start)).toBe(4);
  });
});

describe("native export of connected items", () => {
  const exportFacts: HostFacts = { assets: { take: { duration: "12s" }, b: { duration: "12s" } } };
  const options = { sequenceId: "main", assetSrc: { take: "/tmp/take.mov", b: "/tmp/b.mov" } };
  const assets = `<Asset id="take" file="./take.mov"/><Asset id="b" file="./b.mov"/>`;

  test("Premiere keeps an overlay over a disabled clip, as on main: its tracks need no parent", async () => {
    const source = `${assets}<Sequence id="main"><Storyline><Clip id="off" ref="take" range="0s..4s" enabled={false}/><Clip id="own" ref="take" range="4s..8s"/></Storyline><Beat id="hit" at="1s"/><Clip ref="b" on="hit" range="0s..1s"/></Sequence>`;
    const plan = compile(await loadProject("/project/main.vml", memoryHost({ "/project/main.vml": source })), exportFacts);
    expect(exportPremiereXml(plan, options).content).toContain("src=b;");
  });

  test("Final Cut reports footage hung on a subcomp with no clip where it starts, never drops it silently", async () => {
    const files = {
      "/project/main.vml": `import Child from "./child.vml"\n${assets}<Sequence id="main"><Storyline><Child id="nested"/></Storyline><Clip ref="b" on="hello" range="0s..1s"/></Sequence>`,
      "/project/child.vml": `<Sequence id="child"><Storyline><Title id="card" duration="4s">Hello</Title></Storyline><Beat id="hello" at="1s" export={true}/></Sequence>`
    };
    const exported = exportFcpXml(compile(await loadProject("/project/main.vml", memoryHost(files)), exportFacts), options);
    expect(exported.content).not.toContain("src=b;");
    expect(exported.unsupported.join(" ")).toContain("main:connected:0");
  });

  test("Final Cut reports footage hung on a connected title, or on a subcomp that plays nothing, never drops it silently", async () => {
    const cases = [
      { "/project/main.vml": `${assets}<Sequence id="main"><Storyline><Clip id="base" ref="take" range="0s..4s"/></Storyline><Title id="card" on="base" duration="4s">Card</Title><Clip ref="b" on="card" range="0s..1s"/></Sequence>` },
      {
        "/project/main.vml": `import Child from "./child.vml"\n${assets}<Sequence id="main"><Storyline><Child id="nested"/></Storyline><Clip ref="b" on="hello" range="0s..1s"/></Sequence>`,
        "/project/child.vml": `<Sequence id="child"><Storyline><Clip ref="take" range="0s..4s" enabled={false}/></Storyline><Beat id="hello" at="1s" export={true}/></Sequence>`
      }
    ];
    for (const files of cases) {
      const plan = compile(await loadProject("/project/main.vml", memoryHost(files)), exportFacts);
      const exported = exportFcpXml(plan, options);
      const footage = plan.sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.source?.assetId === "b")!;
      expect(exported.content).not.toContain("src=b;");
      expect(exported.unsupported.join(" ")).toContain(footage.id);
    }
  });
});

describe("a subcomp split in two windows", () => {
  test("anchors what hangs on a paragraph both windows play to the window it starts in", async () => {
    const files = {
      "/project/main.vml": `import Child from "./child.vml"\n<Asset id="take" file="take.mov"/><Asset id="b" file="b.mov"/><Sequence id="main" fps="30"><Storyline><Child id="a" range="0s..4s"/><Child id="b" range="4s..8s"/></Storyline><Clip ref="b" on="p" offset="1s" range="0s..1s"/></Sequence>`,
      "/project/child.vml": `<Sequence id="child"><Storyline><Clip ref="take" block="p" range="0s..8s"/></Storyline></Sequence>`
    };
    const plan = compile(await loadProject("/project/main.vml", memoryHost(files)), { assets: { take: { duration: "12s" }, b: { duration: "12s" } } });
    const overlay = plan.sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.track === "connected")!;
    expect(overlay.anchorId).toBe("main:a");
  });
});

