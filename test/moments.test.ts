import { describe, expect, test } from "vitest";
import { buildContext, check, compile, loadProject, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

describe("asset moments", () => {
  test("compiles named asset moments to source ranges and exposes them in editing context", async () => {
    const entry = projectFile(root, "main.vml");
    const assets = projectFile(root, "assets.vml");
    const graph = await loadProject(entry, memoryHost({
      [entry]: [
        `import "./assets.vml"`,
        `<Sequence id="main">`,
        `  <Storyline><Clip ref="phone" moment="drawer-close" /></Storyline>`,
        `</Sequence>`
      ].join("\n"),
      [assets]: `<Asset id="phone" file="./phone.mov"><Moment id="drawer-close" range="2s..4s">drawer closes</Moment></Asset>`
    }, root));
    const facts: HostFacts = { assets: { phone: { duration: "10s" } } };

    expect(check(graph, facts)).toEqual([]);
    const operation = compile(graph, facts).sequences[0]?.operations[0];
    expect(operation?.source?.range).toEqual({ start: { num: 2, den: 1 }, end: { num: 4, den: 1 } });
    expect(operation?.duration).toEqual({ num: 2, den: 1 });

    const contextAsset = buildContext(graph, facts).assets.find((asset) => asset.id === "phone");
    expect(contextAsset?.moments).toEqual([
      {
        id: "drawer-close",
        range: { start: { num: 2, den: 1 }, end: { num: 4, den: 1 } },
        text: "drawer closes"
      }
    ]);
  });

  test("rejects ambiguous or unknown moment usage", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({
      [entry]: [
        `<Asset id="a" file="./a.mov">`,
        `  <Moment id="same" range="0s..1s">one</Moment>`,
        `  <Moment id="same" range="1s..2s">two</Moment>`,
        `</Asset>`,
        `<Sequence id="main"><Storyline><Clip ref="a" range="0s..1s" moment="missing" /></Storyline></Sequence>`
      ].join("\n")
    }, root));

    const codes = check(graph, { assets: { a: { duration: "3s" } } }).map((diagnostic) => diagnostic.code);
    expect(codes).toContain("VML_DUPLICATE_MOMENT");
    expect(codes).toContain("VML_CLIP_RANGE_OR_MOMENT");
    expect(codes).toContain("VML_UNKNOWN_MOMENT");
  });

  test("padding class expands compiled clip handles", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `<Asset id="a" file="./a.mov" /><Sequence id="main"><Storyline><Clip ref="a" range="2s..4s" class="p-0.5" /></Storyline></Sequence>`
    }, root));

    const operation = compile(graph, { assets: { a: { duration: "10s" } } }).sequences[0]?.operations[0];
    expect(operation?.source?.range).toEqual({ start: { num: 3, den: 2 }, end: { num: 9, den: 2 } });
    expect(operation?.duration).toEqual({ num: 3, den: 1 });
    expect(operation?.media?.video).toEqual({ start: { num: 3, den: 2 }, end: { num: 9, den: 2 } });
  });
});
