import { expect, test } from "vitest";
import { compile, loadProject, rational, toNumber, toRenderGraph, type HostFacts } from "../src/index.js";
import { memoryHost } from "./helpers.js";
const entry="/project/main.vml", transcript="/project/take.vmlt";
const facts: HostFacts={assets:{take:{duration:"6s"}},transcripts:{[transcript]:{words:[{id:"slow-word",text:"slow",start:rational(1,5),end:rational(9,5)},{id:"next-word",text:"next",start:rational(2),end:rational(3)}]}}};
async function project(items:string, prose="slow next") {
 const source=`<Asset id="take" file="take.mov" transcript="./take.vmlt"/><Sequence id="main"><Captions component="Word"/><Storyline>${items}</Storyline></Sequence>`;
 const graph=await loadProject(entry,memoryHost({[entry]:source,[transcript]:prose}));return {graph,plan:compile(graph,facts)};
}

test("reverse segment clips order caption occurrences in playback time",async()=>{
 const source='<Asset id="take" file="take.mov" transcript="./take.vmlt"/><Sequence id="main"><Storyline><Clip ref="take" segment="line" playback="reverse"/></Storyline></Sequence>';
 const graph=await loadProject(entry,memoryHost({[entry]:source,[transcript]:'<Segment id="line">slow next</Segment>'}));
 const compiled=compile(graph,facts);expect(compiled.sequences[0]?.operations[0]?.captions?.map(word=>word.text)).toEqual(["next","slow"]);
});

test("J-cut captions clamp partial negative lead and omit words fully before sequence zero",async()=>{
 const partial=await project('<Clip ref="take" range="1s..2.5s" speed="2" class="jcut-0.4"/>');
 const word=partial.plan.sequences[0]!.operations[0]!.captions?.find(caption=>caption.text==="slow");
 expect(word?.start).toEqual(rational(0));expect(toNumber(word!.duration)).toBeCloseTo(0.4);
 const off=await project('<Clip ref="take" range="3.5s..4.5s" class="jcut-1.6"/>');
 expect(off.plan.sequences[0]!.operations[0]!.captions).toEqual([]);
 expect(toRenderGraph(off.plan,{sequenceId:"main"}).layers.filter(layer=>layer.kind==="caption")).toEqual([]);
});
