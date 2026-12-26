import path from "node:path";
import { describe, expect, test } from "vitest";
import { check, compile, loadProject, type HostFacts, VmlCompileError } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

describe("semantic errors", () => {
  test("source end animation requires source duration before projection", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({ [entry]: `<Asset id="a" file="a.mov"/><Sequence id="main"><Storyline><Clip ref="a" range="1s..2s"><Animate property="opacity" domain="source"><Keyframe at="start" value={0}/><Keyframe at="end" value={1}/></Animate></Clip></Storyline></Sequence>` }));
    expect(() => compile(graph)).toThrow("Source-domain end requires known source duration facts.");
    expect(() => compile(graph, { assets: { a: { duration: "4s" } } })).not.toThrow();
  });
  test("rejects negative lengths and source starts while retaining signed connected offsets", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({ [entry]: `<Asset id="a" file="a.mov"/><Sequence id="main"><Storyline><Gap duration="-2s"/><Clip ref="a" id="hook" range="-1s..1s"/></Storyline><Title on="hook" offset="-1s" duration="1s">Title</Title></Sequence>` }));
    const diagnostics = check(graph, { assets: { a: { duration: "5s" } } });
    expect(diagnostics.filter((item) => item.code === "VML_DURATION")).toHaveLength(1);
    expect(diagnostics.map((item) => item.code)).toContain("VML_RANGE_OUT_OF_BOUNDS");
  });

  test("rejects misspelled keyframe times", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({ [entry]: `<Sequence id="main"><Storyline><Text duration="2s">Text<Animate property="transform.x"><Keyframe at="nonsense" value={1}/></Animate></Text></Storyline></Sequence>` }));
    expect(check(graph).map((item) => item.code)).toContain("VML_KEYFRAME_AT");
  });
  test("rejects multiple storylines", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `<Sequence id="main"><Storyline /><Storyline /></Sequence>`
    }, root));

    expect(check(graph).map((diagnostic) => diagnostic.code)).toContain("VML_STORYLINE_COUNT");
  });

  test("rejects import cycles", async () => {
    const main = projectFile(root, "main.vml");
    const child = projectFile(root, "child.vml");
    const graph = await loadProject(main, memoryHost({
      [main]: `import Child from "./child.vml"\n<Sequence id="main"><Storyline><Child /></Storyline></Sequence>`,
      [child]: `import Main from "./main.vml"\n<Sequence id="child"><Storyline><Main /></Storyline></Sequence>`
    }, root));

    expect(graph.diagnostics.map((diagnostic) => diagnostic.code)).toContain("VML_IMPORT_CYCLE");
  });

  test("rejects unknown classes and unsupported class targets", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `<Asset id="a" file="./a.mov" /><Sequence id="main"><Storyline><Clip ref="a" range="0s..1s" class="cinematic p-1" /><Gap duration="1s" class="p-1" /></Storyline></Sequence>`
    }, root));

    const codes = check(graph).map((diagnostic) => diagnostic.code);
    expect(codes).toContain("VML_CLASS_UNKNOWN");
    expect(codes).toContain("VML_CLASS_TARGET");
  });

  test("rejects unknown hooks and out-of-bounds ranges", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `<Asset id="a" file="./a.mov" /><Sequence id="main"><Storyline><Clip ref="a" range="0s..1s" /></Storyline><Clip ref="a" range="3s..4s" on="missing" /></Sequence>`
    }, root));
    const facts: HostFacts = { assets: { a: { duration: "3s" } } };

    const codes = check(graph, facts).map((diagnostic) => diagnostic.code);
    expect(codes).toContain("VML_UNKNOWN_HOOK");
    expect(codes).toContain("VML_RANGE_OUT_OF_BOUNDS");
  });

  test("compile fails loudly when transcript facts cannot bind a segment", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook">words that are not in facts</Segment>`
    }, root));

    const facts: HostFacts = {
      transcripts: {
        interview: {
          words: [{ text: "other", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } }]
        }
      }
    };

    expect(() => compile(graph, facts)).toThrow(VmlCompileError);
  });
});
