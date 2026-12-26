import { describe, expect, test } from "vitest";
import { compile, editorialDiagnostics, hostFactsSchema, loadProject, type HostFacts } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const entry = projectFile(root, "main.vml");
// A 120 BPM track measured from 0.44s: a beat every half second.
const beats = Array.from({ length: 120 }, (_, n) => 0.44 + n * 0.5);
const footage = { duration: "60s", hasVideo: true, hasAudio: true, width: 1080, height: 1920 };
const facts: HostFacts = hostFactsSchema.parse({
  assets: { desk: footage, pour: footage, take: footage, track: { duration: "60s", hasVideo: false, hasAudio: true, musicBeats: beats } }
});

function project(body: string[], moments: string[] = []): string {
  return [
    `<Asset id="desk" file="./desk.mp4" />`,
    `<Asset id="pour" file="./pour.mp4" />`,
    `<Asset id="take" file="./take.mp4" />`,
    `<Asset id="track" file="./track.mp4">`,
    ...moments.map((moment) => `  ${moment}`),
    `</Asset>`,
    `<Sequence id="main">`,
    ...body.map((line) => `  ${line}`),
    `</Sequence>`
  ].join("\n");
}

async function cuts(text: string, withFacts = facts, short = false) {
  const graph = await loadProject(entry, memoryHost({ [entry]: text }, root));
  return editorialDiagnostics(compile(graph, withFacts), withFacts, undefined, { short }).filter((diagnostic) => diagnostic.code === "VML_CUT_OFF_BEAT");
}

describe("cuts to measured music", () => {
  test("a montage laid on the storyline lands on the beats only by arithmetic, and is told to hang on them", async () => {
    const found = await cuts(
      project([
        `<Storyline>`,
        `  <Clip ref="desk" range="1s..2s" audio="off" />`,
        `  <Clip ref="pour" range="1s..2s" audio="off" />`,
        `</Storyline>`,
        `<Audio id="bed" ref="track" role="bed" range="10.44s..12.44s" />`
      ])
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toMatch(/^2 shots under "track"/);
    expect(found[0]!.message).toContain('on="bed.<moment>"');
    expect(found[0]!.message).toContain("<Gap>");
  });

  test("a short is not held to its song's beats", async () => {
    const montage = project([`<Storyline>`, `  <Clip ref="desk" range="1s..2s" audio="off" />`, `  <Clip ref="pour" range="1s..2s" audio="off" />`, `</Storyline>`, `<Audio id="bed" ref="track" role="bed" range="10.44s..12.44s" />`]);
    expect(await cuts(montage)).toHaveLength(1);
    expect(await cuts(montage, facts, true)).toEqual([]);
  });

  test("a bed with no id is told to take one", async () => {
    const found = await cuts(
      project([`<Storyline>`, `  <Clip ref="desk" range="1s..2s" audio="off" />`, `</Storyline>`, `<Audio ref="track" role="bed" />`])
    );
    expect(found[0]!.message).toContain("Give the <Audio> an id.");
  });

  test("shots hung on the bed's beats over a gap stand, and move with the music", async () => {
    const montage = (range: string) =>
      project(
        [
          `<Storyline>`,
          `  <Gap duration="2s" />`,
          `</Storyline>`,
          `<Audio id="bed" ref="track" role="bed" range="${range}" />`,
          `<Clip ref="desk" on="bed.b1" range="1s..2s" />`,
          `<Clip ref="pour" on="bed.b3" range="1s..2s" />`
        ],
        [`<Moment id="b1" at="10.44s" />`, `<Moment id="b3" at="11.44s" />`]
      );
    expect(await cuts(montage("10.44s..12.44s"))).toEqual([]);
    expect(await cuts(montage("10.2s..12.2s"))).toEqual([]);
  });

  test("a shot hung on a moment that misses the beat is told where the beat is", async () => {
    const found = await cuts(
      project(
        [
          `<Storyline>`,
          `  <Gap duration="2s" />`,
          `</Storyline>`,
          `<Audio id="bed" ref="track" role="bed" range="10s..12s" />`,
          `<Clip ref="desk" on="bed.drop" range="1s..2s" />`
        ],
        [`<Moment id="drop" at="10.7s" />`]
      )
    );
    expect(found.map((diagnostic) => diagnostic.message)).toEqual([
      '"desk" hangs on bed.drop, which plays 10.70s into "track", 0.24s off its nearest beat at 10.94s. Put the moment on the beat.'
    ]);
  });

  test("footage over speech is cut to the words, and a track without measured beats asks nothing", async () => {
    const overSpeech = project([
      `<Storyline>`,
      `  <Draft block="p1" text={"I stopped opening email before ten."} />`,
      `</Storyline>`,
      `<Audio id="bed" ref="track" role="bed" />`,
      `<Clip ref="desk" on="p1" range="1s..2s" />`
    ]);
    expect(await cuts(overSpeech)).toEqual([]);

    const unmeasured: HostFacts = { assets: { ...facts.assets, track: { duration: "60s", hasVideo: false, hasAudio: true } } };
    expect(await cuts(project([`<Storyline>`, `  <Clip ref="desk" range="1s..2s" audio="off" />`, `</Storyline>`, `<Audio id="bed" ref="track" role="bed" />`]), unmeasured)).toEqual([]);
  });
});
