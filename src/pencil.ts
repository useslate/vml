/**
 * The pencil's grain, the same in every renderer. A pencil line is several lines on one path, from the widest and
 * sparsest in to the solid middle, each cut through a small repeating picture of specks. The pictures come from one
 * field of noise with a fixed seed and lie still in the drawing's space, so grain never moves: a longer line only
 * uncovers more of it. Its width, weight and coarseness are those of PencilKit's pencil.
 */

/** A square picture of specks that repeats without a seam: how much ink each pixel holds, 0 to 15. */
export interface GrainTile {
  key: string;
  /** Pixels on a side. */
  size: number;
  alpha: Uint8Array;
}

/** One line of a pencil's line. */
export interface PencilBand {
  /** Its share of the line's width. */
  width: number;
  /** Undefined for the solid middle. */
  tile?: GrainTile;
}

/** How far the specks' picture is turned, in degrees, so that a level or upright line never meets the same specks again. */
export const GRAIN_TURN = 31;
/** The picture's side, in specks. */
const SIDE = 32;
const PIXELS_PER_SPECK = 3;
/** A speck's size, as a share of the line's width. */
const SPECK = 0.1;

/** How long the picture's side is over a line `width` wide. */
export function grainSide(width: number): number {
  return SIDE * SPECK * width;
}

/** How much of the paper each line of the stack leaves covered, from the outside in. */
const COVERS = [0.08, 0.2, 0.34, 0.5, 0.66, 0.8, 0.91, 1];
/** The same for a thin line, where more steps would be less than a pixel apart and only take longer to draw. */
const THIN_COVERS = [0.12, 0.35, 0.64, 0.9, 1];
const THIN = 16;
/**
 * How far a speck stands out from its paper. A light hand lays many faint specks on each other, which even out;
 * a heavy one leaves single black ones. Measured in PencilKit's pencil, like `LEAD`.
 */
function contrast(cover: number, dark: number): number {
  return (0.15 + 1.8 * dark) * (1.5 - 0.7 * cover);
}

/** The nearest of a few darknesses: how far specks stand out changes little between them, and every line then shares a few pictures. */
function grade(dark: number): number {
  return Math.min(1, Math.max(0.05, Math.exp(Math.round(2 * Math.log(dark)) / 2)));
}

/**
 * How thickly PencilKit's pencil lays its lead, by the distance from the middle of the line as a share of half its
 * width: measured. Pressed `dark`, it covers 1 - exp(-dark * lead).
 */
const LEAD: ReadonlyArray<readonly [distance: number, lead: number]> = [[0, 11.4], [0.25, 9.4], [0.5, 5.4], [0.7, 2.1], [0.85, 0.8], [0.95, 0.3], [1, 0]];

/** How far from the middle a line pressed `dark` still covers `cover` of the paper, as a share of half its width; 0 where it never does. */
function reach(cover: number, dark: number): number {
  const lead = -Math.log(1 - cover) / dark;
  for (let index = LEAD.length - 1; index > 0; index -= 1) {
    const [far, less] = LEAD[index]!, [near, more] = LEAD[index - 1]!;
    if (lead <= more) return far - (far - near) * (lead - less) / (more - less);
  }
  return 0;
}

/** The lines that make a pencil's line `width` wide pressed `dark` (above 0, up to 1) in a colour `opacity` strong. */
export function pencilBands(width: number, dark: number, opacity: number): PencilBand[] {
  const covers = width <= THIN ? THIN_COVERS : COVERS, tiles = tilesOf(covers, grade(dark), opacity);
  return covers.flatMap((cover, index) => {
    const width = reach((cover + (covers[index - 1] ?? 0)) / 2, dark);
    return width > 0 ? [{ width, ...(tiles[index] ? { tile: tiles[index] } : {}) }] : [];
  });
}

const kept = new Map<string, Array<GrainTile | undefined>>();

/** A picture for every cover. Each adds to those under it what makes the stack exactly as dark as it should be there. */
function tilesOf(covers: readonly number[], dark: number, opacity: number): Array<GrainTile | undefined> {
  const name = `${covers.length}/${dark}/${opacity}`, known = kept.get(name);
  if (known) return known;
  const { heights, size } = noise();
  let clear = new Float64Array(heights.length).fill(1);
  const tiles = covers.map((cover, index): GrainTile | undefined => {
    if (cover === 1 && opacity === 1) return undefined;
    const alpha = new Uint8Array(heights.length), after = new Float64Array(heights.length);
    const rise = contrast(cover, dark), middle = Math.log(cover / (1 - cover)) * Math.sqrt(1 + Math.PI * rise * rise / 8);
    for (let pixel = 0; pixel < heights.length; pixel += 1) {
      const ink = cover === 1 ? 1 : 1 / (1 + Math.exp(-middle - rise * heights[pixel]!));
      const wanted = Math.min(clear[pixel]!, 1 - opacity * ink);
      const level = Math.round(15 * (1 - wanted / clear[pixel]!));
      alpha[pixel] = level;
      // What is really left, after the rounding: the next picture makes up for it.
      after[pixel] = Math.max(1e-3, clear[pixel]! * (1 - level / 15));
    }
    clear = after;
    return { key: `${name}/${index}`, size, alpha };
  });
  kept.set(name, tiles);
  return tiles;
}

let field: { heights: Float64Array; size: number } | undefined;

/** The paper: soft hills and hollows thrown at random, as heights with a mean of 0 and a spread of 1. */
function noise() {
  if (field) return field;
  const size = SIDE * PIXELS_PER_SPECK, values = new Float64Array(size * size);
  let seed = 5;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  for (let speck = 0; speck < SIDE * SIDE * 3; speck += 1) {
    const x = random() * size, y = random() * size, radius = (0.57 + 0.76 * random()) * PIXELS_PER_SPECK, sign = random() < 0.5 ? -1 : 1;
    for (let down = Math.floor(y - radius); down <= y + radius; down += 1) {
      for (let across = Math.floor(x - radius); across <= x + radius; across += 1) {
        const far = ((across + 0.5 - x) ** 2 + (down + 0.5 - y) ** 2) / (radius * radius);
        if (far < 1) values[((down + size) % size) * size + (across + size) % size]! += sign * (1 - far) * (1 - far);
      }
    }
  }
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const spread = Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
  field = { heights: values.map((value) => (value - mean) / spread), size };
  return field;
}
