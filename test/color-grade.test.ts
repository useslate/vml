import { describe, expect, test } from "vitest";
import { applySourcePatches, check, colorGradeFromLegacyFilters, compile, loadProject, type ColorGrade, type ProjectGraph } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");

async function loadSource(clip: string): Promise<ProjectGraph> {
  return loadProject(entry, memoryHost({ [entry]: ['<Asset id="a" file="./a.mov" />', '<Sequence id="main" size="320x180">', "  <Storyline>", clip, "  </Storyline>", "</Sequence>", ""].join("\n") }, root));
}

async function effects(clip: string) {
  return compile(await loadSource(clip)).sequences[0]?.operations[0]?.visualEffects ?? [];
}

describe("Color, Levels and Curves in source", () => {
  test("every Color control reads by name, and what is left out is neutral", async () => {
    const [color] = await effects('    <Clip ref="a" range="0s..2s"><Effects><Color exposure={0.5} shadows={0.3} highlights={-0.4} whites={0.2} blacks={-0.1} contrast={1.1} pivot={0.25} vibrance={0.35} /></Effects></Clip>');
    expect(color).toEqual({ kind: "color", exposure: 0.5, contrast: 1.1, saturation: 1, temperature: 0, tint: 0, pivot: 0.25, shadows: 0.3, highlights: -0.4, whites: 0.2, blacks: -0.1, vibrance: 0.35 });
  });

  test("levels and curves read with their defaults and keep their place in the chain", async () => {
    const chain = await effects('    <Clip ref="a" range="0s..2s"><Effects><Levels channel="red" blackPoint={0.05} gamma={1.2} /><Curves points={[[0,0],[0.5,0.6],[1,1]]} /><Color saturation={1.1} /></Effects></Clip>');
    expect(chain.map((effect) => effect.kind)).toEqual(["levels", "curves", "color"]);
    expect(chain[0]).toEqual({ kind: "levels", channel: "red", blackPoint: 0.05, whitePoint: 1, gamma: 1.2, outputBlack: 0, outputWhite: 1 });
    expect(chain[1]).toEqual({ kind: "curves", channel: "rgb", points: [[0, 0], [0.5, 0.6], [1, 1]], interpolation: "smooth", amount: 1 });
  });

  test("tone controls and curve amounts keyframe like the other effect values", async () => {
    const [color, curves] = await effects('    <Clip ref="a" range="0s..2s"><Effects><Color><Animate property="shadows"><Keyframe at="start" value={0} /><Keyframe at="end" value={0.5} /></Animate></Color><Curves points={[[0,0.1],[1,0.9]]}><Animate property="amount"><Keyframe at="start" value={0} /><Keyframe at="end" value={1} /></Animate></Curves></Effects></Clip>');
    expect(color?.animations?.[0]?.property).toBe("shadows");
    expect(curves?.animations?.[0]?.property).toBe("amount");
  });

  test("out-of-range values are reported where they are written", async () => {
    for (const effect of ["<Color shadows={1.5} />", "<Color pivot={0} />", '<Levels channel="alpha" />', "<Levels blackPoint={0.8} whitePoint={0.2} />", "<Levels gamma={20} />", "<Curves points={[[0,0]]} />", "<Curves points={[[0.5,0],[0.2,1]]} />", '<Curves interpolation="step" />', "<Curves amount={2} />"]) {
      const diagnostics = check(await loadSource(`    <Clip ref="a" range="0s..2s"><Effects>${effect}</Effects></Clip>`));
      expect(diagnostics.map((diagnostic) => diagnostic.code), effect).toContain("VML_VISUAL_EFFECT");
    }
  });
});

describe("setColor", () => {
  const patch = (color: ColorGrade | null) => [{ kind: "setColor" as const, target: { uid: "clip_1" }, color }];
  async function apply(clip: string, color: ColorGrade | null) {
    const result = applySourcePatches(await loadSource(clip), patch(color));
    expect(result.diagnostics).toEqual([]);
    return result.files[entry] ?? "";
  }

  test("adds an Effects chain with the grade to an item that has none", async () => {
    const text = await apply('    <Clip uid="clip_1" ref="a" range="0s..2s" />', { exposure: 0.5, contrast: 1, shadows: 0.2 });
    expect(text).toContain(['    <Clip uid="clip_1" ref="a" range="0s..2s">', "      <Effects>", "        <Color exposure={0.5} shadows={0.2} />", "      </Effects>", "    </Clip>"].join("\n"));
  });

  test("puts the grade at the head of an existing chain", async () => {
    const text = await apply(['    <Clip uid="clip_1" ref="a" range="0s..2s">', "      <Effects>", '        <Lut file="./look.cube" />', "      </Effects>", "    </Clip>"].join("\n"), { vibrance: 0.3 });
    expect(text).toContain(["      <Effects>", "        <Color vibrance={0.3} />", '        <Lut file="./look.cube" />', "      </Effects>"].join("\n"));
  });

  test("rewrites an existing Color's values and keeps its keyframes", async () => {
    const text = await apply(['    <Clip uid="clip_1" ref="a" range="0s..2s">', "      <Effects>", "        <Color exposure={1} saturation={0.5}>", '          <Animate property="tint"><Keyframe at="start" value={0} /><Keyframe at="end" value={0.2} /></Animate>', "        </Color>", "      </Effects>", "    </Clip>"].join("\n"), { exposure: 0.25, highlights: -0.3 });
    expect(text).toContain("<Color exposure={0.25} highlights={-0.3}>");
    expect(text).toContain('<Animate property="tint">');
    expect(text).not.toContain("saturation");
  });

  test("a neutral grade removes the Color, and the Effects it leaves empty", async () => {
    const text = await apply(['    <Clip uid="clip_1" ref="a" range="0s..2s">', "      <Effects>", "        <Color exposure={1} />", "      </Effects>", "    </Clip>"].join("\n"), null);
    expect(text).not.toContain("Effects");
    const kept = await apply(['    <Clip uid="clip_1" ref="a" range="0s..2s">', "      <Effects>", "        <Color exposure={1} />", "        <Blur radius={2} />", "      </Effects>", "    </Clip>"].join("\n"), { exposure: 0 });
    expect(kept).not.toContain("<Color");
    expect(kept).toContain("<Blur radius={2} />");
  });

  test("the written grade compiles back to the same values", async () => {
    const grade = { exposure: -0.4, temperature: 0.2, tint: -0.1, shadows: 0.5, highlights: -0.5, whites: 0.1, blacks: -0.2, contrast: 1.2, saturation: 1.1, vibrance: 0.25 };
    const text = await apply('    <Clip uid="clip_1" ref="a" range="0s..2s" />', grade);
    const graph = await loadProject(entry, memoryHost({ [entry]: text }, root));
    expect(compile(graph).sequences[0]?.operations[0]?.visualEffects?.[0]).toMatchObject({ kind: "color", ...grade });
  });
});

test("legacy brightness and contrast filters map onto the nearest linear grade", () => {
  expect(colorGradeFromLegacyFilters({})).toEqual({});
  expect(colorGradeFromLegacyFilters({ brightness: 1, contrast: 1 })).toEqual({});
  expect(colorGradeFromLegacyFilters({ brightness: 2, contrast: 1.3 })).toEqual({ exposure: 2.2, contrast: 1.3 });
  expect(colorGradeFromLegacyFilters({ brightness: 0 }).exposure).toBe(-32);
});
