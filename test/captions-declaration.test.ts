import { describe, expect, test } from "vitest";
import {
  check,
  compile,
  exportFcpXml,
  loadProject,
  rational,
  toRenderGraph,
  type HostFacts,
  type ProjectGraph,
  type SourceRange,
  type VmlElement
} from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "interview.vmlt");

async function compileSource(source: string): Promise<ProjectGraph> {
  return loadProject(
    entry,
    memoryHost(
      {
        [entry]: `import Interview from "./interview.vmlt"\n${source}`,
        [transcript]: `<Segment id="hook">hello world</Segment>`
      },
      root
    )
  );
}

const transcriptedFacts: HostFacts = {
  assets: { talking: { duration: "10s" } },
  transcripts: {
    [transcript]: {
      words: [
        { text: "hello", start: rational(0), end: rational(1, 2) },
        { text: "world", start: rational(1, 2), end: rational(1) }
      ]
    }
  }
};

function transcriptedSource(declaration: string): string {
  return [
    `<Asset id="talking" file="./talking.mov" transcript="./interview.vmlt" />`,
    `<Sequence id="main">`,
    declaration,
    `  <Storyline>`,
    `    <Transcript ref={Interview} />`,
    `  </Storyline>`,
    `</Sequence>`
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

function captionsRange(graph: ProjectGraph): SourceRange {
  const nodes = graph.documents.get(entry)?.nodes ?? [];
  const sequence = nodes.find((node): node is VmlElement => node.kind === "element" && node.name === "Sequence");
  const declaration = sequence?.children.find((node): node is VmlElement => node.kind === "element" && node.name === "Captions");
  if (!declaration) {
    throw new Error("missing <Captions> declaration");
  }
  return declaration.range;
}

describe("<Captions> declaration", () => {
  test("compiles component, chunking, and extra attributes as props", async () => {
    const graph = await compileSource(
      [
        `<Sequence id="main">`,
        `  <Captions component="captions" wordsPerChunk={2} accent="#fff" />`,
        `  <Storyline>`,
        `    <Title>hello</Title>`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    );
    const plan = compile(graph);

    expect(check(graph)).toEqual([]);
    expect(plan.diagnostics ?? []).toEqual([]);
    expect(plan.sequences[0]?.captions).toEqual({
      component: "captions",
      wordsPerChunk: 2,
      defaultOn: true,
      props: { accent: "#fff" },
      sourceMap: captionsRange(graph)
    });
  });

  test("defaults wordsPerChunk to one word per caption", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Captions component="captions" /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );

    expect(check(graph)).toEqual([]);
    expect(compile(graph).sequences[0]?.captions?.wordsPerChunk).toBe(1);
  });

  test("requires component", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Captions wordsPerChunk={2} /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );

    expect(check(graph).map((item) => item.code)).toContain("VML_REQUIRED_ATTR");
  });

  test("rejects a second declaration in the same sequence", async () => {
    const graph = await compileSource(
      [
        `<Sequence id="main">`,
        `  <Captions component="captions" />`,
        `  <Captions component="other" />`,
        `  <Storyline><Title>hello</Title></Storyline>`,
        `</Sequence>`
      ].join("\n")
    );

    expect(check(graph).map((item) => item.code)).toContain("VML_CAPTIONS_COUNT");
  });

  test("rejects a wordsPerChunk that is not an integer of at least one", async () => {
    const zero = await compileSource(
      `<Sequence id="main"><Captions component="captions" wordsPerChunk={0} /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );
    const text = await compileSource(
      `<Sequence id="main"><Captions component="captions" wordsPerChunk="two" /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );

    expect(check(zero).map((item) => item.code)).toContain("VML_CAPTIONS_WORDS_PER_CHUNK");
    expect(check(text).map((item) => item.code)).toContain("VML_CAPTIONS_WORDS_PER_CHUNK");
  });

  test("compiles maxChars and pauseBreak as paging, not props", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Captions component="captions" wordsPerChunk={4} maxChars={24} pauseBreak="400ms" /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );
    const off = await compileSource(
      `<Sequence id="main"><Captions component="captions" pauseBreak="off" /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );

    expect(check(graph)).toEqual([]);
    expect(compile(graph).sequences[0]?.captions).toMatchObject({ wordsPerChunk: 4, maxChars: 24, pauseBreak: rational(2, 5), props: {} });
    expect(check(off)).toEqual([]);
    expect(compile(off).sequences[0]?.captions).toMatchObject({ pauseBreak: false, props: {} });
  });

  test("captionsOffsetY moves every caption from where its component puts it, and isn't a prop; y and offsetY stay the component's own", async () => {
    const graph = await compileSource(transcriptedSource(`  <Captions component="captions" captionsOffsetY="-12.5%" y={0.66} offsetY={12} />`));
    expect(check(graph)).toEqual([]);
    const plan = compile(graph, transcriptedFacts);
    expect(plan.sequences[0]?.captions).toMatchObject({ offsetY: "-12.5%", props: { y: 0.66, offsetY: 12 } });
    const captions = toRenderGraph(plan, { sequenceId: "main" }).layers.filter((layer) => layer.kind === "caption");
    expect(captions.length).toBe(2);
    for (const caption of captions) {
      expect(caption.visual?.transform).toEqual({ y: "-12.5%" });
      expect(caption.component?.props).toEqual({ y: 0.66, offsetY: 12 });
    }
  });

  const captioned = (attributes: string) =>
    compileSource(`<Sequence id="main"><Captions component="captions" ${attributes} /><Storyline><Title>hello</Title></Storyline></Sequence>`);

  test("pauseBreak asks for pages by phrase, alone or after its pause, and refuses a word it doesn't know", async () => {
    const declared = async (value: string) => {
      const graph = await captioned(`pauseBreak="${value}"`);
      expect(check(graph)).toEqual([]);
      return compile(graph).sequences[0]?.captions;
    };
    expect(await declared("0.4s phrases")).toMatchObject({ pauseBreak: { num: 2, den: 5 }, breaks: "phrases", props: {} });
    expect(await declared("off phrases")).toMatchObject({ pauseBreak: false, breaks: "phrases" });
    expect(await declared("phrases")).toMatchObject({ breaks: "phrases" });
    expect(await declared("phrases")).not.toHaveProperty("pauseBreak");
    expect(await declared("0.4s")).not.toHaveProperty("breaks");
    for (const value of ["0.4s words", "phrases 0.4s", "0s phrases", ""]) {
      expect(check(await captioned(`pauseBreak="${value}"`)).map((item) => item.code), value).toContain("VML_CAPTIONS_PAUSE_BREAK");
    }
  });

  test("a project's own caption component keeps a prop of its own called breaks, and its pages", async () => {
    for (const [written, value] of [["{false}", false], ['"full"', "full"], ['"phrases"', "phrases"]] as const) {
      const graph = await captioned(`breaks=${written}`);
      expect(check(graph)).toEqual([]);
      const captions = compile(graph).sequences[0]?.captions;
      expect(captions).toMatchObject({ props: { breaks: value } });
      expect(captions).not.toHaveProperty("breaks");
    }
  });

  test("leaves maxChars and pauseBreak out of the plan when they are not written", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Captions component="captions" wordsPerChunk={3} /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );
    const captions = compile(graph).sequences[0]?.captions;

    expect(captions).not.toHaveProperty("maxChars");
    expect(captions).not.toHaveProperty("pauseBreak");
  });

  test("rejects a maxChars below one and a pauseBreak that is not a positive duration", async () => {
    const chars = await compileSource(
      `<Sequence id="main"><Captions component="captions" maxChars={0} /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );
    const pause = await compileSource(
      `<Sequence id="main"><Captions component="captions" pauseBreak="soon" /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );
    const zero = await compileSource(
      `<Sequence id="main"><Captions component="captions" pauseBreak="0s" /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );

    expect(check(chars).map((item) => item.code)).toContain("VML_CAPTIONS_MAX_CHARS");
    expect(check(pause).map((item) => item.code)).toContain("VML_CAPTIONS_PAUSE_BREAK");
    expect(check(zero).map((item) => item.code)).toContain("VML_CAPTIONS_PAUSE_BREAK");
  });

  test("rejects an identifier as a prop", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Captions component="captions" bad={Interview} /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );

    expect(check(graph).map((item) => item.code)).toContain("VML_CAPTIONS_PROP");
  });

  test("keeps uid out of the props bag", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Captions uid="u_1" component="captions" /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );
    const captions = compile(graph).sequences[0]?.captions;

    expect(check(graph)).toEqual([]);
    expect(captions?.uid).toBe("u_1");
    expect(captions?.props).toEqual({});
  });

  test("rejects children", async () => {
    const graph = await compileSource(
      [
        `<Sequence id="main">`,
        `  <Captions component="captions">`,
        `    <Caption>manual line</Caption>`,
        `  </Captions>`,
        `  <Storyline><Title>hello</Title></Storyline>`,
        `</Sequence>`
      ].join("\n")
    );

    expect(check(graph).map((item) => item.code)).toContain("VML_CAPTIONS_CHILDREN");
  });

  test("renders transcript captions through the declared component, and none without a declaration", async () => {
    const declared = await compileSource(transcriptedSource(`  <Captions component="captions" accent="#fff" />`));
    const undeclared = await compileSource(transcriptedSource(""));

    expect(check(declared, transcriptedFacts)).toEqual([]);

    const layers = toRenderGraph(compile(declared, transcriptedFacts), { sequenceId: "main" }).layers.filter(
      (layer) => layer.kind === "caption"
    );
    expect(layers.map((layer) => layer.text)).toEqual(["hello", "world"]);
    expect(layers.every((layer) => layer.component?.name === "captions")).toBe(true);
    expect(layers[0]?.component?.props).toEqual({ accent: "#fff" });

    expect(toRenderGraph(compile(undeclared, transcriptedFacts), { sequenceId: "main" }).layers.some((layer) => layer.kind === "caption")).toBe(
      false
    );
  });

  test("scopes captions per segment: default off with opt-in, default on with opt-out", async () => {
    async function captionTexts(declaration: string, segments: string): Promise<string[]> {
      const graph = await loadProject(
        entry,
        memoryHost(
          {
            [entry]: `import Interview from "./interview.vmlt"\n${transcriptedSource(declaration)}`,
            [transcript]: segments
          },
          root
        )
      );
      expect(check(graph, transcriptedFacts)).toEqual([]);
      return toRenderGraph(compile(graph, transcriptedFacts), { sequenceId: "main" })
        .layers.filter((layer) => layer.kind === "caption")
        .map((layer) => layer.text ?? "");
    }
    const split = (hello: string, world: string) => `<Segment id="a"${hello}>hello</Segment> <Segment id="b"${world}>world</Segment>`;

    expect(await captionTexts(`  <Captions component="captions" default="off" />`, split(` captions="on"`, ""))).toEqual(["hello"]);
    expect(await captionTexts(`  <Captions component="captions" />`, split("", ` captions="off"`))).toEqual(["hello"]);
    expect(await captionTexts(`  <Captions component="captions" default="off" />`, split("", ""))).toEqual([]);
  });

  test("captions only storyline speech, never a connected copy of the same A-roll", async () => {
    const graph = await compileSource(
      [
        `<Asset id="talking" file="./talking.mov" transcript="./interview.vmlt" />`,
        `<Sequence id="main">`,
        `  <Captions component="captions" />`,
        `  <Storyline>`,
        `    <Clip ref="talking" segment="hook" />`,
        `  </Storyline>`,
        `  <Clip ref="talking" segment="hook" on="hook" class="remove-background" />`,
        `</Sequence>`
      ].join("\n")
    );
    const captions = toRenderGraph(compile(graph, transcriptedFacts), { sequenceId: "main" }).layers.filter((layer) => layer.kind === "caption");

    expect(captions.map((layer) => layer.text)).toEqual(["hello", "world"]);
  });

  test("rejects a captions toggle that is not on or off", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Captions component="captions" default="sometimes" /><Storyline><Title>hello</Title></Storyline></Sequence>`
    );

    expect(check(graph).map((item) => item.code)).toContain("VML_CAPTIONS_TOGGLE");
  });

  test("native export emits caption items only when the sequence declares captions", async () => {
    const declared = await compileSource(transcriptedSource(`  <Captions component="captions" />`));
    const undeclared = await compileSource(transcriptedSource(""));

    expect(exportFcpXml(compile(declared, transcriptedFacts), { sequenceId: "main" }).content).toContain("caption:1;");
    expect(exportFcpXml(compile(undeclared, transcriptedFacts), { sequenceId: "main" }).content).not.toContain("caption:");
  });
});
