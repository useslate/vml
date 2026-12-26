import { describe, expect, test } from "vitest";
import { check, compile, loadProject, toNumber, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

async function loadSource(files: Record<string, string>, entryName = "main.vml") {
  return loadProject(projectFile(root, entryName), memoryHost(files, root));
}

describe("named beats", () => {
  test("an absolute beat anchors a connected title at its time with a natural duration", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="10s" />`,
        `  </Storyline>`,
        `  <Beat id="logo-in" at="5s" />`,
        `  <Title on="logo-in">Drawer Detox</Title>`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph)).toEqual([]);
    const plan = compile(graph);
    expect(plan.sequences[0]?.hooks.some((hook) => hook.id === "logo-in")).toBe(true);
    const title = plan.sequences[0]?.operations.find((op) => op.kind === "title");
    expect(toNumber(title!.start)).toBeCloseTo(5);
    expect(toNumber(title!.duration)).toBeCloseTo(3);
  });

  test("a relational beat resolves after a referenced hook", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" id="payoff" range="0s..2s" />`,
        `  </Storyline>`,
        `  <Beat id="cta" after="payoff" offset="1s" />`,
        `  <Title on="cta">Try it tonight</Title>`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { a: { duration: "10s" } } };

    expect(check(graph, facts)).toEqual([]);
    const title = compile(graph, facts).sequences[0]?.operations.find((op) => op.kind === "title");
    expect(toNumber(title!.start)).toBeCloseTo(3);
  });

  test("rejects a beat id that collides with an existing hook", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" id="payoff" range="0s..2s" />`,
        `  </Storyline>`,
        `  <Beat id="payoff" at="5s" />`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { a: { duration: "10s" } } };

    expect(check(graph, facts).map((d) => d.code)).toContain("VML_DUPLICATE_HOOK");
  });

  test("rejects a relational beat referencing an unknown hook", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="2s" />`,
        `  </Storyline>`,
        `  <Beat id="cta" after="ghost" offset="1s" />`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph).map((d) => d.code)).toContain("VML_UNKNOWN_HOOK");
  });

  test("rejects a beat that declares neither at nor after", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="2s" />`,
        `  </Storyline>`,
        `  <Beat id="lonely" />`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph).map((d) => d.code)).toContain("VML_BEAT_ANCHOR");
  });
});
