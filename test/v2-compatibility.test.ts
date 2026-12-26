import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { check, compile, hostFactsSchema, loadProject, migrateProjectToV2 } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const testRoot = path.dirname(new URL(import.meta.url).pathname);
const v1FixtureRoot = path.join(testRoot, "fixtures", "treehouse-ladder-v1");
const v1FixtureEntry = path.join(v1FixtureRoot, "main.vml");
const currentFixtureRoot = path.join(testRoot, "fixtures", "treehouse-ladder");

describe("VML 1 compatibility through the V2 path", () => {
  test("migrates the preserved V1 fixture to shorthand without changing the input fixture", async () => {
    const graph = await loadProject(v1FixtureEntry);
    const v1FactsJson: unknown = JSON.parse(await readFile(path.join(v1FixtureRoot, "main.vml.json"), "utf8"));
    const facts = hostFactsSchema.parse(v1FactsJson);

    expect(check(graph, facts)).toEqual([]);

    const plan = compile(graph, facts);
    expect(plan.version).toBe("vml/plan@3");
    expect(plan.sequences.find((sequence) => sequence.id === "main")?.operations[0]?.origin.kind).toBe("clip");

    const migration = migrateProjectToV2(graph, facts);
    const migratedMain = migration.files[v1FixtureEntry];
    const migratedTranscript = migration.files[path.join(v1FixtureRoot, "transcripts", "interview.vmlt")];

    expect(migration.diagnostics).toEqual([]);
    expect(migratedMain).toBe(`import Interview from "./transcripts/interview.vmlt"
import OfficeCutaways from "./sequences/office-cutaways.vml"

<Asset id="phone-drawer" file="./media/drawer.mov" note="Close-up of a phone being placed into a drawer." />
<Asset id="calendar-build" file="./media/calendar.MP4" note="Screen capture style shot of a packed calendar." />
<Asset id="desk-reset" file="./media/desk.MP4" note="Hands clearing the desk and resetting the workspace." />

<Sequence id="main">
  <Storyline>
    <Transcript ref={Interview} />
    <Gap duration="1s" />
  </Storyline>

  <Clip ref="phone-drawer" range="6s..8s" on="osqyor" class="zoom-to-face" />
  <Clip ref="desk-reset" range="6s..8s" on="osqyor" />
  <Title on="fybixu">B-roll over the turn</Title>
  <OfficeCutaways on="itieos" offset="0.2s" />
</Sequence>
`);
    expect(migratedTranscript).toBe(await readFile(path.join(v1FixtureRoot, "transcripts", "interview.vmlt"), "utf8"));
  });

  test("migrates deleted transcript assemblies to the current flat fixture bytes", async () => {
    const root = "/project";
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "transcripts/interview.vmlt");
    const cutaways = projectFile(root, "sequences/office-cutaways.vml");
    const currentMain = await readFile(path.join(currentFixtureRoot, "main.vml"), "utf8");
    const currentTranscript = await readFile(path.join(currentFixtureRoot, "transcripts", "interview.vmlt"), "utf8");
    const cutawaysSource = await readFile(path.join(currentFixtureRoot, "sequences", "office-cutaways.vml"), "utf8");
    const currentFactsJson: unknown = JSON.parse(await readFile(path.join(currentFixtureRoot, "main.vml.json"), "utf8"));
    const facts = hostFactsSchema.parse(currentFactsJson);
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./transcripts/interview.vmlt"
import OfficeCutaways from "./sequences/office-cutaways.vml"

<Project id="treehouse-ladder" name="Treehouse Ladder" defaultOutput="vertical-1080p30" />
<Output profile="vertical-1080p30" background="#0a0d18" />

<Asset id="talking-head" file="./media/interview.mov" note="Primary A-roll interview take for the treehouse video." />
<Asset id="phone-drawer" file="./media/drawer.mov" note="Close-up of a phone being placed into a drawer." />
<Asset id="calendar-build" file="./media/calendar.MP4" note="Screen capture style shot of a packed calendar." />
<Asset id="desk-reset" file="./media/desk.MP4" note="Hands clearing the desk and resetting the workspace." />

<Sequence id="main" name="Main" output="vertical-1080p30">
  <Track id="storyline" role="storyline" name="A-roll" />
  <Track id="graphics" role="graphics" name="Graphics" />
  <Track id="captions" role="captions" name="Captions" />
  <Track id="music" role="audio" name="Music" />

  <Captions component="captions" />

  <Storyline>
    <Transcript ref={Interview} expose="all" source="talking-head">
      <SegmentGroup id="intro" uid="asm_intro">
        <Line ref="osqyor" uid="ln_osqyor" />
        <Pause duration="0.4s" />
      </SegmentGroup>
      <Clip uid="cut_calendar_build" ref="calendar-build" range="0s..2s" track="storyline" />
      <SegmentGroup id="intro-return">
        <Line ref="itieos" />
      </SegmentGroup>
      <Line ref="fybixu" />
      <Line ref="445bqr" />
    </Transcript>
    <Gap duration="1s" />
  </Storyline>

  <Clip ref="phone-drawer" range="6s..8s" on="osqyor" class="zoom-to-face" />
  <Clip ref="desk-reset" range="6s..8s" on="osqyor" />
  <Shape uid="shape_turn_card" kind="rectangle" on="osqyor" track="graphics" duration="1.2s">
    <Transform x={0.5} y={0.78} />
    <Style fill="#101827" borderRadius={18} opacity={0.82} />
  </Shape>
  <Text uid="ttl_three_days" on="itieos" duration="1.4s" track="graphics">
    Three days later
    <Transform x={0.5} y={0.8} rotation="0deg" />
    <Typography color="#ffffff" fontSize={64} fontWeight={700} textAlign="center" />
  </Text>
  <Title on="fybixu">B-roll over the turn</Title>
  <OfficeCutaways on="itieos" offset="0.2s" />
</Sequence>
`,
      [transcript]: currentTranscript,
      [cutaways]: cutawaysSource
    }, root));

    const source = graph.documents.get(entry);
    const transcriptElement = source?.kind === "source"
      ? source.nodes.flatMap((node) => node.kind === "element" ? node.children : []).flatMap((node) => node.kind === "element" ? node.children : []).find((node) => node.kind === "element" && node.name === "Transcript")
      : undefined;
    expect(transcriptElement?.kind).toBe("element");
    expect(transcriptElement?.kind === "element" ? transcriptElement.children.some((node) => node.kind === "element" && node.name === "Line") : false).toBe(true);

    const migration = migrateProjectToV2(graph, facts);

    expect(migration.diagnostics).toEqual([]);
    expect(migration.files[entry]).toBe(currentMain);
    expect(migration.files[transcript]).toBe(currentTranscript);
    expect(migration.files[cutaways]).toBe(cutawaysSource);
  });

  test("migrates loose transcript groups, childless sources, storyline pauses, and line classes", async () => {
    const root = "/legacy";
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "t.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import T from "./t.vmlt"

<Asset id="a" file="./a.mov" />

<Sequence id="childless">
  <Storyline>
    <Pause duration="0.25s" />
    <Transcript ref={T} expose="segments" source="a" />
  </Storyline>
</Sequence>

<Sequence id="assembly">
  <Storyline>
    <Transcript ref={T} source="a">
      <Line ref="x" class="accent" />
    </Transcript>
  </Storyline>
</Sequence>
`,
      [transcript]: `lead
<SegmentGroup id="g" uid="group_uid">
  <Segment id="x">
    words
  </Segment>
</SegmentGroup>
tail
`
    }, root));

    const migration = migrateProjectToV2(graph);

    expect(migration.diagnostics).toEqual([]);
    expect(migration.files[entry]).toBe(`import T from "./t.vmlt"

<Asset id="a" file="./a.mov" transcript="./t.vmlt" />

<Sequence id="childless">
  <Storyline>
    <Gap duration="0.25s" />
    <Transcript ref={T} />
  </Storyline>
</Sequence>

<Sequence id="assembly">
  <Storyline>
    <Clip ref="a" segment="x" uid="ln_x" class="accent" />
  </Storyline>
</Sequence>
`);
    expect(migration.files[transcript]).toBe(`lead
<Segment id="x">
  words
</Segment>
tail
`);
  });
});
