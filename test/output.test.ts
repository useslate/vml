import { describe, expect, test } from "vitest";
import { check, compile, loadProject, toRenderGraph } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

async function loadSource(files: Record<string, string>, entryName = "main.vml") {
  return loadProject(projectFile(root, entryName), memoryHost(files, root));
}

function project(output: string) {
  return [
    output,
    `<Sequence id="main">`,
    `  <Storyline>`,
    `    <Gap duration="2s" />`,
    `  </Storyline>`,
    `</Sequence>`
  ].join("\n");
}

describe("delivery output", () => {
  test("a named profile sets the compiled and render dimensions", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: project(`<Output profile="vertical-1080p30" background="#0a0d18" />`) });
    expect(check(graph)).toEqual([]);

    const plan = compile(graph);
    expect(plan.profile.width).toBe(1080);
    expect(plan.profile.height).toBe(1920);
    expect(plan.background).toBe("#0a0d18");

    const graphOut = toRenderGraph(plan);
    expect(graphOut.width).toBe(1080);
    expect(graphOut.height).toBe(1920);
    expect(graphOut.background).toBe("#0a0d18");
  });

  test("portrait-4x5-1080p30 and portrait-3x4-1080p30 compile to Instagram feed dimensions", async () => {
    for (const [profile, width, height] of [
      ["portrait-4x5-1080p30", 1080, 1350],
      ["portrait-3x4-1080p30", 1080, 1440],
    ] as const) {
      const graph = await loadSource({ [projectFile(root, "main.vml")]: project(`<Output profile="${profile}" background="#111111" />`) });
      expect(check(graph)).toEqual([]);

      const plan = compile(graph);
      expect(plan.profile.width).toBe(width);
      expect(plan.profile.height).toBe(height);

      const graphOut = toRenderGraph(plan);
      expect(graphOut.width).toBe(width);
      expect(graphOut.height).toBe(height);
    }
  });

  test("the source Output is the default, and an explicit caller profile overrides it", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: project(`<Output profile="vertical-1080p30" />`) });
    expect(compile(graph).profile.width).toBe(1080);

    const plan = compile(graph, {}, { frameRate: { num: 30, den: 1 }, width: 1920, height: 1080 });
    expect(plan.profile.width).toBe(1920);
  });

  test("Project defaultOutput selects a named profile when Output is omitted", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: project(`<Project defaultOutput="vertical-1080p30" />`) });

    expect(check(graph)).toEqual([]);
    expect(compile(graph).profile.width).toBe(1080);
    expect(compile(graph).profile.height).toBe(1920);
  });

  test("rejects an unknown profile", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: project(`<Output profile="imax-70mm" />`) });
    expect(check(graph).map((d) => d.code)).toContain("VML_OUTPUT_PROFILE");
  });

  test("rejects an unknown Project defaultOutput profile", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: project(`<Project defaultOutput="imax-70mm" />`) });
    expect(check(graph).map((d) => d.code)).toContain("VML_PROJECT_DEFAULT_OUTPUT");
  });

  test("rejects an invalid background color", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: project(`<Output background="navy" />`) });
    expect(check(graph).map((d) => d.code)).toContain("VML_OUTPUT_BACKGROUND");
  });

  test("rejects more than one Output", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Output profile="vertical-1080p30" />`,
        `<Output profile="landscape-1080p30" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="2s" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });
    expect(check(graph).map((d) => d.code)).toContain("VML_OUTPUT_COUNT");
  });
});
