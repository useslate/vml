import { describe, expect, test } from "vitest";
import {
  cleanedAssets, compile, exportFcpXml, loadProject, materializationLookupKey, toRenderGraph, usedSourceRangeMs,
  type HostFacts, type MaterializationState, type VoiceCleanupKind,
} from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const facts: HostFacts = { assets: {
  talking: { duration: "60s", hasVideo: true, hasAudio: true }, mic: { duration: "60s", hasAudio: true }, song: { duration: "60s", hasAudio: true },
} };

async function plan(assets: string, items: string, connected = "", inside = "") {
  const source = `${assets}\n<Sequence id="main">\n<Storyline>${items}</Storyline>${connected}\n</Sequence>`;
  return compile(await loadProject(projectFile(root, "main.vml"), memoryHost({
    [projectFile(root, "main.vml")]: source, [projectFile(root, "inside.vml")]: inside,
  }, root)), facts);
}
const operations = (compiled: Awaited<ReturnType<typeof plan>>) => compiled.sequences.find(({ id }) => id === "main")!.operations;
const cleans = (operation: { effects: { kind: string }[] }) => operation.effects.some(({ kind }) => kind === "voice-cleanup");

const talking = `<Asset id="talking" file="./talking.mp4" slate="clip-1" cleanup={0.7} />`;

describe("a recording's voice cleanup", () => {
  test("is on every clip that plays the recording, and on nothing else", async () => {
    const compiled = await plan(`${talking}<Asset id="song" file="./song.m4a" />`,
      `<Clip id="one" ref="talking" range="0s..2s" /><Clip ref="talking" range="30s..34s" />`,
      `<Audio ref="song" on="one" role="music" duration="2s" />`);
    const [one, two, song] = operations(compiled);
    expect([one?.mix?.cleanup, two?.mix?.cleanup, song?.mix?.cleanup]).toEqual([0.7, 0.7, undefined]);
    expect([one, two, song].map((operation) => cleans(operation!))).toEqual([true, true, false]);
    // They share one cleaned recording, whichever stretch each plays.
    expect(usedSourceRangeMs(one!, "voice-cleanup")).toEqual(usedSourceRangeMs(two!, "voice-cleanup"));
  });

  test("takes the echo too when asked, from a cleaned recording of its own", async () => {
    const compiled = await plan(talking.replace("cleanup={0.7}", "cleanup={0.7} cleanupEcho={true}"), `<Clip ref="talking" range="0s..2s" />`);
    const [clip] = operations(compiled);
    expect([clip?.mix?.cleanup, clip?.effects.map(({ kind }) => kind)]).toEqual([0.7, ["voice-cleanup-echo"]]);
    const cleaned = (kind: VoiceCleanupKind) => toRenderGraph(compiled, { materializations: {
      [materializationLookupKey("talking", kind, usedSourceRangeMs(clip!, kind))]: { status: "ready", assetId: "talking#clean", file: "clean.mp4", tier: "final" },
    } }).layers.find((layer) => layer.media?.stream === "audio")?.media?.assetId;
    // One with the echo left in does not stand in for it.
    expect([cleaned("voice-cleanup-echo"), cleaned("voice-cleanup")]).toEqual(["talking#clean", "talking"]);
    // With the amount at nothing there is nothing to make, whatever is said of the echo.
    const [off] = operations(await plan(talking.replace("cleanup={0.7}", "cleanupEcho={true}"), `<Clip ref="talking" range="0s..2s" />`));
    expect([off?.mix?.cleanup, off?.effects]).toEqual([undefined, []]);
  });

  test("is that of the sound a clip is heard by: a separate recording's, not the camera's", async () => {
    const compiled = await plan(
      `<Asset id="talking" file="./talking.mp4"><Sound ref="mic" offset="0s" /></Asset><Asset id="mic" file="./mic.wav" cleanup={0.4} />`,
      `<Clip ref="talking" range="0s..2s" />`);
    const heard = operations(compiled).filter((operation) => operation.mix?.cleanup !== undefined);
    expect(heard.map((operation) => [operation.source?.assetId, operation.mix?.cleanup])).toEqual([["mic", 0.4]]);
  });

  test("leaves a muted clip and a reversed one alone", async () => {
    const compiled = await plan(talking, `<Clip ref="talking" range="0s..2s" mute={true} /><Clip ref="talking" range="4s..6s" playback="reverse" />`);
    expect(operations(compiled).map((operation) => [operation.mix?.cleanup, cleans(operation)])).toEqual([[undefined, false], [undefined, false]]);
  });

  test("leaves a clip switched off and one that picks its channels alone", async () => {
    const compiled = await plan(talking, `<Clip ref="talking" range="0s..2s" channels="1" /><Clip ref="talking" range="4s..6s" enabled={false} />`);
    expect(operations(compiled).map((operation) => [operation.mix?.cleanup, cleans(operation)])).toEqual([[undefined, false], [undefined, false]]);
  });

  test("off, or left out, changes nothing about the clip", async () => {
    const [off] = operations(await plan(talking.replace("0.7", "0"), `<Clip ref="talking" range="0s..2s" />`));
    expect([off?.mix?.cleanup, cleans(off!)]).toEqual([undefined, false]);
  });

  test("runs from 0 to 1", async () => {
    await expect(plan(talking.replace("0.7", "1.5"), `<Clip ref="talking" range="0s..2s" />`)).rejects.toThrow("cleanup must be a number from 0 to 1.");
  });

  test("plays the recording until its cleaned sound is here, then that, on the same clock, with the picture as it was", async () => {
    const compiled = await plan(talking, `<Clip ref="talking" range="30s..34s" speed={1.5} />`);
    const [clip] = operations(compiled);
    const key = materializationLookupKey("talking", "voice-cleanup", usedSourceRangeMs(clip!, "voice-cleanup"));
    const played = (states: Record<string, MaterializationState>) => {
      const graph = toRenderGraph(compiled, { materializations: states });
      const by = (stream: string) => graph.layers.find((layer) => layer.media?.stream === stream)?.media;
      return { graph, sound: by("audio"), picture: by("visual") };
    };
    const waiting = played({});
    expect(waiting.graph.materializations).toEqual([expect.objectContaining({ kind: "voice-cleanup", status: "missing" })]);
    expect([waiting.sound?.assetId, waiting.sound?.cleanup]).toEqual(["talking", undefined]);

    const here = played({ [key]: { status: "ready", assetId: "talking#clean", file: "media/generated/clean.mp4", tier: "final" } });
    expect(here.sound).toMatchObject({ assetId: "talking#clean", file: "media/generated/clean.mp4", cleanup: 0.7 });
    expect(here.sound?.timeMap).toEqual(waiting.sound?.timeMap);
    expect(here.picture).toEqual(waiting.picture);

    // One Slate couldn't make is heard as recorded.
    expect(played({ [key]: { status: "failed" } }).sound).toEqual(waiting.sound);
  });

  test("is needed by a render only of what it plays: not in a compound clip that is switched off", async () => {
    const inside = `<Asset id="mic" file="./mic.wav" cleanup={0.4} />\n<Sequence id="inside"><Storyline><Clip ref="mic" range="0s..2s" /></Storyline></Sequence>`;
    const heard = async (placement: string) => [...cleanedAssets(toRenderGraph(
      await plan(`import Inside from "./inside.vml"\n${talking}`, `<Clip ref="talking" range="0s..2s" />${placement}`, "", inside), { sequenceId: "main" }))];
    expect(await heard(`<Inside />`)).toEqual(["talking", "mic"]);
    expect(await heard(`<Inside enabled={false} />`)).toEqual(["talking"]);
  });

  test("is reported as left out of an export another editor opens", async () => {
    const compiled = await plan(talking, `<Clip ref="talking" range="0s..2s" />`);
    expect(JSON.stringify(exportFcpXml(compiled).unsupported)).toContain("voice cleanup");
  });
});
