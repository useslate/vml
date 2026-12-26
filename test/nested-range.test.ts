import { expect, test } from "vitest";
import { compile, loadProject, sourceAt, rational, toNumber } from "../src/index.js";
import { memoryHost } from "./helpers.js";

test("trimmed nested instances occupy only their selected child span", async () => {
  const entry = "/project/main.vml";
  const graph = await loadProject(entry, memoryHost({
    [entry]: `import Child from "./child.vml"\n<Sequence id="main"><Storyline><Child range="2s..5s" speed="50%"/></Storyline></Sequence>`,
    "/project/child.vml": `<Sequence id="child"><Storyline><Gap duration="6s"/></Storyline></Sequence>`
  }));
  const op = compile(graph).sequences.find((seq) => seq.id === "main")?.operations[0];
  expect(toNumber(op?.duration ?? rational(0))).toBe(6);
  expect(op?.timeMap && sourceAt(op.timeMap, rational(1))).toEqual(rational(5, 2));
});

test("the plan's root is the entry's sequence, wherever its children fall in the plan", async () => {
  const entry = "/project/main.vml";
  const graph = await loadProject(entry, memoryHost({
    [entry]: `import Child from "./child.vml"\n<Sequence id="main"><Storyline><Child /></Storyline></Sequence>`,
    "/project/child.vml": `<Sequence id="child"><Storyline><Gap duration="2s"/></Storyline></Sequence>`
  }));
  expect(compile(graph).root).toBe("main");
});

test("a project can play a sequence other than its entry's, and naming an unknown one fails", async () => {
  const entry = "/project/main.vml";
  const graph = await loadProject(entry, memoryHost({
    [entry]: `import Child from "./child.vml"\n<Sequence id="main"><Storyline><Child /></Storyline></Sequence>`,
    "/project/child.vml": `<Sequence id="child"><Storyline><Gap duration="2s"/></Storyline></Sequence>`
  }));
  expect(compile(graph, {}, undefined, { root: "child" }).root).toBe("child");
  expect(() => compile(graph, {}, undefined, { root: "missing" })).toThrow();
});
