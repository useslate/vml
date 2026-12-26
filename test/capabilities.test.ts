import { describe, expect, test } from "vitest";
import {
  check,
  compile,
  editableCapabilities,
  exportFcpXml,
  exportVideoJson,
  loadProject,
  nativeCapabilities,
  unsupportedEffects,
  videoJsonCapabilities,
  type EditableCapabilities,
  type HostFacts,
  type PlanOperation
} from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

async function loadSource(files: Record<string, string>, entryName = "main.vml") {
  return loadProject(projectFile(root, entryName), memoryHost(files, root));
}

function titleWith(cls: string, output = "") {
  return [
    output,
    `<Sequence id="main">`,
    `  <Storyline>`,
    `    <Title class="${cls}">Hi</Title>`,
    `  </Storyline>`,
    `</Sequence>`
  ].join("\n");
}

const none: EditableCapabilities = {
  transform: false,
  layout: false,
  style: false,
  typography: false,
  timing: false,
  trim: false,
  keyframes: false,
  text: false,
  motion: false,
  grade: false,
  composite: false
};

const capabilityMatrix: Record<PlanOperation["kind"], EditableCapabilities> = {
  clip: { transform: true, layout: true, style: true, typography: false, timing: true, trim: true, keyframes: true, text: false, motion: true, grade: true, composite: true },
  gap: { ...none, timing: true },
  title: { transform: true, layout: true, style: true, typography: true, timing: true, trim: false, keyframes: true, text: true, motion: true, grade: false, composite: true },
  text: { transform: true, layout: true, style: true, typography: true, timing: true, trim: false, keyframes: true, text: true, motion: true, grade: false, composite: true },
  sequence: { ...none, timing: true, trim: true, transform: true, keyframes: true, grade: true, composite: true },
  component: { transform: true, layout: true, style: true, typography: false, timing: true, trim: false, keyframes: true, text: false, motion: true, grade: false, composite: true },
  audio: { ...none, timing: true, trim: true },
  image: { transform: true, layout: true, style: true, typography: false, timing: true, trim: true, keyframes: true, text: false, motion: true, grade: true, composite: true },
  shape: { transform: true, layout: true, style: true, typography: false, timing: true, trim: false, keyframes: true, text: false, motion: true, grade: false, composite: true },
  group: { transform: true, layout: true, style: true, typography: false, timing: true, trim: false, keyframes: true, text: false, motion: true, grade: false, composite: true },
  captions: { ...none, timing: true },
  marker: none,
  adjustment: { ...none, timing: true, trim: true, keyframes: true, grade: true }
};

describe("capabilities & extensions", () => {
  test("editable capabilities expose the current operation-kind matrix", () => {
    for (const [kind, expected] of Object.entries(capabilityMatrix) as [PlanOperation["kind"], EditableCapabilities][]) {
      expect(editableCapabilities(kind, false)).toEqual(expected);
      expect(editableCapabilities(kind, true)).toEqual(none);
    }
  });

  test("a namespaced extension class compiles to a preserved extension effect", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: titleWith("vf:slideUp") });
    expect(check(graph)).toEqual([]);
    const title = compile(graph).sequences[0]?.operations.find((op) => op.kind === "title");
    expect(title?.effects).toContainEqual({ kind: "extension", namespace: "vf", name: "slideUp" });
  });

  test("a bare unknown class still fails loudly", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: titleWith("warp") });
    expect(check(graph).map((d) => d.code)).toContain("VML_CLASS_UNKNOWN");
  });

  test("an extension on a Gap fails the target check", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Gap duration="1s" class="vf:slideUp" />`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });
    expect(check(graph).map((d) => d.code)).toContain("VML_CLASS_TARGET");
  });

  test("native export reports a backend extension as unsupported", async () => {
    const graph = await loadSource({ [projectFile(root, "main.vml")]: titleWith("vf:slideUp") });
    const result = exportFcpXml(compile(graph));
    expect(result.unsupported.some((message) => /vf:slideUp/.test(message))).toBe(true);
  });

  test("native export reports authored transform, typography, and keyframes as unsupported", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Title>Styled`,
        `      <Transform x={0.5} y={0.7} />`,
        `      <Typography color="#ffffff" fontSize={64} />`,
        `      <Animate property="opacity">`,
        `        <Keyframe at="start" value={0} />`,
        `        <Keyframe at="end" value={1} />`,
        `      </Animate>`,
        `    </Title>`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });
    const result = exportFcpXml(compile(graph));

    expect(result.unsupported.some((message) => /transform/.test(message))).toBe(true);
    expect(result.unsupported.some((message) => /typography/.test(message))).toBe(true);
    expect(result.unsupported.some((message) => /keyframes/.test(message))).toBe(true);
  });

  test("VideoJSON export takes a known extension but reports an unknown namespace", async () => {
    const supported = await loadSource({ [projectFile(root, "main.vml")]: titleWith("vf:slideUp") });
    expect(exportVideoJson(compile(supported)).unsupported).toEqual([]);

    const unknown = await loadSource({ [projectFile(root, "main.vml")]: titleWith("xx:wiggle") });
    expect(exportVideoJson(compile(unknown)).unsupported.some((message) => /xx:wiggle/.test(message))).toBe(true);
  });

  test("VideoJSON supports background removal while native exports report it unsupported", () => {
    expect(videoJsonCapabilities.effects).toContain("background-removal");
    expect(unsupportedEffects([{ kind: "background-removal" }], nativeCapabilities)).toEqual(["background-removal"]);
  });

  test("VideoJSON projects dimensions, background, layers and audio volume", async () => {
    const graph = await loadSource({
      [projectFile(root, "main.vml")]: [
        `<Output profile="vertical-1080p30" background="#101010" />`,
        `<Asset id="music" file="./music.mp3" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Title>Hook</Title>`,
        `  </Storyline>`,
        `  <Audio ref="music" role="bed" />`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { music: { duration: "30s" } } };

    const out = exportVideoJson(compile(graph, facts));
    expect(out.width).toBe(1080);
    expect(out.background).toBe("#101010");
    expect(out.layers.find((layer) => layer.type === "text")?.text).toBe("Hook");
    const audio = out.layers.find((layer) => layer.type === "audio");
    expect(audio?.volume).toBeGreaterThan(0);
  });
});
