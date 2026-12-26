/**
 * A CSS `object-position`, read into where it puts a fitted source on each axis. Renderers show
 * media with the CSS value itself; this is what they need to know where that puts the picture
 * (to carry canvas-pixel masks onto a processed source), and what the language checks.
 */

/** One axis: the offset is `percent` of the space the fitted source leaves free, plus `px` pixels. */
export interface ObjectPositionAxis {
  percent: number;
  px: number;
}

export interface ObjectPosition {
  x: ObjectPositionAxis;
  y: ObjectPositionAxis;
}

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i;
const EDGES: Record<string, { axis: "x" | "y" | "either"; percent: number }> = {
  left: { axis: "x", percent: 0 },
  right: { axis: "x", percent: 100 },
  top: { axis: "y", percent: 0 },
  bottom: { axis: "y", percent: 100 },
  center: { axis: "either", percent: 50 }
};

/**
 * One, two or four values: `left`/`center`/`right`/`top`/`bottom`, percentages, pixel lengths (a
 * unitless number only for zero) and `calc()` sums and differences of those, nested or not, with
 * CSS number syntax. Anything else (other units, products) is undefined.
 */
export function parseObjectPosition(value: string): ObjectPosition | undefined {
  const tokens = splitTopLevel(value.trim().toLowerCase());
  if (!tokens) return undefined;
  const keyword = (token: string | undefined) => (token === undefined ? undefined : EDGES[token]);
  const axisOf = (token: string | undefined, from: "start" | "end" = "start"): ObjectPositionAxis | undefined => {
    if (token === undefined) return undefined;
    const length = lengthOf(token);
    if (!length) return undefined;
    return from === "start" ? length : { percent: 100 - length.percent, px: 0 - length.px };
  };
  const centre: ObjectPositionAxis = { percent: 50, px: 0 };
  const share = (percent: number): ObjectPositionAxis => ({ percent, px: 0 });
  if (tokens.length === 1) {
    const [only] = tokens;
    const edge = keyword(only);
    if (edge) return edge.axis === "y" ? { x: centre, y: share(edge.percent) } : { x: share(edge.percent), y: centre };
    const x = axisOf(only);
    return x ? { x, y: centre } : undefined;
  }
  if (tokens.length === 2) {
    const [first, second] = tokens;
    const a = keyword(first), b = keyword(second);
    // Two keywords read in either order ("top left"); with a length, the horizontal value comes first.
    if (a && b) {
      const [horizontal, vertical] = a.axis === "y" || b.axis === "x" ? [b, a] : [a, b];
      return horizontal.axis !== "y" && vertical.axis !== "x" ? { x: share(horizontal.percent), y: share(vertical.percent) } : undefined;
    }
    const x = a ? (a.axis === "y" ? undefined : share(a.percent)) : axisOf(first);
    const y = b ? (b.axis === "x" ? undefined : share(b.percent)) : axisOf(second);
    return x && y ? { x, y } : undefined;
  }
  if (tokens.length === 4) {
    const [firstEdge, firstOffset, secondEdge, secondOffset] = tokens;
    const a = keyword(firstEdge), b = keyword(secondEdge);
    if (!a || !b || a.axis === "either" || b.axis === "either" || a.axis === b.axis) return undefined;
    const first = axisOf(firstOffset, a.percent === 0 ? "start" : "end");
    const second = axisOf(secondOffset, b.percent === 0 ? "start" : "end");
    if (!first || !second) return undefined;
    return a.axis === "x" ? { x: first, y: second } : { x: second, y: first };
  }
  return undefined;
}

/** How far a source is offset on one axis, given the space its fit leaves free there. */
export function objectPositionOffset(axis: ObjectPositionAxis, free: number): number {
  return (free * axis.percent) / 100 + axis.px;
}

/** Whitespace-separated values, keeping a parenthesized `calc(...)` whole. */
function splitTopLevel(value: string): string[] | undefined {
  const tokens: string[] = [];
  let depth = 0, current = "";
  for (const char of value) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (depth < 0) return undefined;
    if (/\s/.test(char) && depth === 0) {
      if (current) tokens.push(current);
      current = "";
    } else current += char;
  }
  if (depth !== 0) return undefined;
  if (current) tokens.push(current);
  return tokens.length > 0 ? tokens : undefined;
}

/** A percentage, a pixel length, or a `calc()` of them, as `percent` plus `px`. */
function lengthOf(token: string): ObjectPositionAxis | undefined {
  const calc = /^calc\((.*)\)$/.exec(token);
  if (calc) return sumOf(calc[1] ?? "");
  const number = NUMBER.exec(token);
  if (!number) return undefined;
  const amount = Number(number[0]);
  const unit = token.slice(number[0].length);
  if (!Number.isFinite(amount)) return undefined;
  if (unit === "%") return { percent: amount, px: 0 };
  if (unit === "px" || (unit === "" && amount === 0)) return { percent: 0, px: amount };
  return undefined;
}

/** `a + b - c ...` over lengths and parenthesized sums, inside a `calc()`. */
function sumOf(expression: string): ObjectPositionAxis | undefined {
  let rest = expression.trim();
  let total: ObjectPositionAxis = { percent: 0, px: 0 };
  let sign = 1;
  let expectTerm = true;
  while (rest.length > 0) {
    if (expectTerm) {
      let term: ObjectPositionAxis | undefined;
      let length: number;
      const nested = /^(?:calc)?\(/.exec(rest);
      if (nested) {
        let depth = 0, end = -1;
        for (let index = nested[0].length - 1; index < rest.length; index++) {
          if (rest[index] === "(") depth += 1;
          if (rest[index] === ")") { depth -= 1; if (depth === 0) { end = index; break; } }
        }
        if (end < 0) return undefined;
        term = sumOf(rest.slice(nested[0].length, end));
        length = end + 1;
      } else {
        const match = /^\S+?(?=\s|$|\))/.exec(rest);
        if (!match) return undefined;
        term = lengthOf(match[0]);
        length = match[0].length;
      }
      if (!term) return undefined;
      total = { percent: total.percent + sign * term.percent, px: total.px + sign * term.px };
      rest = rest.slice(length).trim();
      expectTerm = false;
    } else {
      // CSS needs spaces around + and - in calc().
      const operator = /^([+-])\s+/.exec(rest);
      if (!operator) return undefined;
      sign = operator[1] === "-" ? -1 : 1;
      rest = rest.slice(operator[0].length).trim();
      expectTerm = true;
    }
  }
  return expectTerm ? undefined : total;
}
