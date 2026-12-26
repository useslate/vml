import { expect, it } from "vitest";
import { compile, componentAssets, loadProject, settingAsset, toRenderGraph } from "../src/index.js";
import { memoryHost } from "./helpers.js";

it("takes a setting for a clip only when it is one name after asset:, and nothing else", () => {
  expect(["asset:dish", "asset:shot-2", "asset:_a"].map(settingAsset)).toEqual(["dish", "shot-2", "_a"]);
  for (const words of ["asset: a word", "asset:", "asset:two words", "my asset:dish", "Asset:dish"]) expect(settingAsset(words), words).toBeUndefined();
});

it("finds the clips components play themselves, at any depth of the layers", () => {
  expect(componentAssets([{}, { component: { assets: ["one", "two"] } }, { component: {} }, { children: [{ children: [{ component: { assets: ["three"] } }] }] }])).toEqual(new Set(["one", "two", "three"]));
});

it("takes a setting for a clip only when the edit has an asset of that name, at any depth of the settings", async () => {
  const entry = "/project/main.vml";
  const source = `<Asset id="one" file="./one.mp4" /><Asset id="two" file="./two.mp4" />
<Sequence id="main"><Storyline><Title id="ground" duration="5s">film</Title></Storyline>
<Component name="film" on="ground" title="asset: a word" first={{"clip":"asset:one","trim":7}} more={[{"clip":"asset:two"},{"clip":"asset:one"}]} label="asset:tag" />
<Component name="card" on="ground" label="asset:tag" /></Sequence>`;
  const graph = await loadProject(entry, memoryHost({ [entry]: source }, "/project"));
  const layers = toRenderGraph(compile(graph)).layers.filter((layer) => layer.kind === "component");
  expect(layers.map((layer) => [layer.component?.name, layer.component?.assets])).toEqual([["film", ["one", "two"]], ["card", undefined]]);
  expect(componentAssets(layers)).toEqual(new Set(["one", "two"]));
});
