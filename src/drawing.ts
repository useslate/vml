import { grainSide, pencilBands, type GrainTile } from "./pencil.js";
import type { Diagnostic, DrawingFrame, DrawingInk, DrawingStroke, VmlElement, VmlNode } from "./types.js";

/**
 * A drawing over the video. On the timeline it is a `<Component name="Drawing" src="drawings/<id>.vml">`; its ink is
 * that file: plain lines of one colour and one width, and the pencil's, which have grain (`pencil.ts`). Every renderer
 * draws them the same.
 *
 *   <Drawing size="1080x1920"><Frame><Stroke color="#ff3b30" width={18} points="540,466.2 551.8,467"/></Frame></Drawing>
 *   <Stroke color="#ffffff" width={10} pencil={0.4} press="100,40 96,35" points="540,466.2 551.8,467"/>
 *
 * The file is written on one line, so that a merge between two devices takes it whole from one of them.
 */
export const DRAWING_COMPONENT = "Drawing";
/** The shorter side of the space a new drawing is made in. */
export const DRAWING_SHORT_SIDE = 1080;
/** The most text one drawing's ink is written in. */
export const MAX_DRAWING_TEXT = 256 * 1024;

/** The most text an ink file is read from: more than is written, for a file of several frames. */
const MAX_FILE_TEXT = 1024 * 1024;
const MAX_STROKES = 10_000;
const MAX_FRAMES = 2_000;
const MAX_SIZE = 16_384;
const MAX_WIDTH = 4_096;
const MAX_COORDINATE = 100_000;

export interface DrawingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The ink file a drawing names, from the project's root, or undefined where the path is not one. */
export function drawingFile(src: unknown): string | undefined {
  return typeof src === "string" && /^drawings\/[A-Za-z0-9_-]+\.vml$/.test(src) ? src : undefined;
}

/** The seconds a drawing takes to draw itself on, or undefined for one that is simply there. */
export function drawingSeconds(props: Record<string, unknown>): number | undefined {
  return positive(props.draw);
}

/** The seconds of a drawing that played before it starts: what the left half of a split showed. */
export function drawingFrom(props: Record<string, unknown>): number {
  return positive(props.from) ?? 0;
}

function positive(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number > 0 ? number : undefined;
}

// Reading. Anything unexpected is a fault of the whole file: ink that is half read would be shown, and exported, wrong.

class DrawingFault extends Error {}

/** The ink in a parsed file, or what is wrong with it. */
export function readDrawing(text: string, nodes: readonly VmlNode[], diagnostics: readonly Diagnostic[]): { ink: DrawingInk } | { fault: string } {
  try {
    if (text.length > MAX_FILE_TEXT) throw new DrawingFault("it is too large");
    if (diagnostics.length > 0) throw new DrawingFault(diagnostics[0]!.message);
    const [drawing, ...others] = childElements(nodes);
    if (!drawing || drawing.name !== "Drawing" || others.length > 0) throw new DrawingFault("it must hold one <Drawing>");
    const { size } = attributes(drawing, ["size"]);
    const [, width, height] = /^(\d{1,5})x(\d{1,5})$/.exec(typeof size === "string" ? size : "") ?? [];
    const frames = childElements(drawing.children).map(readFrame);
    if (frames.length === 0 || frames.length > MAX_FRAMES) throw new DrawingFault("it must hold at least one <Frame>");
    if (frames.length > 1 && frames.some((frame) => frame.hold === undefined)) throw new DrawingFault("every <Frame> of several needs its hold");
    if (frames.reduce((count, frame) => count + frame.strokes.length, 0) > MAX_STROKES) throw new DrawingFault("it holds too many strokes");
    return { ink: { width: bounded(Number(width), 1, MAX_SIZE, "size"), height: bounded(Number(height), 1, MAX_SIZE, "size"), frames } };
  } catch (cause) {
    if (cause instanceof DrawingFault) return { fault: cause.message };
    throw cause;
  }
}

function readFrame(element: VmlElement): DrawingFrame {
  if (element.name !== "Frame") throw new DrawingFault(`a <Drawing> holds <Frame>s, not <${element.name}>`);
  const { hold } = attributes(element, ["hold"]);
  const strokes = childElements(element.children).map(readStroke);
  return { ...(hold !== undefined ? { hold: bounded(hold, 0.001, 86_400, "hold") } : {}), strokes };
}

function readStroke(element: VmlElement): DrawingStroke {
  if (element.name !== "Stroke" || element.children.length > 0) throw new DrawingFault(`a <Frame> holds <Stroke>s, not <${element.name}>`);
  const { color, opacity, width, points, pencil, press } = attributes(element, ["color", "opacity", "width", "points", "pencil", "press"]);
  if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) throw new DrawingFault("a stroke's color must be written #rrggbb");
  if (typeof points !== "string") throw new DrawingFault("a stroke needs its points");
  const numbers = parsePoints(points);
  if (numbers.length < 2 || numbers.some((value) => !Number.isFinite(value) || Math.abs(value) > MAX_COORDINATE)) throw new DrawingFault("a stroke has a point that can't be read");
  const alpha = opacity === undefined ? 1 : bounded(opacity, 0, 1, "opacity");
  return {
    color: color.toLowerCase(), ...(alpha < 1 ? { opacity: alpha } : {}), width: bounded(width, 0.1, MAX_WIDTH, "width"), points,
    ...(pencil !== undefined ? { pencil: bounded(pencil, 0.01, 1, "pencil") } : {}),
    ...(press !== undefined ? { press: readPress(press, pencil, numbers.length) } : {})
  };
}

function readPress(press: unknown, pencil: unknown, count: number): string {
  const numbers = typeof press === "string" && pencil !== undefined ? parsePoints(press) : [];
  if (numbers.length !== count || !numbers.every((value) => value >= 1 && value <= 100)) throw new DrawingFault("a pencil's press can't be read");
  return press as string;
}

function childElements(nodes: readonly VmlNode[]): VmlElement[] {
  return nodes.flatMap((node) => {
    if (node.kind === "element") return [node];
    if (node.text.trim()) throw new DrawingFault("it holds stray text");
    return [];
  });
}

function attributes<Name extends string>(element: VmlElement, names: readonly Name[]): Partial<Record<Name, unknown>> {
  const values: Partial<Record<Name, unknown>> = {};
  for (const attribute of element.attrs) {
    const name = names.find((candidate) => candidate === attribute.name);
    if (!name) throw new DrawingFault(`<${element.name}> has no "${attribute.name}"`);
    values[name] = attribute.value.value;
  }
  return values;
}

function bounded(value: unknown, least: number, most: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < least || value > most) throw new DrawingFault(`its ${name} can't be read`);
  return value;
}

/** Written points as numbers, two to a point. A point that isn't two plain numbers comes back as NaN. */
function parsePoints(points: string): number[] {
  const numbers: number[] = [];
  for (const point of points.trim().split(/\s+/)) {
    const [, x, y] = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(point) ?? [];
    numbers.push(x === undefined ? NaN : Number(x), y === undefined ? NaN : Number(y));
  }
  return numbers;
}

// Writing.

/** A stroke as it is made, its points and its press in pairs of numbers, or as it was read. */
type WrittenStroke = Omit<DrawingStroke, "points" | "press"> & { points: string | readonly number[]; press?: string | readonly number[] };

/** An ink file. Positions, in pairs, are kept to a tenth of the drawing's unit, and one that repeats is dropped. */
export function writeDrawing(ink: { width: number; height: number; frames: ReadonlyArray<{ hold?: number; strokes: readonly WrittenStroke[] }> }): string {
  const frames = ink.frames.map(({ hold, strokes }) => {
    const lines = strokes.map(({ color, opacity, width, pencil, ...stroke }) => {
      const { points, press } = writePoints(stroke.points, stroke.press);
      return `<Stroke color="${color}"${opacity !== undefined && opacity < 1 ? ` opacity={${rounded(opacity, 2)}}` : ""} width={${rounded(width, 2)}}`
        + `${pencil !== undefined ? ` pencil={${rounded(pencil, 2)}}${press ? ` press="${press}"` : ""}` : ""} points="${points}"/>`;
    });
    return `<Frame${hold !== undefined ? ` hold={${rounded(hold, 3)}}` : ""}>${lines.join("")}</Frame>`;
  });
  return `<Drawing size="${Math.round(ink.width)}x${Math.round(ink.height)}">${frames.join("")}</Drawing>\n`;
}

function writePoints(points: string | readonly number[], press?: string | readonly number[]): { points: string; press?: string } {
  const pairs = (value: string | readonly number[], places: number): string[] => typeof value === "string" ? value.trim().split(/\s+/)
    : Array.from({ length: value.length >> 1 }, (_, index) => `${rounded(value[2 * index]!, places)},${rounded(value[2 * index + 1]!, places)}`);
  const written = pairs(points, 1), kept = written.map((point, index) => typeof points === "string" || point !== written[index - 1]);
  const pressed = press && pairs(press, 0);
  return { points: written.filter((_, index) => kept[index]).join(" "), ...(pressed ? { press: pressed.filter((_, index) => kept[index]).join(" ") } : {}) };
}

function rounded(value: number, places: number): number {
  return Number(value.toFixed(places)) + 0;
}

// Geometry. A stroke's points are the control points PencilKit keeps, of a uniform cubic B-spline whose ends are carried
// on in a straight line. Each span of it is, exactly, one cubic Bézier curve.

interface StrokeGeometry {
  /** Where the line starts, then six numbers to a curve: two handles and the end. */
  start: [number, number];
  curves: number[];
  /** Each curve's length. */
  lengths: number[];
  length: number;
  /** The box of the inked line, its width included. */
  box: DrawingRect;
}

const geometries = new WeakMap<DrawingStroke, StrokeGeometry>();

function geometry(stroke: DrawingStroke): StrokeGeometry {
  const kept = geometries.get(stroke);
  if (kept) return kept;
  const points = parsePoints(stroke.points);
  const count = points.length / 2;
  const at = (index: number, axis: 0 | 1): number => {
    if (index < 0) return 2 * points[axis]! - at(Math.min(1, count - 1), axis);
    if (index >= count) return 2 * points[2 * (count - 1) + axis]! - at(Math.max(0, count - 2), axis);
    return points[2 * index + axis]!;
  };
  const start: [number, number] = [points[0]!, points[1]!];
  const curves: number[] = [], lengths: number[] = [];
  let [x, y] = start;
  let left = x, right = x, top = y, bottom = y, length = 0;
  for (let index = 0; index + 1 < count; index += 1) {
    const handles = [0, 1].map((axis) => {
      const a = at(index, axis as 0 | 1), b = at(index + 1, axis as 0 | 1), c = at(index + 2, axis as 0 | 1);
      return [(2 * a + b) / 3, (a + 2 * b) / 3, (a + 4 * b + c) / 6] as const;
    });
    const curve = [handles[0]![0], handles[1]![0], handles[0]![1], handles[1]![1], handles[0]![2], handles[1]![2]];
    curves.push(...curve);
    const long = curveLength(x, y, curve);
    lengths.push(long);
    length += long;
    // The handles hold the curve inside them, so the box can be a little large and never small.
    left = Math.min(left, curve[0]!, curve[2]!, curve[4]!);
    right = Math.max(right, curve[0]!, curve[2]!, curve[4]!);
    top = Math.min(top, curve[1]!, curve[3]!, curve[5]!);
    bottom = Math.max(bottom, curve[1]!, curve[3]!, curve[5]!);
    x = curve[4]!;
    y = curve[5]!;
  }
  const reach = stroke.width / 2;
  const found = { start, curves, lengths, length, box: { x: left - reach, y: top - reach, width: right - left + stroke.width, height: bottom - top + stroke.width } };
  geometries.set(stroke, found);
  return found;
}

/** A curve's length, from eight straight steps along it: near enough to share out time by. */
function curveLength(x: number, y: number, [x1, y1, x2, y2, x3, y3]: number[]): number {
  let length = 0, fromX = x, fromY = y;
  for (let step = 1; step <= 8; step += 1) {
    const t = step / 8, u = 1 - t;
    const toX = u * u * u * x + 3 * u * u * t * x1! + 3 * u * t * t * x2! + t * t * t * x3!;
    const toY = u * u * u * y + 3 * u * u * t * y1! + 3 * u * t * t * y2! + t * t * t * y3!;
    length += Math.hypot(toX - fromX, toY - fromY);
    fromX = toX;
    fromY = toY;
  }
  return length;
}

/** The box of a frame's ink, the width of its lines included; undefined where there is none. */
export function drawingBounds(strokes: readonly DrawingStroke[]): DrawingRect | undefined {
  return union(strokes.map((stroke) => geometry(stroke).box));
}

function union(boxes: readonly DrawingRect[]): DrawingRect | undefined {
  const [first] = boxes;
  if (!first) return undefined;
  let left = first.x, top = first.y, right = left + first.width, bottom = top + first.height;
  for (const box of boxes) {
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.width);
    bottom = Math.max(bottom, box.y + box.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Where a drawing's space falls in a layer: it fills it and stays centred, as footage does. */
export function drawingFit(ink: Pick<DrawingInk, "width" | "height">, width: number, height: number): { scale: number; x: number; y: number } {
  const scale = Math.max(width / ink.width, height / ink.height);
  return { scale, x: (width - ink.width * scale) / 2, y: (height - ink.height * scale) / 2 };
}

// Time.

/** The frame showing `elapsed` seconds into a drawing. Holds add up before they meet the video's frames. */
export function drawingFrameAt(ink: DrawingInk, elapsed: number, fps: number): DrawingFrame {
  let until = 0;
  const now = Math.round(elapsed * fps);
  for (const frame of ink.frames) {
    until += frame.hold ?? Infinity;
    if (now < Math.round(until * fps)) return frame;
  }
  return ink.frames.at(-1)!;
}

/** How much of each stroke is drawn, 0 to 1, with `progress` of the whole drawing done. A stroke takes time by its length and its width, so a dot gets a moment too. */
export function drawnShares(strokes: readonly DrawingStroke[], progress: number): number[] {
  if (progress >= 1) return strokes.map(() => 1);
  const weights = strokes.map((stroke) => geometry(stroke).length + stroke.width);
  let left = Math.max(0, progress) * weights.reduce((sum, weight) => sum + weight, 0);
  return weights.map((weight) => {
    const share = Math.min(1, left / weight);
    left = Math.max(0, left - weight);
    return share;
  });
}

// Drawing. What a renderer is given: lines as SVG paths, in groups that each become one picture.

export interface DrawnLine {
  d: string;
  color: string;
  opacity: number;
  width: number;
  /** Ends where the line does, and not in half a circle: another piece of the same line goes on from there. */
  flat?: true;
  /** A line of the pencil: only the specks of this picture show of it, repeated every `side` of the drawing's units. */
  grain?: { tile: GrainTile; side: number };
}

/** Lines that are one picture, and the box it covers in the drawing's space. */
export interface DrawnGroup {
  key: string;
  box: DrawingRect;
  lines: DrawnLine[];
}

/** A solid line is drawn in pieces of this many curves: one line that crosses itself a thousand times takes seconds. */
const PIECE = 100;
/** A see-through line stays whole, because its pieces show darker where they meet, up to what the native renderer takes as one path. */
const LONGEST = 4_000;
/** While strokes appear, only a small group is drawn again for each frame. Done strokes are kept in large ones, so a long drawing is a few pictures and not dozens. */
const SMALL = 25, LARGE = 125;
/** The native renderer refuses a picture whose lines' boxes cover it more than 64 times at 4K. */
const COVERED = 48;

/** What one picture of the pencil's lines may take of the native renderer, drawn at four times the drawing's size: pixels of repeated specks. */
const SPECKLED = 2_000_000;
/** The pencil's lines take the renderer far longer than others, so fewer of them make a small group and a large one: counted in curves, a line costing as much as `EACH` of them however short it is. */
const FEW = 2_000, MANY = 20_000, EACH = 25;
/** About how many lines make a line of the pencil. */
const STACKED = 8;

interface Piece {
  stroke: number;
  first: number;
  curves: number;
  box: DrawingRect;
  /** The pencil's width and darkness here. */
  pencil?: { width: number; dark: number };
}
interface Block { first: number; end: number; box: DrawingRect }

const layouts = new WeakMap<DrawingFrame, { pieces: Piece[]; large: Block[]; small: Block[]; whole: DrawnGroup[] }>();

function layout(frame: DrawingFrame) {
  const kept = layouts.get(frame);
  if (kept) return kept;
  const pieces = frame.strokes.flatMap((stroke, index): Piece[] => {
    const { curves, box } = geometry(stroke);
    const count = curves.length / 6;
    const most = stroke.opacity === undefined ? PIECE : LONGEST;
    return pressed(stroke, count).flatMap(({ first, curves, pencil }) => Array.from({ length: Math.max(1, Math.ceil(curves / most)) }, (_, piece) => {
      const part = { first: first + piece * most, curves: Math.min(most, curves - piece * most) };
      return { stroke: index, ...part, box: pencil ? partBox(stroke, part) : box, ...(pencil ? { pencil } : {}) };
    }));
  });
  const blocks = (size: number, most: number, from = 0, to = pieces.length): Block[] => {
    const found: Block[] = [];
    let area = 0, specks = 0, marks = 0;
    for (let index = from; index < to; index += 1) {
      const { box, pencil, curves, stroke } = pieces[index]!;
      const lines = pencil ? STACKED : 1, inked = box.width * box.height * lines;
      const speckled = pencil ? speckSide(frame.strokes[stroke]!) ** 2 * STACKED : 0, marked = pencil ? (curves + EACH) * STACKED : 0;
      const current = found.at(-1);
      const grown = current && union([current.box, box])!;
      if (current && grown && index - current.first < size && area + inked <= COVERED * grown.width * grown.height && specks + speckled <= SPECKLED && marks + marked <= most) {
        current.end = index + 1;
        current.box = grown;
      } else {
        found.push({ first: index, end: index + 1, box });
        area = specks = marks = 0;
      }
      area += inked;
      specks += speckled;
      marks += marked;
    }
    return found;
  };
  const large = blocks(LARGE, MANY);
  const found = { pieces, large, small: large.flatMap((block) => blocks(SMALL, FEW, block.first, block.end)), whole: [] as DrawnGroup[] };
  found.whole = large.map((block) => group(frame, found.pieces, block));
  layouts.set(frame, found);
  return found;
}

/** The box of some of a stroke's curves, the width of the line included. */
function partBox(stroke: DrawingStroke, { first, curves }: { first: number; curves: number }): DrawingRect {
  const { start, curves: all, box } = geometry(stroke);
  if (curves * 6 === all.length) return box;
  const numbers = [...(first === 0 ? start : all.slice(6 * first - 2, 6 * first)), ...all.slice(6 * first, 6 * (first + curves))];
  const xs = numbers.filter((_, index) => index % 2 === 0), ys = numbers.filter((_, index) => index % 2 === 1);
  const left = Math.min(...xs), top = Math.min(...ys), reach = stroke.width / 2;
  return { x: left - reach, y: top - reach, width: Math.max(...xs) - left + stroke.width, height: Math.max(...ys) - top + stroke.width };
}

/** How large the specks' picture is over a stroke, in steps too small to see: strokes about as wide share one. */
function speckSide(stroke: DrawingStroke): number {
  return rounded(Math.exp(Math.round(Math.log(grainSide(stroke.width)) / 0.2) * 0.2), 3);
}

/** Where a line of the pencil keeps one width and one darkness, near enough: every other line does all along. */
function pressed(stroke: DrawingStroke, count: number): Array<{ first: number; curves: number; pencil?: { width: number; dark: number } }> {
  if (stroke.pencil === undefined) return [{ first: 0, curves: count }];
  if (stroke.press === undefined || count === 0) return [{ first: 0, curves: count, pencil: { width: stroke.width, dark: stroke.pencil } }];
  const press = parsePoints(stroke.press), found: Array<{ first: number; curves: number; pencil: { width: number; dark: number } }> = [];
  // As far along as the width stays within a fifth and the darkness within a third, which doesn't show in the grain.
  let widths = [1, 1], darks = [1, 1];
  const middle = ([least, most]: number[]) => Math.sqrt(least! * most!);
  for (let index = 0; index < count; index += 1) {
    const [width, dark] = [0, 1].map((axis) => (press[2 * index + axis]! + press[2 * index + 2 + axis]!) / 200) as [number, number];
    const wider = [Math.min(widths[0]!, width), Math.max(widths[1]!, width)], darker = [Math.min(darks[0]!, dark), Math.max(darks[1]!, dark)];
    const last = found.at(-1), goesOn = last && wider[1]! <= 1.2 * wider[0]! && darker[1]! <= 1.35 * darker[0]!;
    widths = goesOn ? wider : [width, width];
    darks = goesOn ? darker : [dark, dark];
    const pencil = { width: stroke.width * middle(widths), dark: stroke.pencil * middle(darks) };
    if (goesOn) Object.assign(last, { curves: last.curves + 1, pencil });
    else found.push({ first: index, curves: 1, pencil });
  }
  return found;
}

function group(frame: DrawingFrame, pieces: readonly Piece[], block: Block, shares?: readonly number[]): DrawnGroup {
  const lines = pieces.slice(block.first, block.end).flatMap((piece): DrawnLine[] => {
    const stroke = frame.strokes[piece.stroke]!, { pencil } = piece;
    const d = piecePath(stroke, piece, shares?.[piece.stroke] ?? 1);
    if (d === undefined) return [];
    if (!pencil) return [{ d, color: stroke.color, opacity: stroke.opacity ?? 1, width: stroke.width }];
    const isPart = piece.first > 0 && piece.first + piece.curves < geometry(stroke).lengths.length, side = speckSide(stroke);
    return pencilBands(stroke.width, pencil.dark, stroke.opacity ?? 1).map(({ width, tile }) => ({
      d, color: stroke.color, opacity: 1, width: rounded(width * pencil.width, 3), ...(isPart ? { flat: true as const } : {}), ...(tile ? { grain: { tile, side } } : {})
    }));
  });
  return { key: `${block.first}-${block.end}`, box: block.box, lines };
}

/** A frame's strokes as groups of lines, with `progress` of them drawn. Groups that have not changed are the same objects. */
export function drawnGroups(frame: DrawingFrame, progress: number): DrawnGroup[] {
  const { pieces, large, small, whole } = layout(frame);
  if (progress >= 1) return whole;
  const shares = drawnShares(frame.strokes, progress);
  const done = (block: Block) => shares[pieces[block.end - 1]!.stroke]! >= 1;
  const begun = (block: Block) => shares[pieces[block.first]!.stroke]! > 0;
  return large.flatMap((block, index): DrawnGroup[] => {
    if (done(block)) return [whole[index]!];
    return small
      .filter((part) => part.first >= block.first && part.end <= block.end && begun(part))
      .map((part) => done(part) ? finished(frame, pieces, part) : group(frame, pieces, part, shares))
      .filter((part) => part.lines.length > 0);
  });
}

const finishedParts = new WeakMap<DrawingFrame, Map<number, DrawnGroup>>();

function finished(frame: DrawingFrame, pieces: readonly Piece[], part: Block): DrawnGroup {
  const kept = finishedParts.get(frame) ?? new Map<number, DrawnGroup>();
  finishedParts.set(frame, kept);
  const found = kept.get(part.first) ?? group(frame, pieces, part);
  kept.set(part.first, found);
  return found;
}

/** The part of a stroke a piece covers, up to `share` of the stroke's length; undefined before the pen reaches it. */
function piecePath(stroke: DrawingStroke, piece: Piece, share: number): string | undefined {
  const { start, curves, lengths, length } = geometry(stroke);
  if (share <= 0) return undefined;
  const number = (value: number) => String(rounded(value, 2));
  // A dot, or a line whose points all fall together, is a line too short to see with round ends.
  if (length < 0.01) return `M${number(start[0])} ${number(start[1])}l0.01 0`;
  let left = share >= 1 ? Infinity : share * length;
  for (let index = 0; index < piece.first; index += 1) left -= lengths[index]!;
  if (left <= 0) return undefined;
  let x = piece.first === 0 ? start[0] : curves[6 * piece.first - 2]!;
  let y = piece.first === 0 ? start[1] : curves[6 * piece.first - 1]!;
  const path = [`M${number(x)} ${number(y)}`];
  for (let index = piece.first; index < piece.first + piece.curves && left > 0; index += 1) {
    const curve = curves.slice(6 * index, 6 * index + 6);
    const long = lengths[index]!;
    path.push(`C${(left >= long ? curve : curveUntil(x, y, curve, left / long)).map(number).join(" ")}`);
    left -= long;
    x = curve[4]!;
    y = curve[5]!;
  }
  return path.join("");
}

/** A curve up to `t` of it, as a curve of its own. */
function curveUntil(x: number, y: number, [x1, y1, x2, y2, x3, y3]: number[], t: number): number[] {
  const between = (a: number, b: number) => a + (b - a) * t;
  const ax = between(x, x1!), ay = between(y, y1!), bx = between(x1!, x2!), by = between(y1!, y2!), cx = between(x2!, x3!), cy = between(y2!, y3!);
  const dx = between(ax, bx), dy = between(ay, by), ex = between(bx, cx), ey = between(by, cy);
  return [ax, ay, dx, dy, between(dx, ex), between(dy, ey)];
}
