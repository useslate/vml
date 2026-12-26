import { describe, expect, test } from "vitest";
import { check, compile, exportFcpXml, loadProject, toRenderGraph, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

async function loadSource(files: Record<string, string>, entryName = "main.vml") {
  return loadProject(projectFile(root, entryName), memoryHost(files, root));
}

describe("motion & emphasis", () => {
  test("compiles Title motion classes into effects and render-layer effects", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Title class="enter-slide-up exit-fade">Three days later</Title>`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph)).toEqual([]);

    const plan = compile(graph);
    const title = plan.sequences[0]?.operations.find((op) => op.kind === "title");
    expect(title?.effects).toEqual([
      { kind: "enter", style: "slide-up" },
      { kind: "exit", style: "fade" }
    ]);

    const layer = toRenderGraph(plan).layers.find((candidate) => candidate.kind === "title");
    expect(layer?.effects).toEqual([
      { kind: "enter", style: "slide-up" },
      { kind: "exit", style: "fade" }
    ]);
  });

  test("compiles Clip sustained motion (push-in)", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="0s..2s" class="push-in" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { a: { duration: "3s" } } };

    expect(check(graph, facts)).toEqual([]);
    const clip = compile(graph, facts).sequences[0]?.operations.find((op) => op.kind === "clip");
    expect(clip?.effects).toContainEqual({ kind: "motion", style: "push-in" });
  });

  test("rejects motion class on a Gap with VML_CLASS_TARGET", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="1s" class="enter-fade" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph).map((d) => d.code)).toContain("VML_CLASS_TARGET");
  });

  test("rejects unknown motion-like class with VML_CLASS_UNKNOWN", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Title class="enter-warp">Hi</Title>`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph).map((d) => d.code)).toContain("VML_CLASS_UNKNOWN");
  });

  test("native export reports motion as unsupported", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Title class="enter-slide-up">Three days later</Title>`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });

    const result = exportFcpXml(compile(graph));
    expect(result.unsupported.some((message) => /motion|enter|animation/i.test(message))).toBe(true);
  });
});
