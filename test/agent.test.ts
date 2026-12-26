import { describe, expect, test } from "vitest";
import { activeOperations, agentContextMarkdown, buildContext, compile, loadProject, vmlCatalog } from "../src/index.js";
import { loadFixture, memoryHost } from "./helpers.js";

describe("agent-facing VML contract", () => {
  test("catalog describes authored VML files instead of generated plans", () => {
    const catalog = vmlCatalog();

    expect(catalog.version).toBe("vml/catalog@2");
    expect(catalog.authoredFiles).toContain("main.vml");
    expect(catalog.authoredFiles).toContain("*.vmlt");
    expect(catalog.generatedFiles).toContain("compiled plans");
    expect(catalog.constructs.map((entry) => entry.name)).toContain("Segment");
    expect(catalog.constructs.map((entry) => entry.name)).not.toContain("SegmentGroup");
    expect(catalog.constructs.map((entry) => entry.name)).toContain("Shape");
    expect(catalog.constructs.map((entry) => entry.name)).toContain("Captions");
    expect(catalog.commands.map((entry) => entry.name)).toContain("ops");
    expect(catalog.authoredFiles).not.toContain("main.vml.json");
    expect(catalog.generatedFiles).toContain("main.vml.json");
    expect(catalog.constructs.find((entry) => entry.name === "Sequence")?.attributes).toEqual(expect.arrayContaining(["fps", "size", "sampleRate", "audioChannels"]));
    expect(catalog.constructs.map((entry) => entry.name)).toEqual(expect.arrayContaining(["Animate", "Keyframe", "Bus", "Effects", "Color", "Mask"]));
  });

  test("active operations are filtered by local sequence time", async () => {
    const { graph, facts } = await loadFixture();
    const plan = compile(graph, facts);
    const ops = activeOperations(plan, "main", "1s");

    expect(ops.length).toBeGreaterThan(0);
    expect(ops.every((op) => op.sequenceId === "main")).toBe(true);
    expect(ops.map((op) => op.lane)).toEqual([...ops.map((op) => op.lane)].sort((left, right) => left - right));
  });

  test("active operation frame times use the requested sequence profile", async () => {
    const entry = "/project/main.vml";
    const graph = await loadProject(entry, memoryHost({ [entry]: '<Sequence id="main" fps="24"><Storyline><Title duration="1s">First</Title><Title duration="1s">Second</Title></Storyline></Sequence>' }));
    const plan = compile(graph, { version: "vml/facts@1", assets: {} });
    expect(activeOperations(plan, "main", "24f").map((operation) => operation.text)).toEqual(["Second"]);
  });

  test("agent context markdown points agents at VML source files", async () => {
    const { graph, facts } = await loadFixture();
    const context = agentContextMarkdown(graph, buildContext(graph, facts));

    expect(context).toContain("# VML edit context");
    expect(context).toContain("Edit `.vml` and `.vmlt` source files directly.");
    expect(context).toContain("main.vml");
    expect(context).toContain("Segment:");
    expect(context).toMatch(/- \S+ \(\d+(\.\d+)?s–\d+(\.\d+)?s\): /);
  });
});
