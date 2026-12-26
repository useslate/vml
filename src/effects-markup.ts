import { COLOR_PARAMETER_NAMES, COLOR_PARAMETERS, colorParameter, correctionProblem, visualEffectProblem, WHEEL_NAMES } from "./color-grade.js";
import { renderVmlAttributeValue } from "./formatter.js";
import { readAnimation, readColorKey, readEffect, readKeyframe, readMask, readVoiceProcessor } from "./model.js";
import { seconds } from "./rational.js";
import type { AnimationIntent, AttributeValue, ColorKey, GradeEffect, JsonValue, Keyframe, MaskIntent, VmlElement, VoiceProcessors } from "./types.js";
import { compressorProblem, deEsserProblem, EQ_DEFAULT_Q, eqProblem } from "./voice-processors.js";

/** An element as it would be written, values at their defaults left out. */
export interface Markup {
  name: string;
  attrs: [name: string, value: AttributeValue][];
  children: Markup[];
}

/** Children of an element that are ordered among themselves, and what they should come to. */
export interface MarkupGroup {
  names: readonly string[];
  next: Markup[];
}

/** The edit that gives an item's keyframed track these keys, leaving the rest of its tag as it was written. */
export function keysEdit(source: string, element: VmlElement, keys: readonly Keyframe[]): TextEdit {
  // A track without keys yet says nothing this reads, and is still the one they go in.
  const current: Markup = markupOf(element) ?? { name: element.name, attrs: element.attrs.map(({ name, value }) => [name, value]), children: [] };
  return { start: element.range.start.offset, end: element.range.end.offset, text: rewrite(source, element, current, { ...current, children: keys.map(keyframeMarkup) }) };
}

export interface TextEdit { start: number; end: number; text: string }

const EFFECT_TAGS = ["Color", "Wheels", "Levels", "Curves", "HueCurve", "Lut", "Blur", "Sharpen"];
const ANIMATE_TAGS = ["Animate", "Animation"];
/** The groups an element's children are ordered in, first to last. */
const CHILD_GROUPS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  Effects: [["Correction", ...EFFECT_TAGS]],
  Correction: [["Key"], ["Mask"], EFFECT_TAGS, ANIMATE_TAGS],
  Mask: [ANIMATE_TAGS],
  Animate: [["Keyframe"]],
  Animation: [["Keyframe"]],
  ...Object.fromEntries(EFFECT_TAGS.map((name) => [name, [ANIMATE_TAGS]]))
};

const text = (value: string): AttributeValue => ({ kind: "string", value });
const literal = (value: JsonValue): AttributeValue => ({ kind: "literal", value });
/** Attributes that have a value, in the order given. */
const written = (attrs: Record<string, AttributeValue | false | undefined>): Markup["attrs"] =>
  Object.entries(attrs).flatMap(([name, value]) => (value ? [[name, value] as [string, AttributeValue]] : []));
const unless = (value: number, neutral: number) => value !== neutral && literal(value);

/** Input reaches an edit from another process, so what no tag can hold is refused and never dropped. */
function nothingElse(rest: object, tag: string): void {
  const [extra] = Object.entries(rest).flatMap(([name, value]) => (value === undefined ? [] : [name]));
  if (extra !== undefined) throw new Error(`${tag} has no ${extra}.`);
}

function keyframeMarkup({ at, value, easing, easingRange, controls, ...rest }: Keyframe): Markup {
  nothingElse(rest, "A Keyframe");
  return { name: "Keyframe", children: [], attrs: written({
    at: text(typeof at === "string" ? at : seconds(at)),
    value: typeof value === "string" ? text(value) : literal(value),
    easing: easing !== undefined && text(easing),
    easingRange: easingRange && literal(easingRange),
    controls: controls && literal({ time: controls.time, values: controls.values })
  }) };
}

function animationMarkup({ property, domain, interpolation, keys, ...rest }: AnimationIntent): Markup {
  nothingElse(rest, "Animate");
  return { name: "Animate", children: keys.map(keyframeMarkup), attrs: written({
    property: text(property), domain: domain !== undefined && domain !== "local" && text(domain), interpolation: interpolation !== undefined && text(interpolation)
  }) };
}

function keyMarkup({ hue, saturation, brightness, softness, invert, ...rest }: ColorKey): Markup {
  nothingElse(rest, "A Key");
  return { name: "Key", children: [], attrs: written({
    hue: hue && literal(hue), saturation: saturation && literal(saturation), brightness: brightness && literal(brightness),
    softness: unless(softness, 0), invert: invert && literal(true)
  }) };
}

function maskMarkup({ shape, rect, points, rotation, feather, invert, animations, ...rest }: MaskIntent): Markup {
  nothingElse(rest, "A Mask");
  return { name: "Mask", children: (animations ?? []).map(animationMarkup), attrs: written({
    shape: text(shape),
    ...(rect ? { x: literal(rect.x), y: literal(rect.y), width: literal(rect.width), height: literal(rect.height) } : {}),
    points: points && literal(points), rotation: unless(rotation ?? 0, 0), feather: unless(feather, 0), invert: invert && literal(true)
  }) };
}

/** An entry of `<Effects>` as its tag. Throws for one that no tag can say, or that could not be rendered. */
export function effectMarkup(effect: GradeEffect): Markup {
  if (effect.kind === "correction") {
    const { kind: _kind, name, enabled, amount, key, masks, effects, animations, ...rest } = effect;
    nothingElse(rest, "A Correction");
    const problem = correctionProblem(effect);
    if (problem) throw new Error(problem);
    return { name: "Correction",
      attrs: written({ name: name !== undefined && text(name), enabled: !enabled && literal(false), amount: unless(amount, 1) }),
      children: [...(key ? [keyMarkup(key)] : []), ...(masks ?? []).map(maskMarkup), ...effects.map(effectMarkup), ...(animations ?? []).map(animationMarkup)] };
  }
  const { name, attrs } = effectTag(effect);
  const problem = visualEffectProblem(effect);
  if (problem) throw new Error(problem);
  return { name, attrs: written(attrs), children: (effect.animations ?? []).map(animationMarkup) };
}

function effectTag(effect: Exclude<GradeEffect, { kind: "correction" }>): { name: string; attrs: Record<string, AttributeValue | false | undefined> } {
  const { animations: _animations, ...said } = effect;
  switch (said.kind) {
    case "color": {
      if (said.workingSpace === "display" || said.brightness !== undefined) throw new Error("A display filter is written as a style, not as a Color.");
      const { kind: _kind, workingSpace: _space, ...rest } = said;
      nothingElse(Object.fromEntries(Object.entries(rest).filter(([name]) => !COLOR_PARAMETER_NAMES.some((known) => known === name))), "Color");
      return { name: "Color", attrs: Object.fromEntries(COLOR_PARAMETER_NAMES.map((name) => [name, unless(colorParameter(said, name), COLOR_PARAMETERS[name].neutral)])) };
    }
    case "wheels": {
      const { kind: _kind, shadows, midtones, highlights, overall, amount, ...rest } = said;
      nothingElse(rest, "Wheels");
      const pushes = { shadows, midtones, highlights, overall };
      return { name: "Wheels", attrs: { ...Object.fromEntries(WHEEL_NAMES.map((name) => [name, pushes[name].some((stops) => stops !== 0) && literal(pushes[name])])), amount: unless(amount, 1) } };
    }
    case "hueCurve": {
      const { kind: _kind, changes, points, amount, ...rest } = said;
      nothingElse(rest, "HueCurve");
      return { name: "HueCurve", attrs: { changes: text(changes), points: literal(points), amount: unless(amount, 1) } };
    }
    case "lut": {
      const { kind: _kind, file, intensity, ...rest } = said;
      nothingElse(rest, "Lut");
      return { name: "Lut", attrs: { file: text(file), intensity: unless(intensity, 1) } };
    }
    case "levels": {
      const { kind: _kind, channel, blackPoint, whitePoint, gamma, outputBlack, outputWhite, ...rest } = said;
      nothingElse(rest, "Levels");
      return { name: "Levels", attrs: { channel: channel !== "rgb" && text(channel), blackPoint: unless(blackPoint, 0), whitePoint: unless(whitePoint, 1), gamma: unless(gamma, 1), outputBlack: unless(outputBlack, 0), outputWhite: unless(outputWhite, 1) } };
    }
    case "curves": {
      const { kind: _kind, channel, points, interpolation, amount, ...rest } = said;
      nothingElse(rest, "Curves");
      const straight = JSON.stringify(points) === "[[0,0],[1,1]]";
      return { name: "Curves", attrs: { channel: channel !== "rgb" && text(channel), points: !straight && literal(points), interpolation: interpolation !== "smooth" && text(interpolation), amount: unless(amount, 1) } };
    }
    case "blur": {
      const { kind: _kind, radius, workingSpace, ...rest } = said;
      if (workingSpace === "display") throw new Error("A display filter is written as a style, not as a Blur.");
      nothingElse(rest, "Blur");
      return { name: "Blur", attrs: { radius: literal(radius) } };
    }
    case "sharpen": {
      const { kind: _kind, amount, ...rest } = said;
      nothingElse(rest, "Sharpen");
      return { name: "Sharpen", attrs: { amount: literal(amount) } };
    }
    default:
      throw new Error(`Effects holds no ${JSON.stringify((said satisfies never as { kind?: unknown }).kind)}.`);
  }
}

/** What a recording's sound goes through, each processor as its tag. */
export function voiceMarkup({ eq, deEsser, compressor }: VoiceProcessors): Markup[] {
  if (eq) { const { lowCut: _lowCut, bands, ...rest } = eq; nothingElse(rest, "EQ"); for (const { kind: _kind, frequency: _frequency, gain: _gain, q: _q, ...more } of bands) nothingElse(more, "An EQ band"); }
  if (deEsser) { const { frequency: _frequency, max: _max, ...rest } = deEsser; nothingElse(rest, "DeEsser"); }
  if (compressor) { const { threshold: _threshold, ratio: _ratio, attack: _attack, release: _release, makeup: _makeup, ...rest } = compressor; nothingElse(rest, "Compressor"); }
  const problem = (eq && eqProblem(eq)) ?? (deEsser && deEsserProblem(deEsser)) ?? (compressor && compressorProblem(compressor));
  if (problem) throw new Error(problem);
  const time = (value: number) => text(`${Number((value * 1000).toFixed(4))}ms`);
  return [
    ...(eq ? [{ name: "EQ", children: [], attrs: written({
      lowCut: eq.lowCut !== undefined && literal(eq.lowCut),
      bands: eq.bands.length > 0 && literal(eq.bands.map(({ kind, frequency, gain, q }) => (q === EQ_DEFAULT_Q[kind] ? [kind, frequency, gain] : [kind, frequency, gain, q])))
    }) }] : []),
    ...(deEsser ? [{ name: "DeEsser", children: [], attrs: written({ frequency: literal(deEsser.frequency), max: literal(deEsser.max) }) }] : []),
    ...(compressor ? [{ name: "Compressor", children: [], attrs: written({
      threshold: literal(compressor.threshold), ratio: literal(compressor.ratio), attack: time(compressor.attack), release: time(compressor.release), makeup: unless(compressor.makeup, 0)
    }) }] : [])
  ];
}

/** An element of the source as this module would write it, or nothing for one it does not know. */
function markupOf(element: VmlElement): Markup | undefined {
  const { name } = element;
  if (name === "Effects") return { name, attrs: [], children: childElements(element).flatMap((child) => markupOf(child) ?? []) };
  if (name === "Correction" || EFFECT_TAGS.includes(name)) { const effect = readEffect(element); return effect && effectMarkup(effect); }
  if (name === "Key") return keyMarkup(readColorKey(element));
  if (name === "Mask") { const mask = readMask(element); return mask && maskMarkup(mask); }
  if (ANIMATE_TAGS.includes(name)) { const animation = readAnimation(element); return animation && animationMarkup(animation); }
  if (name === "Keyframe") { const key = readKeyframe(element); return key && keyframeMarkup(key); }
  const processors = readVoiceProcessor(element);
  return processors && voiceMarkup(processors)[0];
}

const childElements = (element: VmlElement) => element.children.filter((node): node is VmlElement => node.kind === "element");
const said = (markup: Markup): string => JSON.stringify([ANIMATE_TAGS.includes(markup.name) ? "Animate" : markup.name, [...markup.attrs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, value]) => [name, renderVmlAttributeValue(value)]), markup.children.map(said)]);
const attributeText = ([name, value]: Markup["attrs"][number]) => `${name}=${renderVmlAttributeValue(value)}`;

/** The markup on its own lines, its first line without `indent`. */
export function renderMarkup({ name, attrs, children }: Markup, indent: string): string {
  const opening = [`<${name}`, ...attrs.map(attributeText)].join(" ");
  if (children.length === 0) return `${opening} />`;
  return `${opening}>${children.map((child) => `\n${indent}  ${renderMarkup(child, `${indent}  `)}`).join("")}\n${indent}</${name}>`;
}

/** The edits that make an element's children come to `groups`, in that order. What already says so keeps its text, and children of no group stay. */
export function childEdits(source: string, element: VmlElement, groups: readonly MarkupGroup[]): TextEdit[] {
  const indent = indentAt(source, element.range.start.offset);
  const { start, end } = { start: element.range.start.offset, end: element.range.end.offset };
  if (element.selfClosing) {
    const added = groups.flatMap((group) => group.next);
    if (added.length === 0) return [];
    const opening = source.slice(start, end).replace(/\s*\/>$/, "");
    return [{ start, end, text: `${opening}>${added.map((child) => `\n${indent}  ${renderMarkup(child, `${indent}  `)}`).join("")}\n${indent}</${element.name}>` }];
  }
  const children = childElements(element);
  const planned = groups.map((group) => {
    const old = children.filter((child) => group.names.includes(child.name)).map((child) => { const markup = markupOf(child); return { child, markup, said: markup && said(markup) }; });
    const matches = align(old, group.next);
    return { group, old, matches, kept: new Set(matches) };
  });
  const removed = planned.flatMap(({ old, kept }) => old.filter((_, index) => !kept.has(index)).map(({ child }) => child));
  const edits = removed.map((child) => removal(source, child));
  // What is added goes beside a child that stays: a place inside what is taken out would be taken out with it.
  const all = children.filter((child) => !removed.includes(child));
  planned.forEach(({ group, old, matches, kept }, place) => {
    const inner = old[0] ? indentAt(source, old[0].child.range.start.offset) : `${indent}  `;
    let after: VmlElement | undefined;
    let added: string[] = [];
    const insert = (before: VmlElement | undefined) => {
      if (added.length === 0) return;
      const lines = added;
      added = [];
      if (after) { const at = after.range.end.offset; edits.push({ start: at, end: at, text: lines.map((line) => `\n${inner}${line}`).join("") }); return; }
      const later = before ?? all.find((child) => groups.slice(place + 1).some((candidate) => candidate.names.includes(child.name)));
      if (later) { const at = later.range.start.offset; edits.push({ start: at, end: at, text: lines.map((line) => `${line}\n${inner}`).join("") }); return; }
      const last = all.at(-1);
      if (last) { const at = last.range.end.offset; edits.push({ start: at, end: at, text: lines.map((line) => `\n${inner}${line}`).join("") }); return; }
      const close = source.lastIndexOf(`</${element.name}`, end), lineStart = source.lastIndexOf("\n", close - 1) + 1;
      // A closing tag on its own line takes the new child on the lines above it.
      if (/^[ \t]*$/.test(source.slice(lineStart, close)) && lineStart > start) edits.push({ start: lineStart, end: lineStart, text: lines.map((line) => `${inner}${line}\n`).join("") });
      else edits.push({ start: close, end: close, text: `${lines.map((line) => `\n${inner}${line}`).join("")}\n${indent}` });
    };
    group.next.forEach((next, index) => {
      const match = matches[index];
      const current = match === undefined ? undefined : old[match];
      if (!current) {
        // A child that moved comes along as it was written.
        const moved = old.find((candidate, at) => !kept.has(at) && candidate.said === said(next));
        added.push(moved ? source.slice(moved.child.range.start.offset, moved.child.range.end.offset) : renderMarkup(next, inner));
        return;
      }
      insert(current.child);
      after = current.child;
      if (current.said !== said(next)) edits.push({ start: current.child.range.start.offset, end: current.child.range.end.offset, text: rewrite(source, current.child, current.markup, next) });
    });
    insert(undefined);
  });
  return edits;
}

/** A track of one key with the key's attributes as its own. */
const withKey = ({ name, attrs, children }: Markup): Markup => ({ name, attrs: [...attrs, ...children.flatMap((key) => key.attrs)], children: [] });

/** Where an element's attributes end, or its name where it has none. */
const attributesEnd = ({ attrs, range, name }: VmlElement) => attrs.at(-1)?.range.end.offset ?? range.start.offset + name.length + 1;

/** Whether an element has something between its children that an edit of them must leave: a comment, which is no node of its own, or text. */
export function holdsNotes(source: string, element: VmlElement): boolean {
  if (element.selfClosing) return false;
  let from = source.indexOf(">", attributesEnd(element)) + 1;
  for (const { range } of childElements(element)) {
    if (source.slice(from, range.start.offset).trim() !== "") return true;
    from = range.end.offset;
  }
  return source.slice(from, source.lastIndexOf(`</${element.name}`, element.range.end.offset)).trim() !== "";
}

/** `element`'s text once it says `next`: only the attributes and children that differ are written again. */
function rewrite(source: string, element: VmlElement, current: Markup | undefined, next: Markup): string {
  const { start, end } = { start: element.range.start.offset, end: element.range.end.offset };
  const children = childElements(element), groups = CHILD_GROUPS[element.name] ?? [];
  if (!current) return renderMarkup(next, indentAt(source, start));
  // A one-line `<Animate at value>` holds its key itself, and goes on doing so for as long as it has the one.
  if (current.children.length > 0 && children.length === 0) {
    const [key, ...more] = next.children;
    current = withKey(current);
    if (key && more.length === 0) next = withKey(next);
  }
  const wanted = new Map(next.attrs), had = new Map(current.attrs);
  const edits: TextEdit[] = element.attrs.flatMap((attribute): TextEdit[] => {
    const value = wanted.get(attribute.name), old = had.get(attribute.name);
    wanted.delete(attribute.name);
    if (value === undefined && old === undefined) return [];
    if (value !== undefined && old !== undefined && renderVmlAttributeValue(value) === renderVmlAttributeValue(old)) return [];
    let from = attribute.range.start.offset;
    if (value !== undefined) return [{ start: from, end: attribute.range.end.offset, text: attributeText([attribute.name, value]) }];
    while (/\s/.test(source[from - 1] ?? "")) from -= 1;
    return [{ start: from, end: attribute.range.end.offset, text: "" }];
  });
  const attrsEnd = attributesEnd(element);
  if (wanted.size > 0) edits.push({ start: attrsEnd, end: attrsEnd, text: [...wanted].map((attribute) => ` ${attributeText(attribute)}`).join("") });
  const grouped = groups.map((names) => ({ names, next: next.children.filter((child) => names.includes(child.name)) }));
  if (element.selfClosing && next.children.length > 0) {
    const opening = applyEdits(source, start, attrsEnd, edits), indent = indentAt(source, start);
    return `${opening}>${next.children.map((child) => `\n${indent}  ${renderMarkup(child, `${indent}  `)}`).join("")}\n${indent}</${element.name}>`;
  }
  if (!element.selfClosing && next.children.length === 0 && children.length > 0 && !holdsNotes(source, element)) return `${applyEdits(source, start, attrsEnd, edits)} />`;
  return applyEdits(source, start, end, element.selfClosing ? edits : [...edits, ...childEdits(source, element, grouped)]);
}

/** Which old child each new one is: the longest run that already says the same, then those of one tag between them, in order. */
function align(old: readonly { markup: Markup | undefined; said: string | undefined }[], next: readonly Markup[]): (number | undefined)[] {
  const texts = next.map(said);
  const lengths = Array.from({ length: old.length + 1 }, () => new Array<number>(next.length + 1).fill(0));
  const at = (row: number, column: number) => lengths[row]?.[column] ?? 0;
  for (let row = old.length - 1; row >= 0; row -= 1) {
    for (let column = next.length - 1; column >= 0; column -= 1) {
      const line = lengths[row];
      if (line) line[column] = old[row]?.said === texts[column] ? at(row + 1, column + 1) + 1 : Math.max(at(row + 1, column), at(row, column + 1));
    }
  }
  const matches = new Array<number | undefined>(next.length).fill(undefined);
  for (let row = 0, column = 0; row < old.length && column < next.length;) {
    if (old[row]?.said === texts[column]) matches[column++] = row++;
    else if (at(row + 1, column) >= at(row, column + 1)) row += 1;
    else column += 1;
  }
  let floor = -1;
  next.forEach((markup, column) => {
    const match = matches[column];
    if (match !== undefined) { floor = match; return; }
    const ceiling = matches.slice(column).find((row) => row !== undefined) ?? old.length;
    const found = old.findIndex((candidate, row) => row > floor && row < ceiling && candidate.markup?.name === markup.name && !texts.includes(candidate.said ?? ""));
    if (found >= 0) { matches[column] = found; floor = found; }
  });
  return matches;
}

/** Takes an element out with the line it leaves empty. */
function removal(source: string, { range }: VmlElement): TextEdit {
  const lineStart = source.lastIndexOf("\n", range.start.offset - 1) + 1;
  const rest = /^[ \t]*(\n|$)/.exec(source.slice(range.end.offset));
  if (rest && /^[ \t]*$/.test(source.slice(lineStart, range.start.offset))) return { start: lineStart, end: range.end.offset + rest[0].length, text: "" };
  return { start: range.start.offset, end: range.end.offset, text: "" };
}

function applyEdits(source: string, start: number, end: number, edits: readonly TextEdit[]): string {
  let cursor = start, result = "";
  // An insert goes ahead of what is replaced at the same place.
  for (const edit of [...edits].sort((a, b) => a.start - b.start || a.end - b.end)) {
    result += source.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  return result + source.slice(cursor, end);
}

function indentAt(source: string, offset: number): string {
  return /^[ \t]*/.exec(source.slice(source.lastIndexOf("\n", offset - 1) + 1, offset))?.[0] ?? "";
}

/** An `<Effects>` chain as its markup, its lines after the first indented to follow `indent`. */
export function effectsSource(effects: readonly GradeEffect[], indent = ""): string {
  return renderMarkup({ name: "Effects", attrs: [], children: effects.map(effectMarkup) }, indent);
}
