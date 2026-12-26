import { describe, expect, test } from "vitest";
import { compile, editorialDiagnostics, loadProject, toRenderGraph } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const main = projectFile(root, "main.vml");

async function plan(kind: "Title" | "Text", inside: string) {
  return compile(await loadProject(main, memoryHost({
    [main]: `<Sequence id="main"><Storyline><${kind} duration="2s">${inside}</${kind}></Storyline></Sequence>`
  }, root)));
}

async function words(kind: "Title" | "Text", inside: string) {
  return toRenderGraph(await plan(kind, inside)).layers.map((layer) => layer.text);
}

const broken = "\n      Two  words\n      here\n    ";

describe.each(["Title", "Text"] as const)("the lines of a <%s>", (kind) => {
  test("run on over the lines of the source, whatever other wrap is set", async () => {
    for (const type of ["", "<Typography fontSize={90} />", "<Typography wrap={false} />", "<Typography wrap={true} />", `<Typography wrap="nowrap" />`, `<Typography wrap="normal" />`]) {
      expect(await words(kind, `${broken}${type}`)).toEqual(["Two words here"]);
    }
  });

  test("stay broken where they are written when their type keeps the breaks", async () => {
    expect(await words(kind, `${broken}<Typography wrap="pre-line" />\n  `)).toEqual(["Two words\nhere"]);
    expect(await words(kind, `<Typography wrap="pre-line" />One\r\n\r\nTwo`)).toEqual(["One\n\nTwo"]);
  });
});

test("a label under a title's own second line collides with it, as one under a wrapped line does", async () => {
  const diagnose = async (type: string) => {
    const graph = await loadProject(main, memoryHost({ [main]: `<Sequence id="main"><Storyline><Title id="base" duration="4s">Base<Transform y={0.7} /></Title></Storyline>
      <Text on="base" duration="2s">One\ntwo\nthree<Typography fontSize={100} ${type} /></Text>
      <Text on="base" duration="2s">Under<Typography fontSize={60} /><Transform y={0.12} /></Text></Sequence>` }, root));
    return editorialDiagnostics(compile(graph), {}).map((diagnostic) => diagnostic.code);
  };
  expect(await diagnose("")).toEqual([]);
  expect(await diagnose('wrap="pre-line"')).toEqual(["VML_TEXT_COLLISION"]);
});
