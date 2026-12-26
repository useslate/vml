import { describe, expect, test } from "vitest";
import { gunzipSync } from "node:zlib";
import { applySourcePatch, check, compile, exportFcpXml, exportPremiereProject, exportPremiereXml, loadProject, toRenderGraph, vmlCatalog } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

async function loadSource(source: string) {
  const entry = projectFile(root, "main.vml");
  return loadProject(entry, memoryHost({ [entry]: source }, root));
}

async function loadFiles(files: Record<string, string>) {
  const entry = projectFile(root, "main.vml");
  return loadProject(entry, memoryHost(files, root));
}

describe("LUT visual intent", () => {
  test("compiles a project-relative cube LUT with default intensity", async () => {
    const graph = await loadSource([
      `<Asset id="a" file="./a.mp4" />`,
      `<Sequence id="main">`,
      `  <Storyline>`,
      `    <Clip ref="a" range="0s..1s" lut="./luts/look.cube" />`,
      `  </Storyline>`,
      `</Sequence>`
    ].join("\n"));

    const operation = compile(graph).sequences[0]?.operations[0];

    expect(operation?.visual?.lut).toEqual({ file: "./luts/look.cube", intensity: 1 });
  });

  test("carries LUT intent to video and image render layers through nested sequences", async () => {
    const entry = projectFile(root, "main.vml");
    const child = projectFile(root, "child.vml");
    const graph = await loadFiles({
      [entry]: [
        `import Child from "./child.vml"`,
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="0s..1s" lut="./luts/video.cube" lutIntensity={0.5} />`,
        `    <Child />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [child]: [
        `<Asset id="still" file="./still.png" />`,
        `<Sequence id="child">`,
        `  <Storyline>`,
        `    <Image ref="still" duration="1s" lut="./luts/image.cube" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });

    const layers = toRenderGraph(compile(graph)).layers;

    expect(layers.find((layer) => layer.kind === "video")?.visual?.lut).toEqual({ file: "./luts/video.cube", intensity: 0.5 });
    expect(layers.find((layer) => layer.kind === "image")?.visual?.lut).toEqual({ file: "./luts/image.cube", intensity: 1 });
  });

  test.each([
    ["empty", `lut=""`],
    ["remote", `lut="https://cdn.example/look.cube"`],
    ["absolute", `lut="/look.cube"`],
    ["traversal", `lut="../look.cube"`],
    ["wrong extension", `lut="./luts/look.png"`]
  ])("rejects %s LUT paths", async (_label, attribute) => {
    const graph = await loadSource([
      `<Asset id="a" file="./a.mp4" />`,
      `<Sequence id="main">`,
      `  <Storyline>`,
      `    <Clip ref="a" range="0s..1s" ${attribute} />`,
      `  </Storyline>`,
      `</Sequence>`
    ].join("\n"));

    expect(check(graph).map((diagnostic) => diagnostic.code)).toContain("VML_VISUAL_LUT");
  });

  test.each([`lutIntensity={-0.1}`, `lutIntensity={1.1}`, `lutIntensity="0.5"`])("rejects invalid LUT intensity %s", async (attribute) => {
    const graph = await loadSource([
      `<Asset id="a" file="./a.mp4" />`,
      `<Sequence id="main">`,
      `  <Storyline>`,
      `    <Clip ref="a" range="0s..1s" lut="./luts/look.cube" ${attribute} />`,
      `  </Storyline>`,
      `</Sequence>`
    ].join("\n"));

    expect(check(graph).map((diagnostic) => diagnostic.code)).toContain("VML_VISUAL_LUT_INTENSITY");
  });

  test("rejects lutIntensity without a LUT", async () => {
    const graph = await loadSource(`<Sequence id="main"><Storyline><Image ref="missing" duration="1s" lutIntensity={0.5} /></Storyline></Sequence>`);

    expect(check(graph).map((diagnostic) => diagnostic.code)).toContain("VML_VISUAL_LUT_INTENSITY");
  });

  test("reports LUTs as unsupported in FCPXML and Premiere exports", async () => {
    const graph = await loadSource([
      `<Asset id="a" file="./a.mp4" />`,
      `<Sequence id="main">`,
      `  <Storyline>`,
      `    <Clip ref="a" range="0s..1s" lut="./luts/look.cube" />`,
      `  </Storyline>`,
      `</Sequence>`
    ].join("\n"));
    const plan = compile(graph);
    const fcp = exportFcpXml(plan, { mediaRoot: "/media" });
    const premiereXml = exportPremiereXml(plan, { mediaRoot: "/media" });
    const premiereProject = exportPremiereProject(plan, { mediaRoot: "/media" });
    const projectXml = gunzipSync(premiereProject.content).toString("utf8");

    expect(fcp.unsupported.some((message) => message.includes("lut"))).toBe(true);
    expect(premiereXml.unsupported.some((message) => message.includes("lut"))).toBe(true);
    expect(premiereProject.unsupported.some((message) => message.includes("lut"))).toBe(true);
    expect(projectXml).toContain("vml:id=main:0");
  });

  test("serializes LUT attributes through source patches", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(
      entry,
      memoryHost(
        {
          [entry]: `<Asset id="a" file="./a.mp4" />\n<Sequence id="main"><Storyline><Clip ref="a" uid="clip_1" range="0s..1s" /></Storyline></Sequence>`
        },
        root
      )
    );

    const result = applySourcePatch(graph, {
      kind: "setAttribute",
      target: { uid: "clip_1" },
      name: "lut",
      value: { kind: "string", value: "./luts/look.cube" }
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.files[entry]).toContain(`lut="./luts/look.cube"`);
  });

  test("reserves LUT attrs in the agent-facing Clip and Image catalog", () => {
    const catalog = vmlCatalog();
    const clip = catalog.constructs.find((entry) => entry.name === "Clip");
    const image = catalog.constructs.find((entry) => entry.name === "Image");

    expect(clip?.attributes).toContain("lut");
    expect(clip?.attributes).toContain("lutIntensity");
    expect(image?.attributes).toContain("lut");
    expect(image?.attributes).toContain("lutIntensity");
  });

  test("rejects LUT attrs on text and components instead of silently ignoring them", async () => {
    const graph = await loadSource([
      `<Sequence id="main">`,
      `  <Storyline>`,
      `    <Title lut="./luts/look.cube">Title</Title>`,
      `    <Component name="hud" lut="./luts/look.cube" lutIntensity={0.5} />`,
      `  </Storyline>`,
      `</Sequence>`
    ].join("\n"));

    const diagnostics = check(graph);

    expect(diagnostics.filter((diagnostic) => diagnostic.code === "VML_VISUAL_LUT_TARGET")).toHaveLength(2);
    expect(diagnostics.some((diagnostic) => diagnostic.code === "VML_COMPONENT_PROP" && /lut/.test(diagnostic.message))).toBe(false);
  });
});
