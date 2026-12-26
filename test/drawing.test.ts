import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { drawingBounds, drawingFile, drawingFit, drawingFrameAt, drawnGroups, drawnShares, writeDrawing, type DrawingStroke } from "../src/index.js";
import { parseDrawing } from "../src/parser.js";

const stroke = (points: string, more: Partial<DrawingStroke> = {}): DrawingStroke => ({ color: "#ff3b30", width: 10, points, ...more });
const read = (text: string) => parseDrawing("/project/drawings/a.vml", text);
const file = (strokes: string, frame = "<Frame>") => `<Drawing size="1080x1920">${frame}${strokes}</Frame></Drawing>`;
/** A line of `count` curves that goes back and forth across the drawing. */
const scribble = (count: number, more: Partial<DrawingStroke> = {}) =>
  stroke(Array.from({ length: count + 1 }, (_, index) => `${index % 2 ? 900 : 100},${100 + index}`).join(" "), more);

describe("a drawing's file", () => {
  it("comes back as it was written, on one line", () => {
    const text = writeDrawing({ width: 1080, height: 1920, frames: [{ strokes: [
      { color: "#ff3b30", width: 18, points: [540, 466.21, 551.84, 467, 551.84, 467.04, -12.5, 0] },
      { color: "#ffd60a", opacity: 0.4, width: 46, points: [1, 2] }
    ] }] });
    expect(text).toBe('<Drawing size="1080x1920"><Frame><Stroke color="#ff3b30" width={18} points="540,466.2 551.8,467 -12.5,0"/><Stroke color="#ffd60a" opacity={0.4} width={46} points="1,2"/></Frame></Drawing>\n');
    const { ink, diagnostics } = read(text);
    expect(diagnostics).toEqual([]);
    expect(ink).toEqual({ width: 1080, height: 1920, frames: [{ strokes: [
      { color: "#ff3b30", width: 18, points: "540,466.2 551.8,467 -12.5,0" },
      { color: "#ffd60a", opacity: 0.4, width: 46, points: "1,2" }
    ] }] });
    expect(writeDrawing(ink!)).toBe(text);
  });

  it("keeps how a pencil was pressed at each point, and drops a repeated point with its press", () => {
    const text = writeDrawing({ width: 1080, height: 1920, frames: [{ strokes: [
      { color: "#ffffff", width: 10, pencil: 0.4, points: [1, 2, 3, 4] },
      { color: "#ffffff", opacity: 0.5, width: 10, pencil: 0.41, points: [1, 2, 3, 4, 3, 4.01, 5, 6], press: [100, 40, 96, 35, 90, 30, 50, 100] }
    ] }] });
    expect(text).toContain('<Stroke color="#ffffff" width={10} pencil={0.4} points="1,2 3,4"/>');
    expect(text).toContain('<Stroke color="#ffffff" opacity={0.5} width={10} pencil={0.41} press="100,40 96,35 50,100" points="1,2 3,4 5,6"/>');
    const { ink, diagnostics } = read(text);
    expect(diagnostics).toEqual([]);
    expect(ink!.frames[0]!.strokes[1]).toEqual({ color: "#ffffff", opacity: 0.5, width: 10, pencil: 0.41, press: "100,40 96,35 50,100", points: "1,2 3,4 5,6" });
    expect(writeDrawing(ink!)).toBe(text);
  });

  it("holds several frames, each with its own hold", () => {
    const { ink } = read('<Drawing size="100x100"><Frame hold={0.2}></Frame><Frame hold={0.5}><Stroke color="#000000" width={1} points="1,1"/></Frame></Drawing>');
    expect(ink?.frames.map(({ hold, strokes }) => [hold, strokes.length])).toEqual([[0.2, 0], [0.5, 1]]);
  });

  it.each([
    ["nothing", ""],
    ["cut off", file('<Stroke color="#ff3b30" width={18} points="1,2 3').slice(0, -20)],
    ["a timeline", "<Sequence id=\"main\"><Storyline></Storyline></Sequence>"],
    ["two drawings", `${file("")}${file("")}`],
    ["no size", '<Drawing><Frame></Frame></Drawing>'],
    ["no area", '<Drawing size="0x100"><Frame></Frame></Drawing>'],
    ["a huge size", '<Drawing size="99999x100"><Frame></Frame></Drawing>'],
    ["no frame", '<Drawing size="100x100"></Drawing>'],
    ["frames without holds", '<Drawing size="100x100"><Frame></Frame><Frame></Frame></Drawing>'],
    ["a hold of nothing", '<Drawing size="100x100"><Frame hold={0}></Frame></Drawing>'],
    ["a point that is no number", file('<Stroke color="#ff3b30" width={18} points="1,2 3,NaN"/>')],
    ["an endless point", file('<Stroke color="#ff3b30" width={18} points="1,2 3,1e999"/>')],
    ["half a point", file('<Stroke color="#ff3b30" width={18} points="1,2 3"/>')],
    ["a far-off point", file('<Stroke color="#ff3b30" width={18} points="1,2 3,100001"/>')],
    ["no points", file('<Stroke color="#ff3b30" width={18} points=""/>')],
    ["a color by name", file('<Stroke color="red" width={18} points="1,2"/>')],
    ["no width", file('<Stroke color="#ff3b30" points="1,2"/>')],
    ["a negative width", file('<Stroke color="#ff3b30" width={-1} points="1,2"/>')],
    ["an opacity past one", file('<Stroke color="#ff3b30" opacity={2} width={1} points="1,2"/>')],
    ["something newer", file('<Stroke color="#ff3b30" width={1} texture="chalk" points="1,2"/>')],
    ["a pencil pressed past the darkest", file('<Stroke color="#ff3b30" width={1} pencil={1.2} points="1,2"/>')],
    ["a pencil that leaves nothing", file('<Stroke color="#ff3b30" width={1} pencil={0} points="1,2"/>')],
    ["press without a pencil", file('<Stroke color="#ff3b30" width={1} press="100,100" points="1,2"/>')],
    ["press at too few points", file('<Stroke color="#ff3b30" width={1} pencil={0.4} press="100,100" points="1,2 3,4"/>')],
    ["press past the most", file('<Stroke color="#ff3b30" width={1} pencil={0.4} press="100,101" points="1,2"/>')],
    ["stray text", file("hello")],
    ["another tag", file('<Title>Hi</Title>')],
    ["more text than is read", file(`<Stroke color="#ff3b30" width={1} points="${"1,2 ".repeat(270_000)}1,2"/>`)]
  ])("with %s is a warning and no ink", (_, text) => {
    const { ink, diagnostics } = read(text);
    expect(ink).toBeUndefined();
    expect(diagnostics).toMatchObject([{ code: "VML_DRAWING_INK", severity: "warning" }]);
  });

  it("is only ever read from drawings/", () => {
    expect(drawingFile("drawings/drw_8f.vml")).toBe("drawings/drw_8f.vml");
    for (const src of ["drawings/../main.vml", "../drawings/a.vml", "/drawings/a.vml", "drawings/a/b.vml", "drawings/a.vmlt", "main.vml", "drawings/.vml", 3, undefined]) expect(drawingFile(src)).toBeUndefined();
  });
});

describe("a drawing's lines", () => {
  const frame = (...strokes: DrawingStroke[]) => ({ strokes });
  const paths = (strokes: DrawingStroke[], progress = 1) => drawnGroups(frame(...strokes), progress).flatMap(({ lines }) => lines.map(({ d }) => d));

  it("follow PencilKit's curve", () => {
    // PKStrokePath.interpolatedLocation gives (0, 0), (83.33, 16.67), (83.33, 83.33), (25, 91.67) and (50, 50) at these points.
    const [d] = paths([stroke("0,0 100,0 100,100 0,100 50,50")]);
    expect([...d!.matchAll(/([-\d.]+) ([-\d.]+)(?=C|$)/g)].map(([, x, y]) => [Number(x), Number(y)])).toEqual([[0, 0], [83.33, 16.67], [83.33, 83.33], [25, 91.67], [50, 50]]);
  });

  it("draw a dot", () => {
    expect(paths([stroke("40,60")])).toEqual(["M40 60l0.01 0"]);
    expect(paths([stroke("40,60 40,60")])).toEqual(["M40 60l0.01 0"]);
    expect(drawingBounds([stroke("40,60")])).toEqual({ x: 35, y: 55, width: 10, height: 10 });
  });

  it("appear in the order they were drawn, by length and width", () => {
    // 90 long and 10 wide, a dot 10 wide, 290 long and 10 wide: 100, 10 and 300 of 410.
    const strokes = [stroke("0,0 90,0"), stroke("500,500"), stroke("0,100 290,100")];
    expect(drawnShares(strokes, 0)).toEqual([0, 0, 0]);
    expect(drawnShares(strokes, 0.25).map((share) => Number(share.toFixed(3)))).toEqual([1, 0.25, 0]);
    expect(drawnShares(strokes, 0.5).map((share) => Number(share.toFixed(3)))).toEqual([1, 1, 0.317]);
    expect(drawnShares(strokes, 1)).toEqual([1, 1, 1]);
    expect(paths(strokes, 0)).toEqual([]);
    expect(paths(strokes, 0.25)).toEqual(["M0 0C30 0 60 0 90 0", "M500 500l0.01 0"]);
    // 95 of the last line's 300 is 0.317 of its 290: 91.83.
    expect(paths(strokes, 0.5).at(-1)).toMatch(/^M0 100C.* 91\.83 100$/);
    expect(paths(strokes, 1).at(-1)).toBe("M0 100C96.67 100 193.33 100 290 100");
  });

  it("are drawn in pieces when they are long and solid, and whole when they are see-through", () => {
    const [pen, highlighter] = [paths([scribble(250)]), paths([scribble(250, { opacity: 0.4 })])];
    expect(pen).toHaveLength(3);
    expect(highlighter).toHaveLength(1);
    // Every piece starts where the one before it ended, so the line has no gap.
    const start = (d: string) => /^M([-\d.]+ [-\d.]+)/.exec(d)![1];
    const end = (d: string) => /([-\d.]+ [-\d.]+)$/.exec(d)![1];
    expect(pen.slice(1).map(start)).toEqual(pen.slice(0, -1).map(end));
    // Half drawn, only the pieces the pen has reached are there.
    expect(paths([scribble(250)], 0.5)).toHaveLength(2);
  });

  it("never make one path longer than the native renderer takes", () => {
    const points = Array.from({ length: 9_000 }, (_, index) => `${(500 + 400 * Math.sin(index)).toFixed(1)},${(900 + 800 * Math.cos(index * 0.7)).toFixed(1)}`).join(" ");
    const lines = drawnGroups({ strokes: [{ color: "#ffd60a", opacity: 0.4, width: 40, points }] }, 1).flatMap((group) => group.lines);
    expect(lines).toHaveLength(3);
    expect(Math.max(...lines.map((line) => line.d.length))).toBeLessThan(262_144);
  });

  it("are kept in few pictures once done, and drawn again a few at a time", () => {
    const strokes = Array.from({ length: 550 }, (_, index) => stroke(`${100 + index},100 ${100 + index},180 ${120 + index},240`));
    const drawing = frame(...strokes);
    expect(drawnGroups(drawing, 1).map(({ lines }) => lines.length)).toEqual([125, 125, 125, 125, 50]);
    const [before, after] = [drawnGroups(drawing, 0.51), drawnGroups(drawing, 0.511)];
    expect(before.map(({ lines }) => lines.length)).toEqual([125, 125, 25, 6]);
    expect(after.slice(0, -1).every((group, index) => group === before[index])).toBe(true);
    expect(after.at(-1)).not.toBe(before.at(-1));
    // Every line of every group, in the order they were drawn.
    expect(drawnGroups(drawing, 0.77).flatMap(({ lines }) => lines.map(({ d }) => d)).slice(0, 400)).toEqual(paths(strokes).slice(0, 400));
  });

  it("never cover one picture more than the native renderer takes", () => {
    const strokes = Array.from({ length: 200 }, () => stroke("0,0 1080,1920"));
    expect(drawnGroups(frame(...strokes), 1).map(({ lines }) => lines.length)).toEqual([48, 48, 48, 48, 8]);
  });

  it("fill a canvas of another shape, evenly and centred", () => {
    expect(drawingFit({ width: 1080, height: 1920 }, 1080, 1920)).toEqual({ scale: 1, x: 0, y: 0 });
    const { scale, x, y } = drawingFit({ width: 1080, height: 1920 }, 1920, 1080);
    expect([scale, x, y].map((value) => Number(value.toFixed(2)))).toEqual([1.78, 0, -1166.67]);
  });

  it("change from frame to frame on the added holds", () => {
    const frames = [0.1, 0.1, 0.1, 0.1, 0.1].map((hold, index) => ({ hold, strokes: [stroke(`${index},0`)] }));
    const ink = { width: 100, height: 100, frames };
    // At 24 fps each hold is 2.4 video frames: the changes fall at 2, 5, 7 and 10, and the last one stays.
    const shown = Array.from({ length: 14 }, (_, frame) => frames.indexOf(drawingFrameAt(ink, frame / 24, 24) as (typeof frames)[number]));
    expect(shown).toEqual([0, 0, 1, 1, 1, 2, 2, 3, 3, 3, 4, 4, 4, 4]);
  });
});

describe("the pencil", () => {
  const frame = (...strokes: DrawingStroke[]) => ({ strokes });
  const pencil = (more: Partial<DrawingStroke> = {}) => stroke("100,100 300,120 500,90 700,100 900,130", { pencil: 0.4, ...more });
  const lines = (strokes: DrawingStroke[], progress = 1) => drawnGroups(frame(...strokes), progress).flatMap((group) => group.lines);
  /** How much of the paper each line of a stack leaves covered, with those under it, over the whole picture of specks. */
  const covers = (strokes: DrawingStroke[]) => {
    const clear = new Float64Array(96 * 96).fill(1);
    return lines(strokes).map(({ grain }) => {
      grain?.tile.alpha.forEach((level, pixel) => { clear[pixel]! *= 1 - level / 15; });
      return grain ? 1 - clear.reduce((sum, left) => sum + left, 0) / clear.length : 1;
    });
  };

  it("is lines on one path, each narrower and more solid than the one under it", () => {
    for (const dark of [0.1, 0.2, 0.4, 0.7, 1]) {
      const stack = lines([pencil({ pencil: dark })]), covered = covers([pencil({ pencil: dark })]);
      expect(new Set(stack.map(({ d }) => d)).size).toBe(1);
      expect(stack.length).toBeGreaterThan(2);
      expect(stack.length).toBeLessThanOrEqual(8);
      stack.slice(1).forEach((line, index) => {
        expect(line.width).toBeLessThan(stack[index]!.width);
        expect(covered[index + 1]).toBeGreaterThan(covered[index]!);
      });
      expect(stack[0]!.width).toBeLessThanOrEqual(10);
    }
  });

  it("gets darker the harder it is pressed, and never more solid than its colour", () => {
    // Its middle at a light touch lets the paper through; pressed hard it is solid.
    expect(covers([pencil({ pencil: 0.2 })]).at(-1)).toBeCloseTo(0.91, 1);
    expect(covers([pencil({ pencil: 1 })]).at(-1)).toBe(1);
    expect(covers([pencil({ pencil: 1, opacity: 0.5 })]).at(-1)).toBeCloseTo(0.5, 1);
  });

  it("has the same grain every time and everywhere", () => {
    const specks = createHash("sha256");
    for (const stroke of [pencil(), pencil({ pencil: 1 }), pencil({ opacity: 0.5 })]) lines([stroke]).forEach(({ grain }) => grain && specks.update(grain.tile.alpha));
    expect(specks.digest("hex")).toBe("653d90a03eeef3070dee3bbb88a284a8b792eb2627d7dd156c1130bc97c6a267");
  });

  it("is pressed as a share of its own darkness", () => {
    const pressed = pencil({ pencil: 0.4, press: Array(5).fill("100,50").join(" ") });
    expect(lines([pressed])).toEqual(lines([pencil({ pencil: 0.2 })]));
  });

  it("needs few pictures of specks, however many widths and darknesses a drawing has", () => {
    const strokes = Array.from({ length: 200 }, (_, index) => pencil({
      points: `100,${index * 9} 300,${index * 9} 500,${index * 9} 700,${index * 9}`, width: 4 + (index % 37) / 3, pencil: 0.35,
      press: [0, 1, 2, 3].map((point) => `${60 + (index * 7 + point) % 40},${30 + (index * 11 + point * 5) % 70}`).join(" ")
    }));
    expect(new Set(lines(strokes).map(({ grain }) => grain?.tile.key)).size).toBeLessThan(40);
  });

  it("keeps its grain where it is while it draws itself on", () => {
    const [half, whole] = [lines([pencil()], 0.5), lines([pencil()])];
    expect(half.map(({ d, ...line }) => line)).toEqual(whole.map(({ d, ...line }) => line));
    expect(half[0]!.d).not.toBe(whole[0]!.d);
    // The first curve, already drawn, is the same to the letter.
    expect(half[0]!.d.split("C").slice(0, 2)).toEqual(whole[0]!.d.split("C").slice(0, 2));
  });

  it("follows the hand in steps too small to see, with no gap between them", () => {
    const press = Array.from({ length: 40 }, (_, index) => `${Math.round(65 + 35 * Math.sin(index / 6))},${Math.round(55 + 45 * Math.sin(index / 9))}`).join(" ");
    const points = Array.from({ length: 40 }, (_, index) => `${100 + index * 20},${200 + index}`).join(" ");
    const stack = lines([stroke(points, { pencil: 0.5, press, width: 20 })]);
    const paths = [...new Set(stack.map(({ d }) => d))];
    expect(paths.length).toBeGreaterThan(5);
    expect(paths.length).toBeLessThan(39);
    expect(paths.slice(1).map((d) => /^M([-\d.]+ [-\d.]+)/.exec(d)![1])).toEqual(paths.slice(0, -1).map((d) => /([-\d.]+ [-\d.]+)$/.exec(d)![1]));
    // One picture of specks runs through all of it.
    expect(new Set(stack.map(({ grain }) => grain?.side).filter(Boolean)).size).toBe(1);
    // Round only at its two ends: elsewhere a round end would show through the grain of the next piece.
    expect(paths.map((d) => stack.find((line) => line.d === d)!.flat)).toEqual(paths.map((_, index) => index === 0 || index === paths.length - 1 ? undefined : true));
  });

  it("draws only a few lines again for each frame it draws itself on", () => {
    const many = frame(...Array.from({ length: 200 }, (_, index) => {
      const points = Array.from({ length: 40 }, (_, point) => `${50 + point * 20},${20 + index * 5 + (point % 7)}`).join(" ");
      return stroke(points, { pencil: 0.4 });
    }));
    const [before, after] = [drawnGroups(many, 0.6), drawnGroups(many, 0.601)];
    const again = after.filter((group) => !before.includes(group));
    expect(again).toHaveLength(1);
    expect(new Set(again[0]!.lines.map(({ d }) => d)).size).toBeLessThanOrEqual(8);
    expect(drawnGroups(many, 1).length).toBeLessThanOrEqual(6);
  });

  it("is a line without grain in a drawing made before there was any", () => {
    const { ink } = read(file('<Stroke color="#ffffff" opacity={0.8} width={6} points="100,100 300,120 500,90 700,100"/>'));
    expect(lines(ink!.frames[0]!.strokes)).toEqual([{ d: expect.any(String), color: "#ffffff", opacity: 0.8, width: 6 }]);
  });
});
