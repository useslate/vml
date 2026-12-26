import { expect, test } from "vitest";
import { compile, loadProject, sha256Hex, toRenderGraph, type HostFacts } from "../src/index.js";
import { loadFixture, memoryHost, projectFile } from "./helpers.js";

/**
 * An edit written before Wheels, HueCurve, Correction, `log`, the voice processors, speech ducking
 * and loudness existed. Its plan and render graph are pinned to what the compiler made of it at
 * 352462d023, byte for byte, so none of those may change an edit that does not use them.
 */
const root = "/project";
const main = projectFile(root, "main.vml");
const files: Record<string, string> = {
  [main]: `import Child from "./child.vml"

<Asset id="cam" file="./cam.mp4" cleanup={0.7} />
<Asset id="music" file="./music.wav" />
<Asset id="still" file="./still.png" />
<Sequence id="main" size="1920x1080" fps="30">
  <Bus id="music" under="dialogue" gain="-3dB"><Animate property="gain"><Keyframe at="start" value={1} /><Keyframe at="2s" value={0.5} /></Animate></Bus>
  <Bus id="score" route="music" pan={0.2} />
  <Bus id="master" limiter={0.9} release="200ms" gain={0.8} />
  <Storyline>
    <Clip id="base" ref="cam" range="1s..5s" lut="./log.cube" lutIntensity={0.8}>
      <Effects>
        <Color exposure={0.55} contrast={1.26}><Animate property="exposure"><Keyframe at="start" value={0} /><Keyframe at="end" value={1} easing="easeInOut" /></Animate></Color>
        <Levels channel="red" gamma={1.1} />
        <Curves points={[[0,0],[0.5,0.53],[1,1]]} />
        <Blur radius={2} />
        <Lut file="./warm.cube" intensity={0.42} />
        <Sharpen amount={0.3} />
      </Effects>
      <Mask shape="ellipse" x={100} y={50} width={400} height={300} feather={20} />
    </Clip>
    <Transition kind="crossfade" duration="0.4s" />
    <Clip ref="cam" range="10s..12s" gain="-3dB" />
    <Clip ref="cam" range="6s..9s" speed="2x"><Style filterBrightness={1.1} filterBlur={1} /></Clip>
    <Child><Effects><Color saturation={1.2} /></Effects></Child>
  </Storyline>
  <Image ref="still" on="base" offset="1s" duration="2s" region="pip-top-right"><Effects><Color temperature={0.2} /></Effects></Image>
  <Adjustment id="look" opacity={0.6}><Effects><Color vibrance={0.3} /><Lut file="./look.cube" /></Effects><Mask shape="rectangle" x={0} y={0} width={960} height={1080} feather={40} /></Adjustment>
  <Audio role="bed" ref="music" under="dialogue" autoLevel={0.9} fadeIn="1s" fadeOut="2s" />
  <Audio role="sfx" ref="music" on="base" offset="0.5s" range="0s..1s" bus="score" pan={-0.3} />
</Sequence>`,
  [projectFile(root, "child.vml")]: `<Asset id="inner" file="./inner.mov" />
<Sequence id="child" size="1920x1080" fps="30"><Bus id="master" limiter={0.8} /><Bus id="dialogue" gain={0.9} /><Storyline><Clip ref="inner" range="0s..4s" audio="on"><Effects><Curves channel="blue" points={[[0,0.05],[1,0.95]]} /></Effects></Clip></Storyline><Adjustment><Effects><Color exposure={-0.2} /></Effects></Adjustment></Sequence>`
};
const facts: HostFacts = { assets: { cam: { duration: "20s", hasAudio: true, hasVideo: true }, music: { duration: "60s", hasAudio: true }, inner: { duration: "10s", hasAudio: true, hasVideo: true } } };

test("an edit without the new grade, log or sound tags compiles to the plan and graph it always did", async () => {
  const plan = compile(await loadProject(main, memoryHost(files, root)), facts);
  expect({ plan: sha256Hex(JSON.stringify(plan)), graph: sha256Hex(JSON.stringify(toRenderGraph(plan))) }).toMatchInlineSnapshot(`
    {
      "graph": "443a90f4603257fd78a4b5ec71ea411304cc073bdb4abccbdb1a8cff627e327c",
      "plan": "201d675ae3bf59127b2e89fbd7ad62a517f7457c13d5a7205b9bec222c887a26",
    }
  `);
});

test("a real edit's plan and graph are unchanged too", async () => {
  const { graph, facts: fixtureFacts } = await loadFixture();
  const plan = compile(graph, fixtureFacts);
  // Source ranges and the transcript carry the absolute fixture path; only the edit counts here.
  const text = (value: unknown) => JSON.stringify(value, (key, entry) => (key.endsWith("Hash") ? undefined : typeof entry === "string" ? entry.split("/fixtures/").at(-1) : entry));
  expect({ plan: sha256Hex(text(plan)), graph: sha256Hex(text(toRenderGraph(plan))) }).toMatchInlineSnapshot(`
    {
      "graph": "343ebae64b962f0ac1f3fd0a8738a1d48f8ad17c6404f6a9844a454d5d898f59",
      "plan": "6626b453974cda71fc13cbb36d4178c5d4386d5d6825b559dfe4879ee0ebc98e",
    }
  `);
});
