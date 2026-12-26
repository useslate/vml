import { describe, expect, test } from "vitest";
import {
  buildContext,
  check,
  compile,
  exportFcpXml,
  format,
  loadProject,
  parseDocument,
  rational,
  toRenderGraph
} from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

async function compileSource(source: string) {
  const entry = projectFile(root, "main.vml");
  const transcript = projectFile(root, "interview.vmlt");
  const graph = await loadProject(
    entry,
    memoryHost(
      {
        [entry]: `import Interview from "./interview.vmlt"\n${source}`,
        [transcript]: `<Segment id="hook">hello world</Segment>`
      },
      root
    )
  );
  return graph;
}

describe("<Component> grammar and compilation", () => {
  test("compiles a storyline component with string and JSON-literal props", async () => {
    const graph = await compileSource(
      [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Component name="lower-third" title="Dr. Vega" count={3} negative={-2} style={{"x":1,"on":true}} tags={["a","b"]} />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    );

    expect(check(graph)).toEqual([]);
    const op = compile(graph).sequences[0]?.operations[0];
    expect(op?.kind).toBe("component");
    expect(op?.component).toEqual({
      name: "lower-third",
      props: { title: "Dr. Vega", count: 3, negative: -2, style: { x: 1, on: true }, tags: ["a", "b"] }
    });
    // No explicit duration → 3s default (mirrors <Title>).
    expect(op?.duration).toEqual(rational(3));
  });

  test("compiles stable component element offsets outside serializable props", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Storyline><Component name="hud" elements={{"title":{"x":0.25,"y":-0.1}}} /></Storyline></Sequence>`
    );

    expect(check(graph)).toEqual([]);
    const op = compile(graph).sequences[0]?.operations[0];
    expect(op?.component).toEqual({
      name: "hud",
      props: {},
      elements: { title: { x: 0.25, y: -0.1 } }
    });
  });

  test("rejects malformed component element offsets", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Storyline><Component name="hud" elements={{"title":{"x":"bad","y":0}}} /></Storyline></Sequence>`
    );

    expect(check(graph).map((item) => item.code)).toContain("VML_COMPONENT_ELEMENTS");
  });

  test("honors an explicit duration", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Storyline><Component name="hero" duration="5s" /></Storyline></Sequence>`
    );
    expect(check(graph)).toEqual([]);
    expect(compile(graph).sequences[0]?.operations[0]?.duration).toEqual(rational(5));
  });

  test("places a connected component on a hook and surfaces it in editing context", async () => {
    const graph = await compileSource(
      [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Transcript ref={Interview} />`,
        `  </Storyline>`,
        `  <Component name="orbit" on="hook" />`,
        `</Sequence>`
      ].join("\n")
    );
    const facts = {
      transcripts: {
        interview: {
          words: [
            { text: "hello", start: rational(0), end: { num: 1, den: 2 } },
            { text: "world", start: { num: 1, den: 2 }, end: rational(1) }
          ]
        }
      }
    };

    expect(check(graph, facts)).toEqual([]);
    const op = compile(graph, facts).sequences[0]?.operations.find((candidate) => candidate.kind === "component");
    expect(op?.track).toBe("connected");
    expect(op?.component?.name).toBe("orbit");

    const connected = buildContext(graph, facts).connected.find((item) => item.kind === "component");
    expect(connected?.on).toBe("hook");
    expect(connected?.name).toBe("orbit");
  });

  test("compiles a clip-anchored component as a graphics render layer", async () => {
    const graph = await compileSource(
      [
        `<Asset id="sample" file="./sample.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip id="base" ref="sample" />`,
        `  </Storyline>`,
        `  <Component name="mission-hud" on="base" offset="1s" track="graphics" />`,
        `  <Component name="fixed-hud" on="base" duration="2s" track="graphics" />`,
        `</Sequence>`
      ].join("\n")
    );
    const facts = { assets: { sample: { duration: "4s" } } };
    const plan = compile(graph, facts);
    const component = plan.sequences[0]?.operations.find((operation) => operation.kind === "component" && operation.component?.name === "mission-hud");
    const fixed = plan.sequences[0]?.operations.find((operation) => operation.kind === "component" && operation.component?.name === "fixed-hud");

    expect(check(graph, facts)).toEqual([]);
    expect(component?.track).toBe("connected");
    expect(component?.trackId).toBe("graphics");
    expect(component?.anchorId).toBe("main:base");
    expect(component?.durationFromAnchor).toBe(true);
    expect(component?.start).toEqual(rational(1));
    expect(component?.duration).toEqual(rational(4));
    expect(fixed?.durationFromAnchor).toBeUndefined();
    expect(fixed?.duration).toEqual(rational(2));

    const layer = toRenderGraph(plan, { sequenceId: "main" }).layers.find((candidate) => candidate.kind === "component" && candidate.component?.name === "mission-hud");
    expect(layer?.timeline.trackId).toBe("graphics");
    expect(layer?.timeline.startFrame).toBe(30);
    expect(layer?.component?.name).toBe("mission-hud");
  });

  test("does not leak component placement attrs into serializable props", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Storyline><Component name="hud" track="graphics" tone="blue" /></Storyline></Sequence>`
    );
    const operation = compile(graph).sequences[0]?.operations[0];

    expect(operation?.trackId).toBe("graphics");
    expect(operation?.component?.props).toEqual({ tone: "blue" });
  });

  test("rejects duplicate explicit hook ids before anchors become ambiguous", async () => {
    const graph = await compileSource(
      [
        `<Asset id="sample" file="./sample.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip id="base" ref="sample" range="0s..1s" />`,
        `    <Title id="base">again</Title>`,
        `  </Storyline>`,
        `  <Component name="orbit" on="base" />`,
        `</Sequence>`
      ].join("\n")
    );

    expect(check(graph).map((item) => item.code)).toContain("VML_DUPLICATE_HOOK");
  });

  test("rejects an identifier as a prop (must be serializable)", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Storyline><Component name="hero" bad={Interview} /></Storyline></Sequence>`
    );
    expect(check(graph).map((item) => item.code)).toContain("VML_COMPONENT_PROP");
  });

  test("rejects a non-literal prop expression at parse time", () => {
    const document = parseDocument(
      "/project/main.vml",
      `<Sequence id="main"><Storyline><Component name="hero" bad={1 + 2} /></Storyline></Sequence>`
    );
    expect(document.diagnostics.map((item) => item.code)).toContain("VML_ATTR_VALUE");
  });

  test("round-trips object and number props through the formatter", () => {
    const source = `<Component name="lower-third" title="Dr. Vega" count={3} style={{"x":1}} />`;
    const document = parseDocument("/project/main.vml", source);
    const formatted = format(document);

    expect(document.diagnostics).toEqual([]);
    expect(formatted).toContain(`count={3}`);
    expect(formatted).toContain(`style={{"x":1}}`);
    // Idempotent: reparsing the formatted output yields the same source.
    expect(format(parseDocument("/project/main.vml", formatted))).toBe(formatted);
  });

  test("native export degrades a component to a gap and reports it unsupported", async () => {
    const graph = await compileSource(
      `<Sequence id="main"><Storyline><Component name="hero" duration="2s" /></Storyline></Sequence>`
    );
    const plan = compile(graph);
    const result = exportFcpXml(plan, {});

    expect(result.unsupported.some((item) => item.includes("<Component>"))).toBe(true);
    expect(result.content).toContain("<gap");
  });
});
