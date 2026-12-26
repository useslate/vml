import { describe, expect, test } from "vitest";
import { applySourcePatches, colorEffect, compile, format, loadProject, parseDocument, rational, type Correction, type GradeEffect, type SourcePatch } from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const entry = projectFile("/project", "main.vml");
const load = (text: string) => loadProject(entry, memoryHost({ [entry]: text }));
const facts = { assets: { a: { duration: "10s", hasVideo: true, hasAudio: true } } };

const source = (clip: string, asset = '<Asset id="a" file="a.mp4" />') => `${asset}
<Sequence id="main">
  <Storyline>
    ${clip}
  </Storyline>
</Sequence>
`;

async function patched(text: string, ...patches: SourcePatch[]): Promise<string> {
  const result = applySourcePatches(await load(text), patches);
  expect(result.diagnostics).toEqual([]);
  return result.files[entry] ?? text;
}

async function effectsIn(text: string): Promise<GradeEffect[]> {
  const plan = compile(await load(text), facts);
  return plan.sequences[0]?.operations[0]?.visualEffects ?? [];
}

const setEffects = (effects: GradeEffect[]): SourcePatch => ({ kind: "setEffects", target: { uid: "c" }, effects });

const skin: Correction = {
  kind: "correction", name: "Skin", enabled: false, amount: 0.8,
  key: { hue: [350, 20], brightness: [0.1, 0.9], softness: 0.05, invert: true },
  masks: [
    { shape: "ellipse", rect: { x: 10, y: 20, width: 300, height: 200 }, rotation: 15, feather: 12, invert: false,
      animations: [{ property: "x", domain: "local", keys: [{ at: rational(0), value: 10 }, { at: rational(1), value: 40, easing: "easeInOut" }] }] },
    { shape: "polygon", points: [[0, 0], [10, 0], [5, 9]], feather: 0, invert: true }
  ],
  effects: [colorEffect(), { kind: "wheels", shadows: [0, 0.1, -0.2], midtones: [0, 0, 0], highlights: [0, 0, 0], overall: [0.05, 0, 0], amount: 0.5 }],
  animations: [{ property: "amount", domain: "local", keys: [{ at: "start", value: 0 }, { at: "end", value: 1 }] }]
};
const everything: GradeEffect[] = [
  { ...colorEffect({ exposure: 0.5, pivot: 0.2 }), animations: [{ property: "exposure", domain: "source", interpolation: "hold", keys: [{ at: rational(1, 3), value: 0.2, easingRange: [0, 0.5] }] }] },
  { kind: "levels", channel: "red", blackPoint: 0.02, whitePoint: 1, gamma: 1.1, outputBlack: 0, outputWhite: 0.98 },
  { kind: "curves", channel: "rgb", points: [[0, 0], [0.5, 0.6], [1, 1]], interpolation: "linear", amount: 0.9 },
  { kind: "hueCurve", changes: "saturation", points: [[0, 0.4], [0.5, 0]], amount: 1 },
  { kind: "lut", file: "looks/film.cube", intensity: 0.6 },
  { kind: "blur", radius: 3 }, { kind: "sharpen", amount: 0.4 },
  skin
];

describe("setEffects", () => {
  test("writes every kind of effect so that it reads back the same, before and after formatting", async () => {
    const text = await patched(source('<Clip uid="c" ref="a" range="0s..2s" />'), setEffects(everything));
    expect(await effectsIn(text)).toEqual(everything);
    expect(await effectsIn(format(parseDocument(entry, text)))).toEqual(everything);
    expect(text).toContain(`<Clip uid="c" ref="a" range="0s..2s">
      <Effects>
        <Color exposure={0.5} pivot={0.2}>
          <Animate property="exposure" domain="source" interpolation="hold">`);
    // Writing what is there changes nothing.
    expect(await patched(text, setEffects(everything))).toBe(text);
  });

  const authored = source(`<Clip uid="c" ref="a" range="0s..2s">
      {/* the look */}
      <Effects>
        <Color   exposure={0.50} contrast={1.1}/>  {/* by eye */}
        <Lut file="film.cube"
             intensity={0.7} />
        <Correction name="Skin">
          {/* faces */}
          <Mask shape="ellipse" x={1} y={2} width={3} height={4}/>
          <Key hue={[350, 20]}   softness={0.1}/>
          <Color saturation={1.2}/>
        </Correction>
      </Effects>
      <Transform scale={1.2} />
    </Clip>`);

  test("changes one value and leaves every other character as it was", async () => {
    const effects = await effectsIn(authored);
    const next = effects.map((effect): GradeEffect => effect.kind === "color" ? { ...effect, contrast: 1.25 } : effect);
    expect(await patched(authored, setEffects(next))).toBe(authored.replace("contrast={1.1}", "contrast={1.25}"));
    const keyed = effects.map((effect): GradeEffect => effect.kind === "correction" && effect.key ? { ...effect, key: { ...effect.key, softness: 0.2 } } : effect);
    expect(await patched(authored, setEffects(keyed))).toBe(authored.replace("softness={0.1}", "softness={0.2}"));
  });

  test("adds, removes and reorders entries, keeping the text of the others", async () => {
    const [color, lut, correction] = await effectsIn(authored);
    if (!color || !lut || correction?.kind !== "correction") throw new Error("fixture");
    const wheels: GradeEffect = { kind: "wheels", shadows: [0, 0, 0.1], midtones: [0, 0, 0], highlights: [0, 0, 0], overall: [0, 0, 0], amount: 1 };
    const added = await patched(authored, setEffects([color, wheels, lut, correction]));
    expect(added).toContain('<Color   exposure={0.50} contrast={1.1}/>\n        <Wheels shadows={[0,0,0.1]} />  {/* by eye */}\n        <Lut file="film.cube"\n             intensity={0.7} />');
    expect(await effectsIn(added)).toEqual([color, wheels, lut, correction]);
    const removed = await patched(authored, setEffects([color, correction]));
    expect(removed).toBe(authored.replace(/ {8}<Lut[^>]*>\n/, ""));
    const moved = await patched(authored, setEffects([correction, color, lut]));
    expect(await effectsIn(moved)).toEqual([correction, color, lut]);
    expect(moved).toContain("{/* faces */}");
    expect(moved).toContain('<Lut file="film.cube"\n             intensity={0.7} />');
    const deeper = await patched(authored, setEffects([color, lut, { ...correction, enabled: false, effects: [...correction.effects, { kind: "sharpen", amount: 0.2 }] }]));
    expect(deeper).toContain('<Correction name="Skin" enabled={false}>\n          {/* faces */}');
    expect(deeper).toContain("<Color saturation={1.2}/>\n          <Sharpen amount={0.2} />\n        </Correction>");
  });

  test("an empty chain takes <Effects> away and keeps the rest of the clip", async () => {
    const text = await patched(authored.replace("  {/* by eye */}", ""), setEffects([]));
    expect(text).not.toContain("<Effects>");
    expect(text).toContain("{/* the look */}\n      <Transform scale={1.2} />");
  });

  test("takes keyframes away with their last key", async () => {
    const keyed = source('<Clip uid="c" ref="a" range="0s..2s"><Effects><Color exposure={1}><Animate property="exposure"><Keyframe at="0s" value={1}/></Animate></Color></Effects></Clip>');
    expect(await patched(keyed, setEffects([colorEffect({ exposure: 1 })]))).toContain("<Effects><Color exposure={1} /></Effects>");
  });

  test("changes a one-line key where it is written, with its id and what is said beside it", async () => {
    const line = (track: string) => source(`<Clip uid="c" ref="a" range="0s..5s"><Effects><Color exposure={0.1}>${track}</Color></Effects></Clip>`);
    const keyed = async (text: string, keys: { at: string; value: number; easing?: string }[]) => {
      const [effect] = await effectsIn(text), [track] = effect?.animations ?? [];
      if (!effect || !track) throw new Error("No track");
      return patched(text, setEffects([{ ...effect, animations: [{ ...track, keys }] }]));
    };
    const noted = line('<Animate uid="track" property="exposure"  at="1s" value={0.2}>{/* up with the music */}</Animate>');
    expect(await keyed(noted, [{ at: "1s", value: 0.5 }])).toBe(noted.replace("{0.2}", "{0.5}"));
    expect(await keyed(noted, [{ at: "2s", value: 0.2, easing: "linear" }])).toBe(noted.replace('"1s" value={0.2}', '"2s" value={0.2} easing="linear"'));
    const bare = line('<Animate uid="track" property="exposure" at="1s" value={0.2} />');
    expect(await keyed(bare, [{ at: "1s", value: 0.5 }])).toBe(bare.replace("{0.2}", "{0.5}"));
    for (const text of [noted, bare]) {
      const two = await keyed(text, [{ at: "1s", value: 0.2 }, { at: "2s", value: 0.6 }]);
      expect(two).toMatch(/<Animate uid="track" property="exposure">/);
      expect(two).not.toMatch(/<Animate[^>]* at=/);
      expect(two.includes("{/* up with the music */}")).toBe(text === noted);
      expect((await effectsIn(two))[0]?.animations?.[0]?.keys).toMatchObject([{ value: 0.2 }, { value: 0.6 }]);
    }
  });

  test("a track of the clip itself keeps its id and notes too", async () => {
    const text = source('<Clip uid="c" ref="a" range="0s..5s"><Animate uid="rise"  property="opacity" at="1s" value={0.2}>{/* slowly */}</Animate></Clip>');
    const keys = (...values: number[]): SourcePatch => ({ kind: "setKeyframes", target: { uid: "c" }, property: "opacity", keys: values.map((value, index) => ({ at: `${index + 1}s`, value })) });
    expect(await patched(text, keys(0.7))).toBe(text.replace("{0.2}", "{0.7}"));
    expect(await patched(text, keys(0.2, 1))).toMatch(/<Animate uid="rise"  property="opacity">\{\/\* slowly \*\/\}\s*<Keyframe at="1s" value=\{0.2\} \/>\s*<Keyframe at="2s" value=\{1\} \/>\s*<\/Animate>/);
  });

  test("puts keys in the clip's track that has none yet, not in a second one", async () => {
    const keys: SourcePatch = { kind: "setKeyframes", target: { uid: "c" }, property: "opacity", keys: [{ at: "1s", value: 0.5 }] };
    for (const track of ['<Animate uid="rise" property="opacity" />', '<Animate uid="rise" property="opacity">{/* to come */}</Animate>']) {
      const text = await patched(source(`<Clip uid="c" ref="a" range="0s..5s">${track}</Clip>`), keys);
      expect(text.match(/<Animate uid="rise" property="opacity"/g)).toHaveLength(1);
      expect(text.match(/<Animate/g)).toHaveLength(1);
      expect(text).toContain('<Keyframe at="1s" value={0.5} />');
      expect(text.includes("to come")).toBe(track.includes("to come"));
    }
  });

  test("leaves the notes in <Effects> when its last effect goes", async () => {
    const text = source('<Clip uid="c" ref="a" range="0s..5s">\n      <Effects>\n        {/* warm, as in the first cut */}\n        <Color exposure={0.1} />\n        <Blur radius={2} />\n      </Effects>\n    </Clip>');
    const emptied = text.replace(/ *<(Color|Blur)[^\n]*\n/g, "");
    expect(await patched(text, setEffects([]))).toBe(emptied);
    expect(await effectsIn(emptied)).toEqual([]);
    expect(await patched(emptied, setEffects([]))).toBe(emptied);
    expect(await patched(emptied, setEffects([colorEffect({ exposure: 0.1 }), { kind: "blur", radius: 2 }]))).toBe(text);
    const alone = text.replace(/ *<Blur[^\n]*\n/, "");
    expect(await patched(alone, { kind: "setColor", target: { uid: "c" }, color: null })).toBe(emptied);
  });

  test("goes in one edit with an attribute of the same clip", async () => {
    const text = await patched(source('<Clip uid="c" ref="a" range="0s..2s" />'), setEffects([colorEffect({ exposure: 1 })]), { kind: "setAttribute", target: { uid: "c" }, name: "lut", value: "film.cube" });
    expect(await effectsIn(text)).toEqual([{ kind: "lut", file: "film.cube", intensity: 1 }, colorEffect({ exposure: 1 })]);
  });

  test("refuses what no tag can say", async () => {
    const graph = await load(source('<Clip uid="c" ref="a" range="0s..2s" />'));
    const refuse = (effect: object, message: RegExp) => expect(() => applySourcePatches(graph, [setEffects([effect as GradeEffect])])).toThrow(message);
    refuse({ kind: "glow", amount: 1 }, /Effects holds no "glow"/);
    refuse({ ...colorEffect(), dehaze: 1 }, /Color has no dehaze/);
    refuse({ ...skin, blend: "screen" }, /A Correction has no blend/);
    refuse({ kind: "sharpen", amount: -1 }, /must not be negative/);
    refuse({ ...colorEffect(), workingSpace: "display" }, /written as a style/);
  });
});

describe("setVoice", () => {
  const target = async (text: string): Promise<{ sourceRange: NonNullable<ReturnType<typeof compile>["sequences"][0]>["operations"][0]["sourceMap"] }> => {
    const asset = (await load(text)).documents.get(entry)?.nodes.find((node) => node.kind === "element" && node.name === "Asset");
    if (!asset) throw new Error("No asset");
    return { sourceRange: asset.range };
  };
  const voice = async (text: string) => compile(await load(text), facts).sequences[0]?.operations.find((operation) => operation.mix?.processors)?.mix?.processors;
  const clip = '<Clip uid="c" ref="a" range="0s..2s" />';

  test("adds, changes and removes one processor, leaving the others", async () => {
    let text = source(clip);
    const eq = { lowCut: 85, bands: [{ kind: "lowShelf" as const, frequency: 190, gain: -2.5, q: Math.SQRT1_2 }, { kind: "bell" as const, frequency: 420, gain: -3, q: 1.4 }] };
    const compressor = { threshold: -19, ratio: 3.2, attack: 0.012, release: 0.14, makeup: 4 };
    text = await patched(text, { kind: "setVoice", target: await target(text), voice: { eq, compressor } });
    expect(text).toContain('<Asset id="a" file="a.mp4">\n  <EQ lowCut={85} bands={[["lowShelf",190,-2.5],["bell",420,-3,1.4]]} />\n  <Compressor threshold={-19} ratio={3.2} attack="12ms" release="140ms" makeup={4} />\n</Asset>');
    expect(await voice(text)).toEqual({ eq, compressor });
    text = await patched(text, { kind: "setVoice", target: await target(text), voice: { deEsser: { frequency: 6800, max: 6 }, compressor: { ...compressor, ratio: 2 } } });
    expect(text).toContain('/>\n  <DeEsser frequency={6800} max={6} />\n  <Compressor threshold={-19} ratio={2} attack="12ms"');
    text = await patched(text, { kind: "setVoice", target: await target(text), voice: { eq: null } });
    expect(await voice(text)).toEqual({ deEsser: { frequency: 6800, max: 6 }, compressor: { ...compressor, ratio: 2 } });
    await expect(async () => patched(text, { kind: "setVoice", target: await target(text), voice: { deEsser: { frequency: 10, max: 6 } } })).rejects.toThrow(/DeEsser frequency/);
  });

  // Every processor an asset can have, laid out as people and formatters write them.
  const eq = { lowCut: 85, bands: [] }, deEsser = { frequency: 6800, max: 6 }, compressor = { threshold: -19, ratio: 3, attack: 0.012, release: 0.14, makeup: 0 };
  const tags = { eq: "<EQ lowCut={85} />", deEsser: "<DeEsser frequency={6800} max={6} />", compressor: '<Compressor threshold={-19} ratio={3} attack="12ms" release="140ms" />' };
  const layouts: Record<string, (children: string[]) => string> = {
    "on lines of their own": (children) => `<Asset id="a" file="a.mp4">\n${children.map((child) => `  ${child}\n`).join("")}</Asset>`,
    "on one line": (children) => `<Asset id="a" file="a.mp4">${children.join("")}</Asset>`,
    "beside a note and a moment": (children) => `<Asset id="a" file="a.mp4">\n  {/* the wide */}\n${children.map((child) => `  ${child}\n`).join("")}  <Moment id="m" at="1s" />\n</Asset>`,
  };
  const sets = [[], ["eq"], ["deEsser"], ["compressor"], ["eq", "deEsser"], ["eq", "compressor"], ["deEsser", "compressor"], ["eq", "deEsser", "compressor"]] as ("eq" | "deEsser" | "compressor")[][];
  test.each(Object.entries(layouts))("comes from any processors to any others, written %s", async (_name, layout) => {
    const pick = (names: string[]) => ({ eq: names.includes("eq") ? eq : null, deEsser: names.includes("deEsser") ? deEsser : null, compressor: names.includes("compressor") ? compressor : null });
    for (const from of sets) for (const to of sets) {
      const text = source(clip, layout(from.map((name) => tags[name]))), next = pick(to);
      const result = await patched(text, { kind: "setVoice", target: await target(text), voice: next });
      const heard = await voice(result) ?? {};
      expect(heard, `${from} to ${to}:\n${result}`).toEqual(Object.fromEntries(Object.entries(next).filter(([, value]) => value)));
      // Nothing else of the edit is touched: only the processors' own tags differ.
      const rest = (written: string) => Object.values(tags).reduce((left, tag) => left.replace(tag, ""), written).replace(/\s+/g, "");
      expect(rest(result).replace("></Asset>", "/>"), `${from} to ${to}`).toBe(rest(text).replace("></Asset>", "/>"));
    }
  });
});
