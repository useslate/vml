import { describe, expect, test } from "vitest";
import { buildContext, loadProject, vmlCatalog } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const entry = projectFile("/project", "main.vml");

async function project(asset: string) {
  const text = `${asset}\n<Sequence id="main"><Storyline><Clip ref="dog" range="0s..2s" /></Storyline></Sequence>`;
  return await loadProject(entry, memoryHost({ [entry]: text }));
}

describe("an asset from a photo library", () => {
  test("plays the file the app beside the library brought it in as, and keeps the item's name", async () => {
    const graph = await project(`<Asset id="dog" photo="AB12/L0/001" file="./media/ab12.mov" />`);
    const context = buildContext(graph, { assets: { dog: { duration: "4s" } } });
    expect(context.diagnostics).toEqual([]);
    expect(context.assets).toMatchObject([{ id: "dog", photo: "AB12/L0/001", file: "./media/ab12.mov" }]);
  });

  test("one nobody brought in says where it is", async () => {
    const { diagnostics } = buildContext(await project(`<Asset id="dog" photo="AB12/L0/001" />`), {});
    expect(diagnostics[0]).toMatchObject({ code: "VML_PHOTO_NOT_HERE", severity: "error" });
    expect(diagnostics[0]!.message).toContain(`Asset "dog" is an item in a photo library, and this project doesn't have it.`);
  });

  test("one that names its media another way needs no library", async () => {
    const files = async (asset: string) => buildContext(await project(asset), { assets: { dog: { duration: "4s" } } });
    const slate = await files(`<Asset id="dog" slate="clip-id" photo="camera-id" />`);
    const generated = await files(`<Asset id="dog" prompt="a dog runs" duration="4s" photo="camera-id" />`);
    expect([slate, generated].flatMap(({ diagnostics }) => diagnostics)).toEqual([]);
    expect([slate, generated].map(({ assets }) => assets[0]!.file)).toEqual(["./media/clip-id.mp4", "./media/generated/dog.mp4"]);
  });

  // Slate's own chats read the catalog, and none of them is beside a photo library. An app that is says so itself.
  test("the shared catalog doesn't offer it", () => {
    const asset = vmlCatalog().constructs.find(({ name }) => name === "Asset")!;
    expect(asset.attributes).toEqual(["id", "file", "transcript", "note", "prompt", "duration", "aspect"]);
    expect(JSON.stringify(vmlCatalog())).not.toMatch(/photo library|\bphoto names\b/);
  });
});
