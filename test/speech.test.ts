import { describe, expect, test } from "vitest";
import { compile, cuePhrases, editorialDiagnostics, findCue, loadProject, rational, toFrames, toRenderGraph, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
const transcript = projectFile(root, "interview.vmlt");

// One word a second: "you get twenty-two times more usage every five hours".
const spoken = ["you", "get", "twenty-two", "times", "more", "usage,", "every", "five", "hours."];
const facts: HostFacts = {
  assets: { talking: { duration: "20s" } },
  transcripts: {
    [transcript]: { words: spoken.map((text, index) => ({ text, start: rational(index), end: rational(index + 1) })) }
  }
};

async function compileScene(component: string) {
  const graph = await loadProject(
    entry,
    memoryHost(
      {
        [entry]: [
          `import Interview from "./interview.vmlt"`,
          `<Asset id="talking" file="./talking.mov" transcript="./interview.vmlt" />`,
          `<Sequence id="main">`,
          `  <Storyline>`,
          `    <Transcript ref={Interview} />`,
          `  </Storyline>`,
          `  ${component}`,
          `</Sequence>`
        ].join("\n"),
        [transcript]: `<Segment id="pitch">${spoken.join(" ")}</Segment>`
      },
      root
    )
  );
  return compile(graph, facts);
}

describe("spoken words", () => {
  test("a cue matches whole words, ignoring case, punctuation, and hyphens", () => {
    const words = spoken.map((text) => ({ text }));
    expect(findCue(words, "Twenty two times")).toBe(2);
    expect(findCue(words, "usage every")).toBe(5);
    expect(findCue(words, "five hours")).toBe(7);
    expect(findCue(words, "hour")).toBeUndefined();
    expect(findCue(words, "  ")).toBeUndefined();
  });

  test("cue phrases are read from the scene and from each item", () => {
    expect(cuePhrases({ cue: "a", items: [{ label: "x", cue: "b" }, { label: "y" }], title: "cue" })).toEqual(["a", "b"]);
  });

  test("a scene's layer carries the words spoken while it plays, timed from its first frame", async () => {
    const plan = await compileScene(`<Component name="stat-grid" on="pitch" offset="2s" duration="4s" />`);
    const layer = toRenderGraph(plan).layers.find((candidate) => candidate.kind === "component");
    const fps = toFrames(rational(1), plan.profile);
    expect(layer?.words).toEqual(
      ["twenty-two", "times", "more", "usage,"].map((text, index) => ({ text, startFrame: index * fps, durationInFrames: fps, startTime: rational(index), duration: rational(1) }))
    );
  });

  test("vml check warns when a cue is not spoken while the scene plays", async () => {
    const plan = await compileScene(
      `<Component name="stat-grid" on="pitch" offset="2s" duration="4s" items={[{"label":"usage","value":22,"cue":"twenty two times"},{"label":"window","value":5,"cue":"five hours"}]} />`
    );
    expect(editorialDiagnostics(plan, facts)).toEqual([
      expect.objectContaining({ code: "VML_CUE_NOT_SPOKEN", severity: "warning", message: expect.stringContaining(`"five hours"`) })
    ]);
  });
});
