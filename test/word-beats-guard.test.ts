import { expect, test } from "vitest";
import { applySourcePatches, compile, loadProject, lowerTimelinePatch, movedWordBeats, rational, type HostFacts, type ProjectGraph, type TimelinePatch } from "../src/index.js";
import { memoryHost } from "./helpers.js";

const entry = "/project/main.vml";

async function edited(files: Record<string, string>, facts: HostFacts, patch: (plan: ReturnType<typeof compile>) => TimelinePatch) {
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, patch(plan)));
  expect(result.diagnostics).toEqual([]);
  const after: ProjectGraph = await loadProject(entry, memoryHost({ ...files, ...result.files }));
  return movedWordBeats({ graph, plan }, { graph: after, plan: compile(after, facts) }, facts).map((found) => found.beat);
}

test("a word is known by the recording that says it, not the picture: a trim that hands a beat to another recording is caught", async () => {
  const files = {
    [entry]: [
      `<Asset id="camera" file="camera.mov"/><Asset id="one" file="one.wav" transcript="./one.vmlt"/><Asset id="two" file="two.wav" transcript="./two.vmlt"/>`,
      `<Multicam id="first" sync="manual" audio="one"><Angle id="cam" ref="camera" offset="0s"/><Angle id="one" ref="one" offset="0s"/></Multicam>`,
      `<Multicam id="second" sync="manual" audio="two"><Angle id="cam" ref="camera" offset="0s"/><Angle id="two" ref="two" offset="0s"/></Multicam>`,
      `<Sequence id="main"><Storyline><Clip ref="first" angle="cam" range="0s..2s" block="p"/><Clip ref="second" angle="cam" range="0s..2s" block="p"/></Storyline>`,
      `<Beat id="hit" on="p" word="so"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`
    ].join("\n"),
    "/project/one.vmlt": "so",
    "/project/two.vmlt": "so"
  };
  const audio = { duration: "5s", audioStreams: [{ index: 0, channels: 1, sampleRate: 48000 }] };
  const said = { words: [{ text: "so", start: rational(0), end: rational(1, 2) }] };
  const facts: HostFacts = { assets: { camera: { duration: "5s" }, one: audio, two: audio }, transcripts: { one: said, two: said } };
  expect(await edited(files, facts, (plan) => ({ kind: "trimItem", sequenceId: "main", operationId: plan.sequences[0]!.operations.find((operation) => operation.kind === "clip")!.id, edge: "start", frame: 30 }))).toEqual(["hit"]);
});

test("a trim that cuts into the word a beat marks keeps it on that word", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip ref="take" id="c" range="0s..4s"/></Storyline><Beat id="hit" on="c" word="so"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/take.vmlt": "so alpha so beta"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: ["so", "alpha", "so", "beta"].map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) })) } } };
  expect(await edited(files, facts, (plan) => ({ kind: "trimItem", sequenceId: "main", operationId: plan.sequences[0]!.operations[0]!.id, edge: "start", frame: 3 }))).toEqual([]);
});

test("splitting a placement through a word a beat marks keeps it on that word", async () => {
  const files = {
    [entry]: `import Child from "./child.vml"\n<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Child id="c"/></Storyline><Beat id="hit" on="p" word="so alpha"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/child.vml": `<Sequence id="child"><Storyline><Clip ref="take" block="p" range="0s..4s"/></Storyline></Sequence>`,
    "/project/take.vmlt": "so alpha so beta"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: ["so", "alpha", "so", "beta"].map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) })) } } };
  expect(await edited(files, facts, (plan) => ({ kind: "splitItem", sequenceId: "main", operationId: plan.sequences.find((sequence) => sequence.id === "main")!.operations[0]!.id, frame: 7 }))).toEqual([]);
});

test("adjacent sayings of one word stay distinct words", async () => {
  const source = (range: string) => `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip ref="take" id="c" range="${range}"/></Storyline><Beat id="hit" on="c" word="so so"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`;
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [0, 1, 2].map((index) => ({ text: "so", start: rational(index), end: rational(index + 1) })) } } };
  // An edit that leaves the beat in place while its first word goes: it lands on words 2-3.
  const graph = await loadProject(entry, memoryHost({ [entry]: source("0s..3s"), "/project/take.vmlt": "so so so" }));
  const after = await loadProject(entry, memoryHost({ [entry]: source("1s..3s"), "/project/take.vmlt": "so so so" }));
  expect(movedWordBeats({ graph, plan: compile(graph, facts) }, { graph: after, plan: compile(after, facts) }, facts).map((found) => found.beat)).toEqual(["hit"]);
});

test("a trim that cuts away the words a beat marks takes the beat and what hangs on it; one that hides a moment or an exported beat takes what hangs there", async () => {
  const take = `<Asset id="take" file="take.mov" transcript="./take.vmlt"><Moment id="snap" at="3s"/></Asset>`;
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: ["so", "alpha", "so", "beta"].map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) })) } } };
  const trimmed = async (files: Record<string, string>, edge: "start" | "end", frame: number, kind: "storyline" | "audio" = "storyline") => {
    const graph = await loadProject(entry, memoryHost(files));
    const plan = compile(graph, facts);
    const item = plan.sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => (kind === "audio" ? operation.kind === "audio" : operation.track === "storyline"))!;
    const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "trimItem", sequenceId: "main", operationId: item.id, edge, frame }));
    expect(result.diagnostics).toEqual([]);
    const text = result.files[entry] ?? "";
    compile(await loadProject(entry, memoryHost({ ...files, ...result.files })), facts);
    return text;
  };
  // Trimmed into the word, but not past it: the beat and what hangs on it stay on what is left of it.
  const clipped = await trimmed({ [entry]: `${take}\n<Sequence id="main"><Storyline><Clip ref="take" id="c" range="0s..4s"/></Storyline><Beat id="hit" on="c" word="so"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`, "/project/take.vmlt": "so alpha so beta" }, "start", 3);
  expect(clipped).toContain(`<Beat id="hit" on="c" word="so"/>`);
  expect(clipped).toContain("HIT");
  // A later saying keeps its place when the trim only clips an earlier one.
  const later = await trimmed({ [entry]: `${take}\n<Sequence id="main"><Storyline><Clip ref="take" id="c" range="0s..4s"/></Storyline><Beat id="hit" on="c" word="so" occurrence="2"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`, "/project/take.vmlt": "so alpha so beta" }, "start", 3);
  expect(later).toContain(`<Beat id="hit" on="c" word="so" occurrence="2"/>`);
  // Trimming sound hides its moments too.
  const sound = await trimmed({ [entry]: `${take}\n<Sequence id="main"><Storyline><Gap duration="5s"/></Storyline><Beat id="base" at="0s"/><Audio role="sfx" id="hit" ref="take" on="base" range="0s..4s"/><Title on="hit.snap" duration="0.1s">SNAP</Title></Sequence>`, "/project/take.vmlt": "so alpha so beta" }, "end", 60, "audio");
  expect(sound).not.toContain("SNAP");
  const words = await trimmed({ [entry]: `${take}\n<Sequence id="main"><Storyline><Clip ref="take" id="c" range="0s..4s"/></Storyline><Beat id="hit" on="c" word="so"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`, "/project/take.vmlt": "so alpha so beta" }, "start", 15);
  expect(words).not.toMatch(/HIT|id="hit"/);
  const moment = await trimmed({ [entry]: `${take}\n<Sequence id="main"><Storyline><Clip ref="take" id="c" range="0s..4s"/></Storyline><Title on="c.snap" duration="0.1s">SNAP</Title></Sequence>`, "/project/take.vmlt": "so alpha so beta" }, "end", 60);
  expect(moment).not.toContain("SNAP");
  const exported = await trimmed({
    [entry]: `import Child from "./child.vml"\n${take}\n<Sequence id="main"><Storyline><Child/></Storyline><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/child.vml": `<Sequence id="child"><Storyline><Gap duration="4s"/></Storyline><Beat id="hit" at="3s" export={true}/></Sequence>`,
    "/project/take.vmlt": "so alpha so beta"
  }, "end", 60);
  expect(exported).not.toContain("HIT");
});

test("a phrase across a placement split keeps its whole span", async () => {
  const files = {
    [entry]: `import Child from "./child.vml"\n<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Child id="c"/></Storyline><Beat id="hit" on="p" word="so alpha"/><Title on="hit">HIT</Title></Sequence>`,
    "/project/child.vml": `<Sequence id="child"><Storyline><Clip ref="take" block="p" range="0s..4s"/></Storyline></Sequence>`,
    "/project/take.vmlt": "so alpha so beta"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: ["so", "alpha", "so", "beta"].map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) })) } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId: plan.sequences.find((sequence) => sequence.id === "main")!.operations[0]!.id, frame: 7 }));
  const after = compile(await loadProject(entry, memoryHost({ ...files, ...result.files })), facts);
  const hit = after.sequences.find((sequence) => sequence.id === "main")!.hooks.find((hook) => hook.id === "hit")!;
  expect([hit.range.start, hit.range.end]).toEqual([rational(0), rational(3, 2)]);
});

test("the same recorded word played twice in a row stays two plays", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="a" ref="take" range="0s..0.5s"/><Clip id="mid" ref="take" range="1s..1.5s"/><Clip id="b" ref="take" range="0s..0.5s"/></Storyline><Beat id="hit" on="a" word="so"/><Title on="hit">HIT</Title></Sequence>`,
    "/project/take.vmlt": "so alpha"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "so", start: rational(0), end: rational(1, 2) }, { text: "alpha", start: rational(1), end: rational(3, 2) }] } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const mid = plan.sequences[0]!.operations.find((operation) => operation.semanticId === "mid")!;
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "moveItem", sequenceId: "main", operationId: mid.id, frame: 45 }));
  const afterGraph = await loadProject(entry, memoryHost({ ...files, ...result.files }));
  const after = compile(afterGraph, facts);
  // a and b now play back to back: "so", then "so" again from its start.
  expect(after.sequences[0]!.operations.filter((operation) => operation.track === "storyline").map((operation) => operation.semanticId)).toEqual(["a", "b", "mid"]);
  const hit = after.sequences[0]!.hooks.find((hook) => hook.id === "hit")!;
  expect([hit.range.start, hit.range.end]).toEqual([rational(0), rational(1, 2)]);
});

test("two words a correction writes for one recorded word stay two words", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="c" ref="take" range="0s..1s" words="going to"/></Storyline><Beat id="hit" on="c" word="going"/><Beat id="both" on="c" word="going to"/></Sequence>`,
    "/project/take.vmlt": "gonna"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "gonna", start: rational(0), end: rational(1) }] } } };
  const plan = compile(await loadProject(entry, memoryHost(files)), facts);
  const hooks = plan.sequences[0]!.hooks;
  const span = (id: string) => hooks.find((hook) => hook.id === id)!.range;
  expect(cmpSpan(span("hit"))).toEqual([0, 0.5]);
  expect(cmpSpan(span("both"))).toEqual([0, 1]);
});

test("an edit that drops one play of a replayed word a beat marks is caught", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="a" ref="take" block="p" range="0s..1s"/><Clip id="b" ref="take" block="p" range="0s..1s"/></Storyline><Beat id="hit" on="p" word="so"/><Title on="hit">HIT</Title></Sequence>`,
    "/project/take.vmlt": "so"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "so", start: rational(0), end: rational(1, 2) }] } } };
  expect(await edited(files, facts, (plan) => ({ kind: "trimItem", sequenceId: "main", operationId: plan.sequences[0]!.operations.find((operation) => operation.semanticId === "a")!.id, edge: "start", frame: 15 }))).toEqual(["hit"]);
});

function cmpSpan(range: { start: { num: number; den: number }; end: { num: number; den: number } }) {
  return [range.start.num / range.start.den, range.end.num / range.end.den];
}

test("trimming a transcript shorthand segment takes the beat on a word it cuts away", async () => {
  const files = {
    [entry]: `import T from "./take.vmlt"\n<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Transcript ref={T}/></Storyline><Beat id="hit" on="s" word="so"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/take.vmlt": `<Segment id="s">so alpha so beta</Segment>`
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: ["so", "alpha", "so", "beta"].map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) })) } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const segment = plan.sequences[0]!.operations.find((operation) => operation.transcript?.segment === "s")!;
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "trimItem", sequenceId: "main", operationId: segment.id, edge: "start", frame: 30 }));
  expect(result.diagnostics).toEqual([]);
  expect(result.files[entry]).not.toMatch(/HIT|id="hit"/);
  compile(await loadProject(entry, memoryHost({ ...files, ...result.files })), facts);
});

test("trimming one shorthand segment leaves what hangs on a sibling segment named like its anchors", async () => {
  const files = {
    [entry]: `import T from "./take.vmlt"\n<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Transcript ref={T}/></Storyline><Title on="c.foo" duration="0.1s">KEEP</Title></Sequence>`,
    "/project/take.vmlt": `<Segment id="c">so alpha</Segment> <Segment id="c.foo">so beta</Segment>`
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: ["so", "alpha", "so", "beta"].map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) })) } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const segment = plan.sequences[0]!.operations.find((operation) => operation.transcript?.segment === "c")!;
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "trimItem", sequenceId: "main", operationId: segment.id, edge: "end", frame: 33 }));
  expect(result.diagnostics).toEqual([]);
  expect(result.files[entry] ?? graph.documents.get(entry)?.text).toContain("KEEP");
});

test("a beat a cut both repairs and takes away is taken away, without conflicting edits", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"><Moment id="span" range="0s..2.1s"/></Asset>\n<Sequence id="main"><Storyline><Clip ref="take" id="c" range="0s..4s"/></Storyline><Beat id="hit" on="c.span" word="so" occurrence="2"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/take.vmlt": "so alpha so beta"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: ["so", "alpha", "so", "beta"].map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) })) } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const clip = plan.sequences[0]!.operations.find((operation) => operation.kind === "clip")!;
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "cutRangeInItem", sequenceId: "main", operationId: clip.id, range: { start: rational(0), end: rational(11, 5) } }));
  expect(result.diagnostics).toEqual([]);
  expect(result.files[entry]).not.toMatch(/HIT|id="hit"/);
});

test("a word split between two placements is one word to a trim: it keeps the beat on what is left of it", async () => {
  const files = {
    [entry]: `import Child from "./child.vml"\n<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Child id="c"/></Storyline><Beat id="hit" on="c" word="so"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/child.vml": `import Inner from "./inner.vml"\n<Sequence id="child"><Storyline><Gap duration="1s"/><Inner range="0s..0.25s"/><Inner range="0.25s..4s"/></Storyline></Sequence>`,
    "/project/inner.vml": `<Sequence id="inner"><Storyline><Clip ref="take" range="0s..4s"/></Storyline></Sequence>`,
    "/project/take.vmlt": "so alpha so beta"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: ["so", "alpha", "so", "beta"].map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) })) } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const placement = plan.sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.kind === "sequence")!;
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "trimItem", sequenceId: "main", operationId: placement.id, edge: "start", frame: 39 }, facts));
  expect(result.diagnostics).toEqual([]);
  expect(result.files[entry]).toContain("HIT");
});

test("a caption that says a word twice counts twice", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip ref="take" id="c" range="0s..5s"/></Storyline><Beat id="hit" on="c" word="ha" occurrence="3"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/take.vmlt": "ha-ha ha"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "ha-ha", start: rational(1), end: rational(3, 2) }, { text: "ha", start: rational(3), end: rational(7, 2) }] } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "trimItem", sequenceId: "main", operationId: plan.sequences[0]!.operations[0]!.id, edge: "start", frame: 3 }, facts));
  expect(result.diagnostics).toEqual([]);
  expect(result.files[entry]).toContain(`occurrence="3"`);
});

test("overlapping sayings of a phrase are counted by place, not by when they start", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip ref="take" id="c" range="0s..4s"/></Storyline><Beat id="hit" on="c" word="ha ha"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/take.vmlt": "alpha ha-ha ha"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "alpha", start: rational(0), end: rational(1, 2) }, { text: "ha-ha", start: rational(1), end: rational(3, 2) }, { text: "ha", start: rational(2), end: rational(5, 2) }] } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "trimItem", sequenceId: "main", operationId: plan.sequences[0]!.operations[0]!.id, edge: "start", frame: 15 }, facts));
  expect(result.diagnostics).toEqual([]);
  expect(result.files[entry]).not.toContain("occurrence=");
});

test("words no recording plays are never joined", async () => {
  const files = {
    [entry]: `import T from "./take.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={T}/></Storyline><Beat id="hit" on="b" word="so"/></Sequence>`,
    "/project/take.vmlt": `<Segment id="a">so</Segment> <Segment id="b">so</Segment>`
  };
  const facts: HostFacts = { transcripts: { take: { words: [{ text: "so", start: rational(0), end: rational(1) }, { text: "so", start: rational(1), end: rational(2) }] } } };
  const plan = compile(await loadProject(entry, memoryHost(files)), facts);
  const hit = plan.sequences[0]!.hooks.find((hook) => hook.id === "hit")!;
  expect([hit.range.start, hit.range.end]).toEqual([rational(1), rational(2)]);
});

test("two corrected words over the recording stay two words, clip after clip", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="a" ref="take" range="0s..1s"/><Clip id="b" ref="take" range="1s..2s"/></Storyline><Beat id="hit" on="a" word="so"/><Beat id="other" on="b" word="so"/></Sequence>`,
    "/project/take.vmlt": `<Segment id="s" words="so so">x y</Segment>`
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "x", start: rational(0), end: rational(1, 5) }, { text: "y", start: rational(9, 5), end: rational(2) }] } } };
  const plan = compile(await loadProject(entry, memoryHost(files)), facts);
  const span = (id: string) => plan.sequences[0]!.hooks.find((hook) => hook.id === id)!.range;
  expect(cmpSpan(span("hit"))[1]).toBeLessThanOrEqual(1);
  expect(cmpSpan(span("other"))[0]).toBeGreaterThanOrEqual(1);
});

test("two corrected words over one recorded word stay two when a split falls between them", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="a" ref="take" range="0s..2s"/></Storyline><Beat id="hit" on="a" word="so" occurrence="2"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/take.vmlt": `<Segment id="s" words="so so">gonna</Segment>`
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "gonna", start: rational(0), end: rational(2) }] } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId: plan.sequences[0]!.operations[0]!.id, frame: 30 }, facts));
  expect(result.diagnostics).toEqual([]);
  const after = compile(await loadProject(entry, memoryHost({ ...files, ...result.files })), facts);
  expect(cmpSpan(after.sequences[0]!.hooks.find((hook) => hook.id === "hit")!.range)[0]).toBe(1);
});

test("corrected words written like the recorded word stay two when a split falls between them", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="a" ref="take" range="0s..2s"/></Storyline><Beat id="hit" on="a" word="don't" occurrence="2"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/take.vmlt": `<Segment id="s" words="don't don't">dont</Segment>`
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "dont", start: rational(0), end: rational(2) }] } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId: plan.sequences[0]!.operations[0]!.id, frame: 30 }, facts));
  expect(result.diagnostics).toEqual([]);
  const after = compile(await loadProject(entry, memoryHost({ ...files, ...result.files })), facts);
  expect(cmpSpan(after.sequences[0]!.hooks.find((hook) => hook.id === "hit")!.range)[0]).toBe(1);
});

test("corrected words spread evenly over as many recorded words stay two when a split falls between them", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="c" ref="take" range="0s..2s"/></Storyline><Beat id="hit" on="c" word="so" occurrence="2"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/take.vmlt": `<Segment id="s" words="so so">x y</Segment>`
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "x", start: rational(0), end: rational(9, 5) }, { text: "y", start: rational(9, 5), end: rational(2) }] } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "splitItem", sequenceId: "main", operationId: plan.sequences[0]!.operations[0]!.id, frame: 30 }, facts));
  expect(result.diagnostics).toEqual([]);
  const after = compile(await loadProject(entry, memoryHost({ ...files, ...result.files })), facts);
  expect(cmpSpan(after.sequences[0]!.hooks.find((hook) => hook.id === "hit")!.range)[0]).toBe(1);
});

test("without facts, corrected words are not joined by timing either", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="a" ref="take" range="0s..1s"/><Clip id="b" ref="take" range="1s..2s"/></Storyline><Beat id="hit" on="b" word="so"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/take.vmlt": `<Segment id="s" words="so so">gonna</Segment>`
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "gonna", start: rational(0), end: rational(2) }] } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const b = plan.sequences[0]!.operations.find((operation) => operation.semanticId === "b")!;
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "trimItem", sequenceId: "main", operationId: b.id, edge: "start", frame: 33 }));
  expect(result.diagnostics).toEqual([]);
  expect(result.files[entry]).toContain("HIT");
});

test("a trim keeps a beat on its own word when another word starts at the same time", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip ref="take" id="c" range="0s..3s"/></Storyline><Beat id="hit" on="c" word="beta"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/take.vmlt": "alpha beta"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "alpha", start: rational(0), end: rational(1, 5) }, { text: "beta", start: rational(0), end: rational(2) }] } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "trimItem", sequenceId: "main", operationId: plan.sequences[0]!.operations[0]!.id, edge: "start", frame: 9 }, facts));
  expect(result.diagnostics).toEqual([]);
  expect(result.files[entry]).toContain("HIT");
});

test("without facts, two sayings of a word in adjacent clips are never joined", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="a" ref="take" range="0s..1s"/><Clip id="b" ref="take" range="1s..2s"/></Storyline><Beat id="hit" on="b" word="so"/><Title on="hit" duration="0.1s">HIT</Title></Sequence>`,
    "/project/take.vmlt": "so so"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "so", start: rational(0), end: rational(1) }, { text: "so", start: rational(1), end: rational(2) }] } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const b = plan.sequences[0]!.operations.find((operation) => operation.semanticId === "b")!;
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "trimItem", sequenceId: "main", operationId: b.id, edge: "start", frame: 33 }));
  expect(result.diagnostics).toEqual([]);
  expect(result.files[entry]).toContain("HIT");
});

test("trimming a placement leaves what hangs on a name that only looks like its own and another placement lends", async () => {
  const files = {
    [entry]: `import Child from "./child.vml"\n<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Child id="c" range="0s..2s"/><Child id="d" range="2s..4s"/></Storyline><Title on="c.hit" duration="0.1s">KEEP</Title></Sequence>`,
    // The child exports "c.hit" over its 1s..4s: both placements play part of it.
    "/project/child.vml": `<Sequence id="child"><Storyline><Gap duration="1s"/><Title id="tail" duration="3s">x</Title></Storyline><Beat id="c.hit" on="tail" export={true}/></Sequence>`,
    "/project/take.vmlt": "so"
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } } };
  const graph = await loadProject(entry, memoryHost(files));
  const plan = compile(graph, facts);
  const c = plan.sequences.find((sequence) => sequence.id === "main")!.operations.find((operation) => operation.semanticId === "c")!;
  const result = applySourcePatches(graph, lowerTimelinePatch(graph, plan, { kind: "trimItem", sequenceId: "main", operationId: c.id, edge: "end", frame: 15 }, facts));
  expect(result.diagnostics).toEqual([]);
  expect(result.files[entry] ?? graph.documents.get(entry)?.text).toContain("KEEP");
});

test("dropping one play of a corrected word a beat marks is caught", async () => {
  const files = {
    [entry]: `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="a" ref="take" block="p" range="0s..3s"/><Clip id="b" ref="take" block="p" range="0s..3s"/></Storyline><Beat id="hit" on="p" word="so"/><Title on="hit">HIT</Title></Sequence>`,
    "/project/take.vmlt": `<Segment id="s" words="so">x y</Segment>`
  };
  const facts: HostFacts = { assets: { take: { duration: "10s" } }, transcripts: { take: { words: [{ text: "x", start: rational(0), end: rational(1) }, { text: "y", start: rational(1), end: rational(2) }] } } };
  expect(await edited(files, facts, (plan) => ({ kind: "trimItem", sequenceId: "main", operationId: plan.sequences[0]!.operations.find((operation) => operation.semanticId === "a")!.id, edge: "start", frame: 60 }))).toEqual(["hit"]);
});

test("skips saidWords reconstruction when a sequence has only after= beats or no eligible matching word beat", async () => {
  const words = ["so", "alpha", "so", "beta", "gamma"].map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) }));
  let transcriptReads = 0;
  const facts: HostFacts = {
    assets: { take: { duration: "10s" } },
    get transcripts() {
      transcriptReads += 1;
      return { take: { words } };
    }
  };

  // Five after= beats and zero word beats: never reconstructs saidWords.
  const afterOnlyFiles = {
    [entry]: [
      `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>`,
      `<Sequence id="main"><Storyline><Clip id="c" ref="take" range="0s..5s"/></Storyline>`,
      `<Beat id="b1" after="c"/>`,
      `<Beat id="b2" after="b1" offset="0.1s"/>`,
      `<Beat id="b3" after="b2" offset="0.1s"/>`,
      `<Beat id="b4" after="b3" offset="0.1s"/>`,
      `<Beat id="b5" after="b4" offset="0.1s"/>`,
      `</Sequence>`
    ].join("\n"),
    "/project/take.vmlt": "so alpha so beta gamma"
  };
  const beforeGraph = await loadProject(entry, memoryHost(afterOnlyFiles));
  const beforePlan = compile(beforeGraph, facts);
  const afterGraph = await loadProject(entry, memoryHost({ ...afterOnlyFiles, [entry]: afterOnlyFiles[entry].replace(`range="0s..5s"`, `range="1s..5s"`) }));
  const afterPlan = compile(afterGraph, facts);
  transcriptReads = 0;
  expect(movedWordBeats({ graph: beforeGraph, plan: beforePlan }, { graph: afterGraph, plan: afterPlan }, facts)).toEqual([]);
  expect(transcriptReads).toBe(0);

  // Word beat newly added in after (not a word beat in before): skips saidWords.
  const addedWordBeatGraph = await loadProject(
    entry,
    memoryHost({ ...afterOnlyFiles, [entry]: afterOnlyFiles[entry].replace(`<Beat id="b5" after="b4" offset="0.1s"/>`, `<Beat id="b5" on="c" word="beta"/>`) })
  );
  const addedWordBeatPlan = compile(addedWordBeatGraph, facts);
  transcriptReads = 0;
  expect(movedWordBeats({ graph: beforeGraph, plan: beforePlan }, { graph: addedWordBeatGraph, plan: addedWordBeatPlan }, facts)).toEqual([]);
  expect(transcriptReads).toBe(0);

  // Word beat present in both graphs, but its hook is absent in after.plan: skips saidWords.
  const unplacedSource = `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="c" ref="take" range="0s..5s"/></Storyline><Beat id="hit" on="c" word="alpha"/></Sequence>`;
  const placedBefore = await loadProject(entry, memoryHost({ [entry]: unplacedSource, "/project/take.vmlt": "so alpha so beta gamma" }));
  const placedBeforePlan = compile(placedBefore, facts);
  const unplacedAfterPlan = {
    sequences: placedBeforePlan.sequences.map((sequence) => ({
      ...sequence,
      hooks: sequence.hooks.filter((hook) => hook.id !== "hit")
    }))
  };
  transcriptReads = 0;
  expect(movedWordBeats({ graph: placedBefore, plan: placedBeforePlan }, { graph: placedBefore, plan: unplacedAfterPlan }, facts)).toEqual([]);
  expect(transcriptReads).toBe(0);
});

test("reuses before and after saidWords across multiple word beats, offsets, and nested sequences", async () => {
  const words = ["so", "alpha", "so", "beta", "gamma", "delta"].map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) }));
  let transcriptReads = 0;
  const facts: HostFacts = {
    assets: { take: { duration: "10s" } },
    get transcripts() {
      transcriptReads += 1;
      return { take: { words } };
    }
  };
  const makeFiles = (firstRange: string) => ({
    [entry]: [
      `import Child from "./child.vml"`,
      `<Asset id="take" file="take.mov" transcript="./take.vmlt"/>`,
      `<Sequence id="main"><Storyline><Child id="p"/></Storyline>`,
      `<Beat id="moved" on="seg" word="so"/>`,
      `<Beat id="stable" on="seg" word="beta"/>`,
      `<Beat id="shifted" on="seg" word="gamma" offset="0.2s"/>`,
      `<Beat id="tail" on="seg" word="delta" offset="-0.1s"/>`,
      `</Sequence>`
    ].join("\n"),
    "/project/child.vml": `<Sequence id="child"><Storyline><Clip ref="take" block="seg" range="${firstRange}"/><Clip ref="take" block="seg" range="2s..6s"/></Storyline></Sequence>`,
    "/project/take.vmlt": "so alpha so beta gamma delta"
  });
  const beforeGraph = await loadProject(entry, memoryHost(makeFiles("0s..2s")));
  const beforePlan = compile(beforeGraph, facts);
  const afterGraph = await loadProject(entry, memoryHost(makeFiles("1s..2s")));
  const afterPlan = compile(afterGraph, facts);

  transcriptReads = 0;
  const moved = movedWordBeats({ graph: beforeGraph, plan: beforePlan }, { graph: afterGraph, plan: afterPlan }, facts);
  expect(moved).toEqual([{ sequenceId: "main", beat: "moved" }]);
  // Only `main` has eligible word beats (not `child`), and `saidWords` runs once for before and once for after.
  expect(transcriptReads).toBe(2);
});

test("retakes option allows moving onto another recording while still catching a move within the same recording", async () => {
  const words = ["so", "alpha", "so", "beta"].map((text, index) => ({ text, start: rational(index), end: rational(index * 2 + 1, 2) }));
  const facts: HostFacts = {
    assets: { takeA: { duration: "10s" }, takeB: { duration: "10s" } },
    transcripts: { takeA: { words }, takeB: { words } }
  };
  const source = (clipRef: string, range: string) =>
    `<Asset id="takeA" file="a.mov" transcript="./takeA.vmlt"/><Asset id="takeB" file="b.mov" transcript="./takeB.vmlt"/>\n<Sequence id="main"><Storyline><Clip id="c" ref="${clipRef}" range="${range}"/></Storyline><Beat id="hit" on="c" word="so"/></Sequence>`;

  const baseFiles = { "/project/takeA.vmlt": "so alpha so beta", "/project/takeB.vmlt": "so alpha so beta" };
  const beforeGraph = await loadProject(entry, memoryHost({ ...baseFiles, [entry]: source("takeA", "0s..4s") }));
  const beforePlan = compile(beforeGraph, facts);

  // Replaced with a new take (different recording): caught by default, allowed with retakes: true.
  const retakeGraph = await loadProject(entry, memoryHost({ ...baseFiles, [entry]: source("takeB", "0s..4s") }));
  const retakePlan = compile(retakeGraph, facts);
  expect(movedWordBeats({ graph: beforeGraph, plan: beforePlan }, { graph: retakeGraph, plan: retakePlan }, facts)).toEqual([{ sequenceId: "main", beat: "hit" }]);
  expect(movedWordBeats({ graph: beforeGraph, plan: beforePlan }, { graph: retakeGraph, plan: retakePlan }, facts, { retakes: true })).toEqual([]);

  // Same recording, cut away the first "so" so the beat lands on the second "so": caught even with retakes: true.
  const sameRecordingGraph = await loadProject(entry, memoryHost({ ...baseFiles, [entry]: source("takeA", "1s..4s") }));
  const sameRecordingPlan = compile(sameRecordingGraph, facts);
  expect(movedWordBeats({ graph: beforeGraph, plan: beforePlan }, { graph: sameRecordingGraph, plan: sameRecordingPlan }, facts, { retakes: true })).toEqual([{ sequenceId: "main", beat: "hit" }]);
});
