import { renderVmlAttributeValue } from "../formatter.js";
import { mediaKind } from "../media-kind.js";
import { componentTag, SEQUENCES, slug } from "../sequence-files.js";
import { PremiereImportError, type PremiereDocument } from "./document.js";
import { describeReference, tally } from "./digest.js";
import type { AudioRole, ReferenceAnnotations, ReferenceAsset, ReferenceManifest, ReferenceMoment, ReferenceSequence, ReferenceShot, ReferenceSound, ResolvedMedia } from "./manifest.js";
import { clock, readTimeline, speech, trackLabel as label, type PremiereItem, type PremiereTimed, type PremiereTimeline, type PremiereTrack, type PremiereUnsupported } from "./timeline.js";

export interface ReferenceOptions {
  /** The project file's name, for the reference's own description of where it came from. */
  project: string;
  resolveMedia(source: { path: string; relativePath: string | undefined }): ResolvedMedia;
  annotations?: ReferenceAnnotations | undefined;
}

export interface PremiereReference {
  /** Relative path → contents. */
  files: Map<string, string>;
  unsupported: PremiereUnsupported[];
}

/**
 * A finished Premiere edit as VML an agent can read: the sequence and every sequence its
 * storyline is cut from, the words spoken in it when the project holds them, and a digest.
 * It records the edit as it was made — a reference, never a project to compile and render.
 */
export function buildReference(document: PremiereDocument, uid: string, options: ReferenceOptions): PremiereReference {
  const writer = new ReferenceWriter(document, options);
  const root = writer.write(writer.timeline(uid), ROOT);
  const spoken = speech(root.timeline);

  const files = new Map<string, string>();
  for (const [file, lines] of writer.documents) files.set(file, `${lines.join("\n")}\n`);
  const notes = options.annotations?.notes ?? {};
  files.set("assets.vml", `${writer.assets.map((asset) => element("Asset", { id: asset.id, file: asset.file, note: notes[asset.id] })).join("\n")}\n`);
  if (spoken.length > 0) files.set("transcript.vmlt", transcript(spoken));

  const unsupported = writer.sequences.flatMap((sequence) => sequence.timeline.unsupported);
  const shots = writer.shots();
  files.set(
    "README.md",
    describeReference({ project: options.project, sequences: writer.sequences, assets: writer.assets, spoken, unsupported, textRuns: writer.textRuns, shots, annotations: options.annotations })
  );
  // What a library lists the reference by, and what its footage and sound are for whoever annotates it.
  const manifest: ReferenceManifest = {
    project: options.project,
    sequence: { uid, name: root.timeline.name, duration: ms(root.timeline.duration) / 1000 },
    shots,
    sounds: writer.sounds(),
    moments: writer.moments
  };
  files.set("reference.json", `${JSON.stringify(manifest, null, 2)}\n`);
  return { files, unsupported };
}

// The imported sequence's own file. Its clock is the finished video's.
const ROOT = "reference.vml";
// Motion graphics templates: After Effects projects and graphics placed on the timeline like footage.
const GRAPHIC = /\.(aegraphic|aep|mogrt)$/i;

// A track that is nothing but a long run of text reads as one device, so it gets its own file.
const TEXT_RUN = 24;
// Comps are short. A sequence this long, in seconds, is an edit in its own right.
const COMP_LIMIT = 60;
// Something on screen for longer than this, in seconds, is a layer over the edit (a grade, a
// frame), not a moment of it to describe.
const MOMENT_LIMIT = 60;
// Sound within a frame or so of its picture is not a split edit, in milliseconds.
const SPLIT_EDIT = 50;
// Past this many seconds apart, a clip's sound and picture are two different moments of the source.
const SLIP_LIMIT = 0.5;

type Anchor = { on: string; offset: string | undefined } | undefined;

/** How many milliseconds a clip's sound starts before its picture and ends after it. */
interface Sound {
  lead: number;
  trail: number;
}

interface Module {
  tag: string;
  file: string;
  timeline: PremiereTimeline;
}

/** What a sequence's items are written against. */
interface Scope {
  file: string;
  timeline: PremiereTimeline;
  imports: Map<string, string>;
  /** Items whose picture and sound are one clip, with how far the sound runs past the picture. */
  linked: Map<PremiereItem, Sound>;
  spoken: PremiereTimed[];
}

class ReferenceWriter {
  readonly documents = new Map<string, string[]>();
  readonly sequences: ReferenceSequence[] = [];
  readonly assets: ReferenceAsset[] = [];
  /** The files that hold a long run of text. */
  readonly textRuns: string[] = [];
  private readonly modules = new Map<string, Module>();
  private readonly timelines = new Map<string, PremiereTimeline>();
  private readonly resolved = new Map<string, ResolvedMedia>();
  private readonly ids = new Set<string>();
  /** Every placement of a source file: as picture, or as sound on its own. */
  private readonly uses: Array<{ asset: ReferenceAsset; item: PremiereItem; sound: string | undefined; said: string | undefined; root: boolean }> = [];
  /** In the imported sequence itself, whose clock is the finished video's. */
  readonly moments: ReferenceMoment[] = [];

  constructor(
    private readonly document: PremiereDocument,
    private readonly options: ReferenceOptions
  ) {}

  /** Writes `timeline` to `file`, and every sequence its storyline places beside it. */
  write(timeline: PremiereTimeline, file: string): ReferenceSequence {
    if (timeline.duration === 0) throw new PremiereImportError(`Sequence "${timeline.name}" (${timeline.uid}) is empty.`);
    const enabled = timeline.tracks.filter((track) => !track.muted && track.items.length > 0);
    for (const track of timeline.tracks) {
      if (track.muted && track.items.length > 0) {
        timeline.unsupported.push({ code: "premiere.track.disabled", message: `${label(track)} is switched off in "${timeline.name}", so what it holds (${track.items.length}) is not part of the edit and is left out.` });
      }
    }

    const [base, ...above] = enabled.filter((track) => track.kind === "video");
    const pieces = base ? base.items.map((item) => ({ item, track: base })) : [];
    for (const track of above) {
      for (const item of track.items) {
        if (item.text || item.source.kind === "generator") continue;
        if (pieces.every((piece) => ms(piece.item.end) <= ms(item.start) || ms(piece.item.start) >= ms(item.end))) pieces.push({ item, track });
      }
    }
    pieces.sort((a, b) => a.item.start - b.item.start);
    const onStoryline = new Set(pieces.map((piece) => piece.item));
    const sequence: ReferenceSequence = { file, timeline, storyline: pieces };
    this.sequences.push(sequence);

    const scope: Scope = { file, timeline, imports: new Map(), linked: linkedAudio(enabled, timeline.unsupported), spoken: speech(timeline) };
    const beats = new Map<string, number>();
    const anchor = (time: number): Anchor => {
      const piece = pieces.find((candidate) => ms(candidate.item.start) <= ms(time) && ms(time) < ms(candidate.item.end))?.item;
      if (!piece) {
        beats.set("start", 0);
        return { on: "start", offset: ms(time) === 0 ? undefined : seconds(time) };
      }
      // A placed sequence cannot be anchored to, so a beat marks where it starts.
      const placed = piece.source.kind === "sequence";
      if (placed) beats.set(`at-${piece.id}`, ms(piece.start));
      return { on: placed ? `at-${piece.id}` : `pr-${piece.id}`, offset: ms(time) === ms(piece.start) ? undefined : at(ms(time) - ms(piece.start)) };
    };

    // The storyline is written in whole milliseconds, each piece as long as its stretch of
    // the timeline, so the pieces add up to the sequence's length exactly.
    const storyline: string[] = [];
    let cursor = 0;
    let previous: PremiereItem | undefined;
    for (const { item, track } of pieces) {
      const adjacent = ms(item.start) === cursor;
      if (!adjacent) storyline.push(element("Gap", { duration: at(ms(item.start) - cursor) }));
      const transition = track.transitions.find((candidate) => candidate.outgoing && candidate.incoming && candidate.start < item.start && item.start < candidate.end);
      if (transition) {
        if (transition.name === "Cross Dissolve" && adjacent && previous && dissolves(previous) && dissolves(item)) {
          storyline.push(element("Transition", { kind: "crossfade", duration: at(ms(transition.end) - ms(transition.start)) }));
        } else {
          timeline.unsupported.push({ id: transition.id, code: "premiere.transition", message: `The ${transition.name} at ${clock(transition.start)} is left out: VML only cross-dissolves between two plain storyline clips.` });
        }
      }
      const piece = this.piece(item, scope, track === base ? undefined : label(track));
      storyline.push(piece.line);
      cursor = ms(item.start) + piece.length;
      previous = item;
    }
    // A sequence runs to the end of its last item on any track, so the storyline does too.
    if (ms(timeline.duration) > cursor) storyline.push(element("Gap", { duration: at(ms(timeline.duration) - cursor) }));

    const connected: string[] = [];
    for (const track of enabled) {
      const lines: string[] = [];
      if (track.kind === "audio") {
        for (const item of track.items) {
          if (scope.linked.has(item)) continue;
          if (item.source.kind !== "media") {
            timeline.unsupported.push({ id: item.id, code: "premiere.audio.nested", message: `The sound of "${item.name}" at ${clock(item.start)} on ${label(track)} runs apart from its picture (a split edit) and is left out.` });
            continue;
          }
          const asset = this.asset(item.source);
          this.uses.push({ asset, item, sound: label(track), said: undefined, root: file === ROOT });
          const role = this.options.annotations?.roles?.[asset.id] ?? audioRole(item);
          // VML plays sound at the speed it was recorded, so a retimed sound is placed for as
          // long as it plays in the edit and the retiming is reported.
          if (item.speed !== undefined) {
            timeline.unsupported.push({ id: item.id, code: "premiere.audio.retimed", message: `"${item.name}" at ${clock(item.start)} on ${label(track)} plays at ${speed(item)}x. It is written at normal speed over the same stretch of the edit.` });
          }
          lines.push(`${element("Audio", { id: `pr-${item.id}`, ref: asset.id, role, ...anchor(item.start), range: range({ ...item, speed: undefined }) })}${comment(effects(item))}`);
        }
      } else if (track.items.length >= TEXT_RUN && track.items.every((item) => item.text)) {
        lines.push(this.textRun(track, scope, anchor));
      } else {
        for (const item of track.items) {
          if (!onStoryline.has(item)) lines.push(this.layer(item, scope, anchor(item.start)));
        }
      }
      if (lines.length > 0) connected.push("", `  {/* ${label(track)} */}`, ...lines.map((line) => `  ${line}`));
    }

    this.documents.set(file, [
      `import ${JSON.stringify(relative(file, "assets.vml"))}`,
      ...[...scope.imports].map(([tag, path]) => `import ${tag} from ${JSON.stringify(path)}`),
      "",
      ...(file === ROOT ? [element("Project", { id: slug(timeline.name), name: timeline.name, description: `Editing reference imported from the Premiere project ${this.options.project}. Read README.md first.` }), ""] : []),
      `<Sequence ${attributes({ id: slug(timeline.name), name: timeline.name, ...frame(timeline) })}>`,
      "  <Storyline>",
      ...storyline.map((line) => `    ${line}`),
      "  </Storyline>",
      ...[...beats].sort((a, b) => a[1] - b[1]).map(([id, time]) => `  ${element("Beat", { id, at: at(time) })}`),
      ...connected,
      "</Sequence>"
    ]);
    return sequence;
  }

  /** A sequence of the project, read once however often the edit places it. */
  timeline(uid: string): PremiereTimeline {
    const known = this.timelines.get(uid);
    if (known) return known;
    const timeline = readTimeline(this.document, uid);
    this.timelines.set(uid, timeline);
    return timeline;
  }

  private asset(source: { title: string; path: string; relativePath: string | undefined }): ReferenceAsset {
    // Looked for on disk once per source file, not once per placement of it.
    const key = `${source.path}\n${source.relativePath ?? ""}`;
    const resolved = this.resolved.get(key) ?? this.options.resolveMedia(source);
    this.resolved.set(key, resolved);
    const known = this.assets.find((asset) => asset.title === source.title && asset.file === resolved.file);
    if (known) return known;
    const asset = { id: this.id(slug(source.title.replace(/\.[a-z0-9]+$/i, ""))), title: source.title, ...resolved };
    this.assets.push(asset);
    return asset;
  }

  /** A storyline item, and how much of the timeline it fills, in milliseconds. */
  private piece(item: PremiereItem, scope: Scope, lifted: string | undefined): { line: string; length: number } {
    const span = ms(item.end) - ms(item.start);
    // A sequence on the storyline is how the edit is put together, so it is written out in full.
    if (item.source.kind === "sequence") return this.placed(item, item.source, scope, undefined, lifted);
    return { line: this.layer(item, scope, undefined, lifted), length: span };
  }

  /** The sequence `item` plays, placed as itself and written to its own file. */
  private placed(item: PremiereItem, nested: { uid: string; name: string }, scope: Scope, anchor: Anchor, lifted?: string): { line: string; length: number } {
    const module = this.module(nested.uid, nested.name);
    const id = `pr-${item.id}`;
    const span = ms(item.end) - ms(item.start);
    const notes = [...(lifted ? [lifted] : []), ...effects(item), ...quoted(said(scope.spoken, item))];
    const child = module.timeline;
    const shared = child.fps.num === scope.timeline.fps.num && child.fps.den === scope.timeline.fps.den && child.width === scope.timeline.width && child.height === scope.timeline.height;
    // Premiere lets a placed sequence be trimmed past its last frame, where nothing plays.
    const start = ms(item.sourceIn);
    const end = Math.min(start + Math.round(span * (item.speed ?? 1)), ms(child.duration));
    if (!shared || end <= start) {
      // VML places a sequence only inside one of its own frame rate and size.
      const note = `Sequence “${child.name}” (${module.file}), ${frame(child).fps} fps ${frame(child).size}, from ${at(start)} to ${at(Math.max(end, start))}`;
      return { line: `${element("Component", { id, name: slug(child.name), duration: at(span), ...anchor, note })}${comment(notes)}`, length: span };
    }
    scope.imports.set(module.tag, relative(scope.file, module.file));
    return { line: `${element(module.tag, { id, range: `${at(start)}..${at(end)}`, speed: speed(item), ...anchor })}${comment(notes)}`, length: Math.round((end - start) / (item.speed ?? 1)) };
  }

  /** An item as a line of VML: on the storyline when `anchor` is undefined, else connected to it. */
  private layer(item: PremiereItem, scope: Scope, anchor: Anchor, lifted?: string): string {
    const id = `pr-${item.id}`;
    const duration = at(ms(item.end) - ms(item.start));
    // A storyline piece that came from a higher track says which.
    const notes = [...(lifted ? [lifted] : []), ...effects(item)];

    if (item.text) {
      const typography = item.text.font ? element("Typography", { font: item.text.font }) : "";
      return `<Text ${attributes({ id, duration, ...anchor })}>${typography}${escapeText(item.text.lines.join(" / "))}</Text>${comment(notes)}`;
    }
    if (item.source.kind === "generator") {
      const name = item.source.adjustmentLayer ? "adjustment-layer" : slug(item.source.title);
      this.moment(id, item, scope);
      return element("Component", { id, name, duration, ...anchor, note: [item.source.adjustmentLayer ? "Adjustment layer" : item.source.title, ...notes, ...this.onScreen(id)].join(". ") });
    }
    if (item.source.kind === "sequence") {
      // A short sequence laid over the storyline is a comp (an animation, a graphic): it is
      // described, not rebuilt. A long one is footage cut in its own timeline, so it is placed.
      const comp = this.timeline(item.source.uid);
      if (comp.duration >= COMP_LIMIT) return this.placed(item, item.source, scope, anchor).line;
      this.moment(id, item, scope);
      return element("Component", { id, name: slug(item.source.name), duration, ...anchor, note: [describeComp(comp, item), ...this.onScreen(id)].join(". ") });
    }

    const asset = this.asset(item.source);
    const words = said(scope.spoken, item);
    this.uses.push({ asset, item, sound: undefined, said: words, root: scope.file === ROOT });
    if (mediaKind(item.source.title) === "image") return `${element("Image", { id, ref: asset.id, duration, ...anchor })}${comment(notes)}`;
    // A storyline clip plays its own sound unless told not to; a connected one stays silent
    // unless told to play.
    const sound = scope.linked.get(item);
    const audio = anchor ? (sound ? "on" : undefined) : sound ? undefined : "off";
    // Sound that starts before its picture or runs on after it is a J or an L cut.
    const split = sound ? [...(sound.lead >= SPLIT_EDIT ? [`jcut-${sound.lead / 1000}`] : []), ...(sound.trail >= SPLIT_EDIT ? [`lcut-${sound.trail / 1000}`] : [])] : [];
    return `${element("Clip", { id, ref: asset.id, range: range(item), speed: speed(item), ...anchor, audio, class: split.join(" ") || undefined })}${comment([...notes, ...quoted(words)])}`;
  }

  /** A long run of text on one track, as its own sequence placed once. */
  private textRun(track: PremiereTrack, scope: Scope, anchor: (time: number) => Anchor): string {
    const first = track.items[0];
    const last = track.items.at(-1);
    if (!first || !last) return "";
    const name = this.id(`${slug(scope.timeline.name)}-text-${label(track).toLowerCase()}`);
    const file = `${SEQUENCES}/${name}.vml`;
    this.textRuns.push(file);
    const inner: Scope = { ...scope, file, imports: new Map(), linked: new Map(), spoken: [] };
    this.documents.set(file, [
      `<Sequence ${attributes({ id: name, name: `${scope.timeline.name}: text on ${label(track)}`, ...frame(scope.timeline) })}>`,
      "  <Storyline>",
      `    ${element("Gap", { duration: at(ms(last.end) - ms(first.start)) })}`,
      "  </Storyline>",
      `  ${element("Beat", { id: "start", at: "0s" })}`,
      ...track.items.map((item) => `  ${this.layer(item, inner, { on: "start", offset: ms(item.start) === ms(first.start) ? undefined : at(ms(item.start) - ms(first.start)) })}`),
      "</Sequence>"
    ]);
    scope.imports.set(componentTag(name), relative(scope.file, file));
    return element(componentTag(name), { id: name, ...anchor(first.start) });
  }

  private module(uid: string, name: string): Module {
    const known = this.modules.get(uid);
    if (known) return known;
    const base = this.id(slug(name));
    const module = { tag: componentTag(base), file: `${SEQUENCES}/${base}.vml`, timeline: this.timeline(uid) };
    // Registered before it is written: a sequence that places itself must not recurse.
    this.modules.set(uid, module);
    this.write(module.timeline, module.file);
    return module;
  }

  shots(): ReferenceShot[] {
    // Footage on a higher track of the imported sequence hides what is under it. Text, effect
    // layers and graphics templates are laid over the picture and leave it showing.
    const layers = this.sequences[0]?.timeline.tracks.filter((track) => track.kind === "video" && !track.muted) ?? [];
    const pictures = layers.map((track) => track.items.filter((item) => !item.text && item.source.kind !== "generator" && !(item.source.kind === "media" && GRAPHIC.test(item.source.title))));
    const showing = (item: PremiereItem) => uncovered(span(item), pictures.slice(layers.findIndex((track) => track.items.includes(item)) + 1).flat().map(span));

    return this.assets.flatMap((asset) => {
      const [longest] = this.uses.filter((use) => use.asset === asset && use.sound === undefined).sort((a, b) => b.item.end - b.item.start - (a.item.end - a.item.start));
      if (!longest) return [];
      const shot = { id: asset.id, name: asset.title, file: asset.file, found: asset.found, ...(longest.said ? { said: longest.said } : {}) };
      const graphic = GRAPHIC.test(asset.title);
      if (asset.found && !graphic) {
        const middle = longest.item.sourceIn + ((longest.item.end - longest.item.start) * (longest.item.speed ?? 1)) / 2;
        return { ...shot, frame: mediaKind(asset.title) === "image" ? 0 : ms(middle) / 1000 };
      }
      const [seen] = this.uses
        .filter((use) => use.asset === asset && use.sound === undefined && use.root)
        .flatMap((use) => showing(use.item))
        .sort((a, b) => b.to - b.from - (a.to - a.from));
      return seen ? { ...shot, watch: { ...seen, subject: graphic ? ("screen" as const) : ("shot" as const) } } : shot;
    });
  }

  sounds(): ReferenceSound[] {
    return this.assets.flatMap((asset) => {
      const placed = this.uses.filter((use) => use.asset === asset && use.sound !== undefined);
      const [first] = placed;
      if (!first?.sound) return [];
      const longest = Math.max(...placed.map((use) => use.item.end - use.item.start));
      return { id: asset.id, name: asset.title, placements: placed.length, longestSeconds: ms(longest) / 1000, track: first.sound };
    });
  }

  /** Records an item of the imported sequence the project cannot describe, for whoever watches the video. */
  private moment(id: string, item: PremiereItem, scope: Scope): void {
    if (scope.file === ROOT && item.end - item.start <= MOMENT_LIMIT) this.moments.push({ id, ...span(item) });
  }

  /** What is on screen during an item, when the published video has been watched. */
  private onScreen(id: string): string[] {
    const found = this.options.annotations?.items?.[id];
    return found ? [`On screen: ${found}`] : [];
  }

  private id(base: string): string {
    let id = base;
    for (let count = 2; this.ids.has(id); count += 1) id = `${base}-${count}`;
    this.ids.add(id);
    return id;
  }
}

/** What a comp is, in a sentence: what it holds, not how to rebuild it. */
function describeComp(comp: PremiereTimeline, item: PremiereItem): string {
  const items = comp.tracks.filter((track) => track.kind === "video" && !track.muted).flatMap((track) => track.items);
  const sources = tally(items.map((inner) => (inner.source.kind === "generator" && inner.source.adjustmentLayer ? "Adjustment layer" : inner.name)));
  const fx = tally(items.flatMap((inner) => inner.effects.map((effect) => effect.name)));
  const words = items.flatMap((inner) => inner.text?.lines ?? []);
  return [
    `Comp “${comp.name}”: ${seconds(comp.duration)}, ${items.length} items`,
    sources.length > 0 ? `Holds ${sources.join(", ")}` : undefined,
    words.length > 0 ? `Text: ${words.map((word) => `“${word}”`).join(", ")}` : undefined,
    fx.length > 0 ? `Effects: ${fx.join(", ")}` : undefined,
    ms(item.sourceIn) > 0 ? `Played from ${seconds(item.sourceIn)}` : undefined,
    ...effects(item)
  ]
    .filter((part) => part !== undefined)
    .join(". ");
}

/**
 * Audio items that are a video item's own sound: the same source over the same stretch of
 * the timeline, in sync or slipped by a few frames. They are folded into that item instead of
 * standing as a second one.
 */
function linkedAudio(tracks: PremiereTrack[], unsupported: PremiereUnsupported[]): Map<PremiereItem, Sound> {
  const source = (item: PremiereItem) => (item.source.kind === "sequence" ? item.source.uid : item.source.kind === "media" ? item.source.path : undefined);
  // How far the source runs ahead of the timeline: equal for picture and sound when in sync.
  const sync = (item: PremiereItem) => item.sourceIn - item.start;
  const pictures = tracks.filter((track) => track.kind === "video").flatMap((track) => track.items);
  const linked = new Map<PremiereItem, Sound>();
  const slipped = new Map<string, { slip: number; count: number }>();
  for (const sound of tracks.filter((track) => track.kind === "audio").flatMap((track) => track.items)) {
    const overlap = (picture: PremiereItem) => Math.min(picture.end, sound.end) - Math.max(picture.start, sound.start);
    const [picture] = pictures
      .filter((candidate) => source(candidate) !== undefined && source(candidate) === source(sound) && candidate.speed === sound.speed && Math.abs(sync(candidate) - sync(sound)) < SLIP_LIMIT && overlap(candidate) > 0)
      .sort((a, b) => overlap(b) - overlap(a));
    if (!picture) continue;
    const known = linked.get(picture);
    const split = { lead: Math.max(known?.lead ?? 0, ms(picture.start) - ms(sound.start)), trail: Math.max(known?.trail ?? 0, ms(sound.end) - ms(picture.end)) };
    linked.set(picture, split).set(sound, split);
    const slip = ms(sync(picture) - sync(sound));
    if (Math.abs(slip) >= SPLIT_EDIT) slipped.set(picture.name, { slip, count: (slipped.get(picture.name)?.count ?? 0) + 1 });
  }
  for (const [name, { slip, count }] of slipped) {
    unsupported.push({ code: "premiere.audio.slip", message: `The sound of "${name}" runs ${at(Math.abs(slip))} ${slip > 0 ? "behind" : "ahead of"} its picture on ${count} ${count === 1 ? "clip" : "clips"}; the slip is not carried over.` });
  }
  return linked;
}

/**
 * VML asks every audio item for a role and Premiere records none, so this reads it off the
 * item: sound cut from footage is a voice continuing under other pictures, a long stretch of
 * an audio file is music, a short one an effect.
 */
function audioRole(item: PremiereItem): AudioRole {
  if (item.source.kind === "media" && item.source.hasVideo) return "voiceover";
  return item.end - item.start >= 20 ? "music" : "sfx";
}

/** Whether VML can cross-dissolve into or out of this storyline item. */
function dissolves(item: PremiereItem): boolean {
  return item.source.kind === "media" && item.speed === undefined && mediaKind(item.source.title) === "video";
}

function effects(item: PremiereItem): string[] {
  return tally(
    item.effects.map((effect) => {
      // "Opacity 0", not "Opacity Opacity 0": a setting named after its effect already names it.
      const named = effect.settings.some((setting) => setting.startsWith(effect.name));
      return [...(named ? [] : [effect.name]), ...effect.settings, ...(effect.animated ? ["keyframed"] : [])].join(" ");
    })
  );
}

/** What is said while an item is on screen, shortened to its opening words. */
function said(spoken: PremiereTimed[], item: PremiereItem): string | undefined {
  const words = spoken
    .filter((word) => (word.start + word.end) / 2 >= item.start && (word.start + word.end) / 2 < item.end)
    .flatMap((word) => word.text.split(/\s+/));
  return words.length === 0 ? undefined : `${words.slice(0, 14).join(" ")}${words.length > 14 ? " …" : ""}`;
}

function quoted(words: string | undefined): string[] {
  return words === undefined ? [] : [`"${words}"`];
}

function transcript(spoken: PremiereTimed[]): string {
  const sentences: PremiereTimed[][] = [];
  let open: PremiereTimed[] = [];
  for (const word of spoken) {
    open.push(word);
    if (/[.?!]["')\]]?$/.test(word.text) || open.length >= 60) {
      sentences.push(open);
      open = [];
    }
  }
  if (open.length > 0) sentences.push(open);
  return `${sentences
    .flatMap((words, index) => {
      const first = words[0];
      const last = words.at(-1);
      if (!first || !last) return [];
      return [`<Segment id="s${String(index + 1).padStart(3, "0")}" range="${seconds(first.start)}..${seconds(last.end)}">`, escapeText(words.map((word) => word.text).join(" ")), "</Segment>"].join("\n");
    })
    .join("\n\n")}\n`;
}

/** The stretch of its source an item plays: as long as the item is on the timeline, times its speed. */
function range(item: PremiereItem): string {
  const start = ms(item.sourceIn);
  return `${at(start)}..${at(start + Math.max(1, Math.round((ms(item.end) - ms(item.start)) * (item.speed ?? 1))))}`;
}

/** The stretches of `whole` that none of `covers` overlaps. */
export function uncovered(whole: { from: number; to: number }, covers: Array<{ from: number; to: number }>): Array<{ from: number; to: number }> {
  const stretches: Array<{ from: number; to: number }> = [];
  let from = whole.from;
  for (const cover of covers.filter((cover) => cover.to > whole.from && cover.from < whole.to).sort((a, b) => a.from - b.from)) {
    if (cover.from > from) stretches.push({ from, to: cover.from });
    from = Math.max(from, cover.to);
  }
  if (whole.to > from) stretches.push({ from, to: whole.to });
  return stretches;
}

/** Where an item sits on its sequence's clock, in seconds. */
function span(item: PremiereItem): { from: number; to: number } {
  return { from: ms(item.start) / 1000, to: ms(item.end) / 1000 };
}

function speed(item: PremiereItem): string | undefined {
  return item.speed === undefined ? undefined : String(Math.round(item.speed * 1000) / 1000);
}

function frame(timeline: PremiereTimeline): { fps: string; size: string } {
  const { fps, width, height } = timeline;
  return { fps: fps.den === 1 ? String(fps.num) : `${fps.num}/${fps.den}`, size: `${width}x${height}` };
}

// Times are written to the millisecond. The project's exact ticks stay in the project.
function ms(time: number): number {
  return Math.round(time * 1000);
}

function at(milliseconds: number): string {
  return `${milliseconds / 1000}s`;
}

function seconds(time: number): string {
  return at(ms(time));
}

function element(name: string, attrs: Record<string, string | undefined>): string {
  return `<${name} ${attributes(attrs)} />`;
}

function attributes(attrs: Record<string, string | undefined>): string {
  return (
    Object.entries(attrs)
      .flatMap(([name, value]) => (value === undefined ? [] : `${name}=${renderVmlAttributeValue({ kind: "string", value })}`))
      .join(" ")
  );
}

function comment(parts: string[]): string {
  return parts.length > 0 ? ` {/* ${parts.join(" · ").replaceAll("*/", "* /")} */}` : "";
}

// `.vml` and `.vmlt` text is parsed as JSX. Mirrors escapeJsxText in the editor's transcribe
// package (apps/editor/packages/transcribe/src/vmlt.ts).
function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\{/g, "&#123;").replace(/\}/g, "&#125;");
}

function relative(from: string, to: string): string {
  return from.includes("/") ? `../${to}` : `./${to}`;
}
