import { expect, test } from "vitest";
import { check, compile, loadProject, toRenderGraph } from "../src/index.js";
import { memoryHost } from "./helpers.js";

test("sequences own independent frame rates and canvases", async () => {
  const entry = "/project/main.vml";
  const graph = await loadProject(entry, memoryHost({
    [entry]: `import Short from "./short.vml"\n<Sequence id="main" fps="24000/1001" size="3840x2160" timecodeStart="01:00:00:00"><Storyline><Gap duration="10.01s"/></Storyline></Sequence>`,
    "/project/short.vml": `<Sequence id="short" fps="25" size="1080x1920"><Storyline><Gap duration="2s"/></Storyline></Sequence>`
  }));
  const plan = compile(graph);
  expect(plan.sequences[0]?.profile).toEqual({ frameRate: { num: 24000, den: 1001 }, width: 3840, height: 2160 });
  expect(plan.sequences[0]?.timecodeStart).toBe("01:00:00:00");
  expect(plan.sequences[1]?.profile?.frameRate).toEqual({ num: 25, den: 1 });
  const rendered = toRenderGraph(plan, { sequenceId: "main" });
  expect(rendered.durationInFrames).toBe(240);
  expect(rendered.width).toBe(3840);
});

test("invalid sequence clocks and dimensions are source errors", async () => {
  const entry = "/project/main.vml";
  const graph = await loadProject(entry, memoryHost({ [entry]: `<Sequence id="main" fps="0" size="0x2160"><Storyline/></Sequence>` }));
  expect(check(graph).map((d) => d.code)).toEqual(expect.arrayContaining(["VML_SEQUENCE_FPS", "VML_SEQUENCE_SIZE"]));
});
