import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { defaultAudioBus } from "./audio-defaults.js";
import { mediaKind } from "./media-kind.js";
import { captionPaging, chunkCaptions, showsCaptions } from "./captions.js";
import { add, cmp, durationOf, frameTime, mul, rational, sub, toFrames, toNumber } from "./rational.js";
import { nativeCapabilities, unsupportedEffects } from "./capabilities.js";
import { timeMapBounds, timeMapRate } from "./time-map.js";
import type { AssetFacts, AudioMix, MediaRegions, Rational, TimeRange, Caption, CaptionsDeclaration, CompiledPlan, CompiledSequence, PlanOperation, RenderRect, VideoProfile, VisualIntent } from "./types.js";

export type NativeExportTarget = "fcpxml" | "premiere-xml" | "premiere-project";

export interface NativeExportOptions {
  sequenceId?: string;
  projectName?: string;
  assetSrc?: Record<string, string>;
  mediaRoot?: string;
  assetFacts?: Record<string, AssetFacts>;
}

export interface TextExportResult {
  content: string;
  fileName: string;
  unsupported: string[];
}

export interface BinaryExportResult {
  content: Uint8Array;
  fileName: string;
  unsupported: string[];
}

type NativeKind = "clip" | "gap" | "title" | "caption" | "audio";

interface NativeSource {
  assetId: string;
  file: string;
  frameRate?: Rational;
  duration?: Rational;
}

interface NativeItem {
  id: string;
  kind: NativeKind;
  parentId?: string;
  lane: number;
  startFrames: number;
  durationFrames: number;
  sourceInFrames: number;
  source?: NativeSource;
  text?: string;
  sourceMissing?: boolean;
  /** Footage whose own sound is off (B-roll by default, or a synced clip's camera): exported picture-only. */
  silent?: boolean;
  /** A synced clip's recording: the picture item it plays with, and the second of the recording its first frame reads. */
  sync?: { picture: string; sourceIn: Rational };
  media?: MediaRegions;
  sourceRange?: TimeRange;
  mix?: AudioMix;
  contain?: boolean;
  scale?: number;
  opacity?: number;
  audioPlacement?: { start: Rational; duration: Rational };
}

/** A synced clip's camera picture, as native export places its recording against it. */
interface SyncedPicture {
  id: string;
  offset: Rational;
  startFrames: number;
  /** The camera second the exporter writes on the picture's first frame. */
  sourceIn: Rational;
}

interface NativeTimeline {
  profile: VideoProfile;
  projectName: string;
  sequenceId: string;
  durationFrames: number;
  items: NativeItem[];
  unsupported: string[];
}

export function exportFcpXml(plan: CompiledPlan, options: NativeExportOptions = {}): TextExportResult {
  const timeline = toNativeTimeline(plan, options);
  const media = mediaResolver(options);
  const unsupported = [...timeline.unsupported];
  const assets = new Map<string, { id: string; name: string; src: string; source: NativeSource }>();

  function assetRef(source: NativeSource): string {
    const existing = assets.get(source.assetId);
    if (existing) {
      return existing.id;
    }

    const resolved = media(source);
    const id = `a${assets.size + 1}`;
    // Final Cut requires every asset to name its media. A source with no resolvable path keeps
    // its authored path, so the clip imports as offline media the editor can relink.
    assets.set(source.assetId, { id, name: source.assetId, src: fcpMediaSrc(resolved ?? source.file), source });
    if (!resolved) {
      unsupported.push(`${source.assetId} has no media path.`);
    }
    return id;
  }

  const byParent = childrenByParent(timeline.items);
  const roots = timeline.items.filter((item) => !item.parentId).sort(compareNativeItems);
  const spine = roots.map((item) => renderFcpItem(item, byParent, assetRef, timeline.profile, unsupported)).join("\n");
  // Whatever the plan plays that the file does not hold is reported, never lost silently.
  const written = new Set([...spine.matchAll(/ name="([^"]*)"/g)].map((match) => match[1]));
  for (const item of timeline.items) {
    if (written.has(escapeXml(item.id)) || unsupported.some((message) => message.includes(item.id))) continue;
    unsupported.push(`${item.id} hangs on something Final Cut export cannot connect it to; it was left out.`);
  }
  const sourceResources = [...assets.values()].map(asset => {
    const facts = options.assetFacts?.[asset.source.assetId];
    const video = facts?.videoStreams?.find(stream => stream.default) ?? facts?.videoStreams?.[0];
    const audio = facts?.audioStreams?.find(stream => stream.default) ?? facts?.audioStreams?.[0];
    const hasVideo = facts?.hasVideo ?? mediaKind(asset.source.file) !== "audio";
    const hasAudio = facts?.hasAudio ?? timeline.items.some(item => item.source?.assetId === asset.source.assetId && item.media?.audio);
    const sourceProfile = {
      frameRate: asset.source.frameRate ?? timeline.profile.frameRate,
      width: video?.width ?? facts?.width ?? timeline.profile.width,
      height: video?.height ?? facts?.height ?? timeline.profile.height
    };
    const format = `f${asset.id}`;
    return [
      hasVideo ? fcpFormat(format, sourceProfile) : "",
      `<asset id="${asset.id}" name="${escapeXml(asset.name)}" start="0s"${asset.source.duration ? ` duration="${fcpRationalTime(asset.source.duration)}"` : ""}${hasVideo ? ` format="${format}"` : ""} hasVideo="${hasVideo ? 1 : 0}"${hasVideo ? ` videoSources="1"` : ""} hasAudio="${hasAudio ? 1 : 0}"${hasAudio ? ` audioSources="1" audioChannels="${audio?.channels ?? 2}" audioRate="${audio?.sampleRate ?? 48000}"` : ""}>`,
      `  <media-rep kind="original-media" src="${escapeXml(asset.src)}"/>`, `</asset>`
    ].filter(Boolean).join("\n");
  });
  const resources = [
    fcpFormat("r0", timeline.profile, "1-1-1 (Rec. 709)"),
    ...sourceResources,
    ...(timeline.items.some((item) => item.kind === "title" || item.kind === "caption")
      ? [`<effect id="${FCP_TITLE_EFFECT_ID}" name="Basic Title" uid="${FCP_TITLE_EFFECT_UID}"/>`]
      : [])
  ].join("\n    ");

  const content = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE fcpxml>`,
    `<fcpxml version="1.10">`,
    `  <resources>`,
    `    ${resources}`,
    `  </resources>`,
    `  <library>`,
    `    <event name="VML">`,
    `      <project name="${escapeXml(timeline.projectName)}">`,
    `        <sequence format="r0" duration="${fcpTime(timeline.durationFrames, timeline.profile)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`,
    `          <spine>`,
    indent(spine, 12),
    `          </spine>`,
    `        </sequence>`,
    `      </project>`,
    `    </event>`,
    `  </library>`,
    `</fcpxml>`
  ].join("\n");

  return { content: `${content}\n`, fileName: `${safeName(timeline.projectName)}.fcpxml`, unsupported };
}

export function exportPremiereXml(plan: CompiledPlan, options: NativeExportOptions = {}): TextExportResult {
  const timeline = toNativeTimeline(plan, options, "premiere-xml");
  const media = mediaResolver(options);
  const unsupported = [...timeline.unsupported];
  const entries: PremiereEntry[] = [];
  for (const item of timeline.items.filter(item => item.kind !== "gap").sort(compareNativeItems)) {
    const facts = item.source ? options.assetFacts?.[item.source.assetId] : undefined;
    const picture = item.kind !== "audio" && (facts?.hasVideo ?? (item.source ? mediaKind(item.source.file) !== "audio" : true));
    if (picture) entries.push({ item, mediaType: "video", id: `clipitem-v-${entries.length + 1}`, trackIndex: 0, clipIndex: 0 });
    if (item.media?.audio && !item.silent && facts?.hasAudio !== false) {
      const split = splitSound(item);
      const startFrames = split ? item.startFrames - toFrames(split.lead, timeline.profile) : item.startFrames;
      const endFrames = item.startFrames + item.durationFrames + (split ? toFrames(split.tail, timeline.profile) : 0);
      const sound = split ? { ...item, startFrames, durationFrames: endFrames - startFrames } : item;
      entries.push({ item: sound, mediaType: "audio", id: `clipitem-a-${entries.length + 1}`, trackIndex: 0, clipIndex: 0 });
    }
  }
  const videoTracks = premiereTracks(entries.filter(entry => entry.mediaType === "video"));
  const audioTracks = premiereTracks(entries.filter(entry => entry.mediaType === "audio"));
  const files = new Map<string, string>();

  function renderEntry(entry: PremiereEntry): string {
    const { item, mediaType } = entry;
    const sourcePath = item.source ? media(item.source) : undefined;
    if (item.source && !sourcePath && !unsupported.includes(`${item.source.assetId} has no media path.`)) {
      unsupported.push(`${item.source.assetId} has no media path.`);
    }
    const sourceProfile = sourceClock(item.source, timeline.profile);
    const range = item.media?.[mediaType] ?? item.sourceRange;
    const sourceIn = range ? toFrames(range.start, sourceProfile) : item.sourceInFrames;
    const sourceOut = range ? toFrames(range.end, sourceProfile) : sourceIn + item.durationFrames;
    const sourceDuration = item.source?.duration ? toFrames(item.source.duration, sourceProfile) : Math.max(sourceOut,
      ...timeline.items.filter(candidate => candidate.source?.assetId === item.source?.assetId)
        .flatMap(candidate => {
          const ends = [candidate.media?.video, candidate.media?.audio, candidate.sourceRange]
            .flatMap(range => range ? [toFrames(range.end, sourceProfile)] : []);
          return ends.length ? ends : [candidate.sourceInFrames + candidate.durationFrames];
        }));
    const facts = item.source ? options.assetFacts?.[item.source.assetId] : undefined;
    const video = facts?.videoStreams?.find(stream => stream.default) ?? facts?.videoStreams?.[0];
    const sourceWidth = video?.width ?? facts?.width;
    const sourceHeight = video?.height ?? facts?.height;
    const audio = facts?.audioStreams?.find(stream => stream.default) ?? facts?.audioStreams?.[0];
    if (mediaType === "video" && (item.contain || item.scale !== undefined) && (!sourceWidth || !sourceHeight)) {
      unsupported.push(`${item.id} has no source dimensions; Premiere export cannot preserve its fit or scale.`);
    }
    // A synced clip's camera picture and its recording move together.
    const links = entries.filter(candidate => (candidate.item.sync?.picture ?? candidate.item.id) === (item.sync?.picture ?? item.id)).map(link => [
      `<link><linkclipref>${link.id}</linkclipref><mediatype>${link.mediaType}</mediatype>`,
      `<trackindex>${link.trackIndex}</trackindex><clipindex>${link.clipIndex}</clipindex></link>`
    ].join(""));
    let file = "";
    if (item.source && sourcePath) {
      const existing = files.get(item.source.assetId);
      const id = existing ?? `file-${files.size + 1}`;
      files.set(item.source.assetId, id);
      file = existing ? `<file id="${id}"/>` : [
        `<file id="${id}"><name>${escapeXml(path.basename(sourcePath))}</name>`,
        `<pathurl>${escapeXml(fcpMediaSrc(sourcePath))}</pathurl>`,
        premiereRate(sourceProfile), `<duration>${sourceDuration}</duration><media>`,
        (facts?.hasVideo ?? mediaKind(item.source.file) !== "audio") ? [
          `<video>`, premiereVideoSample({ ...sourceProfile, width: sourceWidth ?? timeline.profile.width, height: sourceHeight ?? timeline.profile.height }), `</video>`
        ].join("\n") : "",
        (facts?.hasAudio ?? timeline.items.some(candidate => candidate.source?.assetId === item.source?.assetId && candidate.media?.audio)) ? `<audio>${premiereAudioSample(audio?.sampleRate ?? 48000)}<channelcount>${audio?.channels ?? 2}</channelcount></audio>` : "",
        `</media></file>`
      ].filter(Boolean).join("\n");
    }
    return [
      `<clipitem id="${entry.id}">`, `<name>${escapeXml(item.id)}</name><enabled>TRUE</enabled>`,
      premiereRate(sourceProfile), `<duration>${Math.max(sourceDuration, sourceOut)}</duration>`,
      `<start>${item.startFrames}</start><end>${item.startFrames + item.durationFrames}</end>`,
      `<in>${sourceIn}</in><out>${sourceOut}</out>`,
      `<sourcetrack><mediatype>${mediaType}</mediatype><trackindex>1</trackindex></sourcetrack>`,
      mediaType === "video" && sourceWidth && sourceHeight ? premiereScale(item, sourceWidth, sourceHeight, timeline.profile) : "",
      mediaType === "audio" ? `<channelcount>${audio?.channels ?? 2}</channelcount>` : "",
      mediaType === "audio" && item.mix ? premiereGain(item.mix.mute ? 0 : item.mix.volume) : "",
      item.text ? `<comments>${escapeXml(item.text)}</comments>` : "", file, ...links,
      `<marker><name>${escapeXml(manifest(item))}</name></marker>`, `</clipitem>`
    ].filter(Boolean).join("\n");
  }
  const renderTracks = (tracks: PremiereEntry[][]) => tracks.map(track => [
    `<track>`, indent(track.map(renderEntry).join("\n"), 2), `</track>`
  ].join("\n")).join("\n");
  const content = [
    `<?xml version="1.0" encoding="UTF-8"?>`, `<!DOCTYPE xmeml>`, `<xmeml version="5">`,
    `  <sequence id="${escapeXml(timeline.sequenceId)}">`, `    <name>${escapeXml(timeline.projectName)}</name>`,
    `    <duration>${timeline.durationFrames}</duration>`, indent(premiereRate(timeline.profile), 4),
    `    <media><video>`,
    `      <format>${premiereVideoSample(timeline.profile)}</format>`,
    indent(renderTracks(videoTracks), 6), `    </video><audio>`,
    `      <format>${premiereAudioSample(48000)}</format>`,
    indent(renderTracks(audioTracks), 6), `    </audio></media>`, `  </sequence>`, `</xmeml>`
  ].join("\n");
  return { content: `${content}\n`, fileName: `${safeName(timeline.projectName)}.xml`, unsupported };
}

/** The frames Premiere counts a source's in and out points in: the source's own, or the sequence's where it has none. */
function sourceClock(source: NativeSource | undefined, profile: VideoProfile): VideoProfile {
  return { ...profile, frameRate: source?.frameRate ?? profile.frameRate };
}

function premiereVideoSample(profile: VideoProfile): string {
  return [
    `<samplecharacteristics>`, premiereRate(profile),
    `<width>${profile.width}</width><height>${profile.height}</height>`,
    `<pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance>`,
    `</samplecharacteristics>`
  ].join("\n");
}

function premiereAudioSample(sampleRate: number): string {
  return `<samplecharacteristics><depth>16</depth><samplerate>${sampleRate}</samplerate></samplecharacteristics>`;
}

function premiereGain(volume: number): string {
  if (volume === 1) return "";
  return [
    `<filter><effect><name>Audio Levels</name><effectid>audiolevels</effectid>`,
    `<effecttype>audio</effecttype><mediatype>audio</mediatype>`,
    `<parameter><parameterid>level</parameterid><name>Level</name><value>${volume}</value></parameter>`,
    `</effect></filter>`
  ].join("\n");
}

// The same Basic Motion scale convention as the web/CLI XMEML exporters. VML's
// default cover fills the output frame while retaining the source aspect ratio.
function premiereScale(item: NativeItem, width: number, height: number, profile: VideoProfile): string {
  const fit = item.contain ? Math.min : Math.max;
  const scale = fit(profile.width / width, profile.height / height) * (item.scale ?? 1) * 100;
  if (scale === 100) return "";
  return [
    `<filter><effect><name>Basic Motion</name><effectid>basic</effectid>`,
    `<effecttype>motion</effecttype><mediatype>video</mediatype>`,
    `<parameter><parameterid>scale</parameterid><name>Scale</name><value>${scale}</value></parameter>`,
    `</effect></filter>`
  ].join("\n");
}

interface PremiereEntry {
  item: NativeItem;
  mediaType: "video" | "audio";
  id: string;
  trackIndex: number;
  clipIndex: number;
}

function premiereTracks(entries: PremiereEntry[]): PremiereEntry[][] {
  const tracks: PremiereEntry[][] = [];
  for (const entry of [...entries].sort((a, b) => a.item.lane - b.item.lane || compareNativeItems(a.item, b.item))) {
    const track = tracks.find(track => track[0]?.item.lane === entry.item.lane && track.every(previous => previous.item.startFrames + previous.item.durationFrames <= entry.item.startFrames));
    if (track) track.push(entry);
    else tracks.push([entry]);
  }
  tracks.forEach((track, index) => track.forEach((entry, clipIndex) => {
    entry.trackIndex = index + 1;
    entry.clipIndex = clipIndex + 1;
  }));
  return tracks;
}

export function exportPremiereProject(plan: CompiledPlan, options: NativeExportOptions = {}): BinaryExportResult {
  const timeline = toNativeTimeline(plan, options, "premiere-project");
  const media = mediaResolver(options);
  const unsupported = [...timeline.unsupported];
  const clips = timeline.items
    .sort(compareNativeItems)
    .map((item) => {
      const sourcePath = item.source ? media(item.source) : undefined;
      if (item.source && !sourcePath) {
        unsupported.push(`${item.source.assetId} has no media path.`);
      }
      const parent = item.parentId ? ` parent="${escapeXml(item.parentId)}"` : "";
      const source = sourcePath ? ` source="${escapeXml(sourcePath)}"` : "";
      const text = item.text ? ` text="${escapeXml(item.text)}"` : "";
      return `<clip ref="${escapeXml(item.id)}"${parent} lane="${item.lane}" kind="${item.kind}" offset="${item.startFrames}" duration="${item.durationFrames}" sourceIn="${item.sourceInFrames}" marker="${escapeXml(manifest(item))}"${source}${text}/>`;
    })
    .join("\n  ");

  const raw = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<premiere version="1" name="${escapeXml(timeline.projectName)}" frameRateNum="${timeline.profile.frameRate.num}" frameRateDen="${timeline.profile.frameRate.den}">`,
    `  ${clips}`,
    `</premiere>`,
    ``
  ].join("\n");

  return { content: gzipSync(raw), fileName: `${safeName(timeline.projectName)}.prproj`, unsupported };
}

function toNativeTimeline(plan: CompiledPlan, options: NativeExportOptions, target: NativeExportTarget = "fcpxml"): NativeTimeline {
  const sequenceId = options.sequenceId ?? plan.root;
  const sequence = sequenceId ? plan.sequences.find((candidate) => candidate.id === sequenceId) : undefined;
  if (!sequence || !sequenceId) {
    throw new Error(`Unknown sequence "${sequenceId ?? ""}".`);
  }

  const unsupported: string[] = [];
  const profile = sequence.profile ?? plan.profile;
  if (sequence.timecodeStart) unsupported.push(`${sequence.id} has a start timecode that native export does not preserve.`);
  const mix = sequence.audioGraph;
  // The compiler routes each ducked clip through a private bus. Report its
  // ducking on the clip, not again as an authored sequence-wide routing loss.
  const hasBusControls = mix?.buses.some(bus => {
    if (bus.mute || bus.gain !== undefined || bus.pan !== undefined || bus.limiter) return true;
    if (!bus.duck) return !!bus.route;
    const owner = sequence.operations.find(op => op.mix?.duck && op.mix.bus === bus.id);
    return !owner?.mix || bus.route !== defaultAudioBus(owner.track, owner.mix.role);
  });
  if (mix && (Object.keys(mix.master).length || mix.channels !== 2 || mix.sampleRate !== 48000 || hasBusControls)) {
    unsupported.push(`${sequence.id} uses audio output/routing controls that native export does not support yet.`);
  }
  const expanded = expandSequence({ ...plan, profile }, sequence, {
    prefix: "",
    baseFrames: 0,
    forcedParentId: undefined,
    laneBase: 0,
    captions: sequence.captions,
    target,
    unsupported
  });
  if (target === "fcpxml") connectFcpAudio(expanded, profile, unsupported);
  // Final Cut connects every connected item to a spine item; Premiere's tracks need no parent.
  const items = target === "premiere-xml" ? expanded : attachToLaidOutSubcomps(expanded, unsupported);

  return {
    profile,
    projectName: options.projectName ?? sequence.id,
    sequenceId: sequence.id,
    durationFrames: toFrames(sequence.duration, profile),
    items,
    unsupported
  };
}

interface ExpandContext {
  target: NativeExportTarget;
  prefix: string;
  baseFrames: number;
  forcedParentId: string | undefined;
  laneBase: number;
  /** Caption presentation declared on the exported sequence; nested sequences follow it. */
  captions: CaptionsDeclaration | undefined;
  unsupported: string[];
}

function expandSequence(plan: CompiledPlan, sequence: CompiledSequence, context: ExpandContext): NativeItem[] {
  return sequence.operations.flatMap((operation) => expandOperation(plan, operation, context));
}

function expandOperation(plan: CompiledPlan, operation: PlanOperation, context: ExpandContext): NativeItem[] {
  if (operation.enabled === false) {
    return [];
  }

  const startFrames = context.baseFrames + toFrames(operation.start, plan.profile);
  // Round each shared cut once. Rounding shot lengths independently leaves
  // holes or overlaps at the cut, and audio may fall outside its parent.
  const durationFrames = context.target === "fcpxml" && operation.track === "storyline"
    ? context.baseFrames + toFrames(add(operation.start, operation.duration), plan.profile) - startFrames
    : toFrames(operation.duration, plan.profile);
  const id = `${context.prefix}${operation.id}`;
  if (operation.kind === "adjustment") {
    context.unsupported.push(`${id} is an adjustment layer, which native export does not support yet; it was left out.`);
    return [];
  }
  const unsupportedIntent = unsupportedNativeIntent(operation, context.target);
  if (unsupportedIntent.length > 0) {
    context.unsupported.push(`${id} uses ${unsupportedIntent.join(", ")} that native export does not support yet.`);
  }
  const unsupportedFx = unsupportedEffects(operation.effects, nativeCapabilities);
  if (unsupportedFx.length > 0) {
    context.unsupported.push(`${id} uses ${unsupportedFx.join(", ")} that native export does not support yet.`);
  }

  if (operation.kind === "sequence") {
    const child = operation.refSequenceId ? plan.sequences.find((candidate) => candidate.id === operation.refSequenceId) : undefined;
    if (!child) {
      context.unsupported.push(`${operation.id} references an unknown sequence.`);
      return [];
    }
    // The child is laid out whole from the placement's start, so a placement that plays part of it is not kept.
    const played = operation.timeMap ? timeMapBounds(operation.timeMap) : undefined;
    if (played && (cmp(played.start, rational(0)) !== 0 || cmp(played.end, child.duration) !== 0)) context.unsupported.push(`${id} trims its subcomp, which native export does not support yet; the whole subcomp was exported.`);
    if (child.profile && (child.profile.width !== plan.profile.width || child.profile.height !== plan.profile.height || child.profile.frameRate.num * plan.profile.frameRate.den !== plan.profile.frameRate.num * child.profile.frameRate.den)) context.unsupported.push(`${id} has an independent sequence frame grid or canvas that native export does not preserve.`);

    return expandSequence(plan, child, {
      prefix: `${context.prefix}${operation.id}/`,
      baseFrames: startFrames,
      forcedParentId: operation.track === "connected" ? connectedParentId(operation, context, plan) : context.forcedParentId,
      laneBase: operation.track === "connected" ? context.laneBase + operation.lane : context.laneBase,
      captions: context.captions,
      target: context.target,
      unsupported: context.unsupported
    });
  }

  // A synced clip's recording: Final Cut connects it under the camera clip, whose own sound is off.
  const picture = operation.kind === "audio" ? syncedPicture(plan, operation, context) : undefined;
  const connectsUnder = context.target === "premiere-xml" ? undefined : picture?.id;

  if (operation.kind === "audio" && !picture && context.target === "premiere-project") {
    context.unsupported.push(`${id} is an authored audio ${operation.mix?.role ?? "track"} whose mix native export does not support yet.`);
    return [];
  }

  const parentId = connectsUnder ?? (operation.track === "connected" ? connectedParentId(operation, context, plan) : context.forcedParentId);

  // A live <Component> has no native-editor (FCPXML/Premiere) representation; degrade
  // it to a gap of the same duration so timing is preserved, and report it unsupported.
  if (operation.kind === "component") {
    context.unsupported.push(`${id} is a live <Component> ("${operation.component?.name ?? "?"}") and was exported as a gap.`);
    const gap: NativeItem = {
      id,
      kind: "gap",
      lane: parentId && operation.lane === 0 ? Math.max(1, context.laneBase) : operation.lane + context.laneBase,
      startFrames,
      durationFrames,
      sourceInFrames: 0
    };
    return [parentId ? { ...gap, parentId } : gap];
  }

  const nativeKind = nativeKindFor(operation);
  // A draft is a paragraph still to be recorded: the gap it exports as is the cut, not a loss.
  if (nativeKind === "gap" && operation.kind !== "gap" && operation.kind !== "draft") {
    context.unsupported.push(`${id} is a ${operation.kind} layer and was exported as a gap.`);
  }

  // Rows are packed for the editor; native tracks keep the sound a clip plays from another file on the base one.
  const lane = operation.kind === "audio" && operation.linkId ? 0 : operation.lane;
  const scale = nativeScale(operation, context.target);
  const base: NativeItem = {
    ...(scale !== undefined ? { scale } : {}),
    ...(operation.visual?.fit === "contain" ? { contain: true } : {}),
    ...(operation.visual?.opacity !== undefined ? { opacity: operation.visual.opacity } : {}),
    id,
    kind: nativeKind,
    lane: connectsUnder ? -1 : parentId && lane === 0 ? Math.max(1, context.laneBase) : lane + context.laneBase,
    startFrames,
    durationFrames,
    sourceInFrames: operation.source?.range ? toFrames(operation.source.range.start, plan.profile) : 0,
    ...(context.target === "fcpxml" && operation.kind === "audio" && !picture
      ? { audioPlacement: { start: add(frameTime(context.baseFrames, plan.profile), operation.start), duration: operation.duration } } : {}),
    ...(operation.source?.range ? { sourceRange: operation.source.range } : {}),
    ...(operation.media ? { media: operation.media } : {}),
    ...(operation.mix ? { mix: operation.mix } : {})
  };
  const placed = picture ? recordingFrames(base, picture, operation.source, plan.profile, context.target) : base;
  if (!placed) {
    context.unsupported.push(`${id} holds less than a whole frame of its recording, so it was left out.`);
    return [];
  }
  const withParent = parentId ? { ...placed, parentId } : placed;
  const withText = operation.text ? { ...withParent, text: operation.text } : withParent;
  const withSource = operation.source ? { ...withText, source: operation.source } : withText;
  const withSound = operation.kind === "clip" && operation.media?.video && !operation.media.audio ? { ...withSource, silent: true } : withSource;
  const item = (operation.kind === "clip" || operation.kind === "image") && !operation.source ? { ...withSound, sourceMissing: true } : withSound;
  const captions = operation.source && context.captions && showsCaptions(operation, context.captions)
    ? captionItems(id, chunkCaptions(operation.captions ?? [], captionPaging(context.captions)), plan.profile, context.laneBase)
    : [];

  if ((operation.kind === "clip" || operation.kind === "image") && !operation.source) {
    context.unsupported.push(`${id} has no media source.`);
  }

  return [item, ...captions];
}

function nativeKindFor(operation: PlanOperation): NativeKind {
  switch (operation.kind) {
    case "clip":
    case "image":
      return "clip";
    case "audio":
      return "audio";
    case "title":
    case "text":
      return "title";
    case "gap":
      return "gap";
    default:
      return "gap";
  }
}

function captionItems(parentId: string, captions: Caption[], profile: VideoProfile, laneBase: number): NativeItem[] {
  return captions.map((caption, index) => ({
    id: `${parentId}:caption:${index + 1}`,
    kind: "caption",
    parentId,
    lane: laneBase + 1,
    startFrames: toFrames(caption.start, profile),
    durationFrames: toFrames(caption.duration, profile),
    sourceInFrames: 0,
    text: caption.text
  }));
}

/** The synced picture whose recording this audio operation plays, where its native clip sits. */
function syncedPicture(plan: CompiledPlan, operation: PlanOperation, context: ExpandContext): SyncedPicture | undefined {
  const sequence = plan.sequences.find((candidate) => candidate.id === operation.sequenceId);
  const picture = sequence?.operations.find((candidate) => candidate.sound !== undefined && candidate.linkId === operation.linkId);
  if (!picture?.sound) return undefined;
  // Premiere writes the camera's in point on the camera's own frames, Final Cut on the sequence's.
  const clock = context.target === "premiere-xml" ? sourceClock(picture.source, plan.profile) : plan.profile;
  return {
    id: `${context.prefix}${picture.id}`,
    offset: picture.sound.offset,
    startFrames: context.baseFrames + toFrames(picture.start, plan.profile),
    sourceIn: frameTime(toFrames(picture.media?.video?.start ?? rational(0), clock), clock)
  };
}

/**
 * A synced clip's recording as native export writes it: whole sequence frames of its camera clip,
 * reading the camera second written above them plus the offset. Both ends stay inside the recording
 * as the exporter writes them: Final Cut takes exact seconds, Premiere whole frames of the recording.
 * Undefined where the recording holds no whole frame of the clip.
 */
function recordingFrames(item: NativeItem, picture: SyncedPicture, source: NativeSource | undefined, profile: VideoProfile, target: NativeExportTarget): NativeItem | undefined {
  const clock = sourceClock(source, profile);
  const premiere = target === "premiere-xml";
  const written = (time: Rational) => premiere ? frameTime(toFrames(time, clock), clock) : time;
  const length = source?.duration && premiere ? frameTime(Math.floor(toNumber(mul(source.duration, clock.frameRate))), clock) : source?.duration;
  // The recording second under the picture's frame `frame`.
  const at = (frame: number) => add(add(picture.sourceIn, picture.offset), frameTime(frame, profile));
  const from = item.startFrames - picture.startFrames;
  let first = from, end = from + item.durationFrames;
  while (first < end && cmp(written(at(first)), rational(0)) < 0) first += 1;
  while (end > first && length && cmp(written(at(end)), length) > 0) end -= 1;
  if (end <= first) return undefined;
  const range = { start: at(first), end: at(end) };
  return {
    ...item,
    startFrames: item.startFrames + first - from,
    durationFrames: end - first,
    sourceInFrames: toFrames(range.start, profile),
    sourceRange: range,
    media: { audio: range },
    sync: { picture: picture.id, sourceIn: range.start }
  };
}

function connectedParentId(operation: PlanOperation, context: ExpandContext, plan: CompiledPlan): string | undefined {
  if (operation.anchorId) {
    const sequence = plan.sequences.find(candidate => candidate.id === operation.sequenceId);
    const anchor = sequence?.operations.find(candidate => candidate.id === operation.anchorId ||
      (candidate.semanticId !== undefined && `${sequence.id}:${candidate.semanticId}` === operation.anchorId));
    return `${context.prefix}${anchor?.id ?? operation.anchorId}`;
  }
  return context.forcedParentId;
}

// A beat or subcomp is not a Final Cut clip. Connect at the actual playhead
// position and pack overlapping sounds independently of the picture lanes.
function connectFcpAudio(items: NativeItem[], profile: VideoProfile, unsupported: string[]): void {
  const spine = items.filter(item => !item.parentId && item.kind !== "audio").sort(compareNativeItems);
  const occupied: Rational[] = [];
  const firstLane = items.some(item => item.sync) ? -2 : -1;
  for (const item of [...items].sort(compareNativeItems)) {
    const placement = item.audioPlacement;
    if (!placement) continue;
    const host = spine.find(candidate =>
      cmp(placement.start, frameTime(candidate.startFrames, profile)) >= 0 &&
      cmp(placement.start, frameTime(candidate.startFrames + candidate.durationFrames, profile)) < 0);
    if (!host || !item.source) {
      unsupported.push(`${item.id} has no ${host ? "audio source" : "storyline at its start"}; Final Cut export left it out.`);
      items.splice(items.indexOf(item), 1);
      continue;
    }
    item.parentId = host.id;
    const free = occupied.findIndex(end => cmp(end, placement.start) <= 0);
    const index = free < 0 ? occupied.length : free;
    occupied[index] = add(placement.start, placement.duration);
    item.lane = firstLane - index;
  }
}

function renderFcpItem(
  item: NativeItem,
  byParent: Map<string, NativeItem[]>,
  assetRef: (source: NativeSource) => string,
  profile: VideoProfile,
  unsupported: string[]
): string {
  const children = byParent.get(item.id) ?? [];
  if (item.kind === "gap" || item.sourceMissing || item.kind === "title" || item.kind === "caption") {
    const audio = children.filter(child => child.audioPlacement).map(child =>
      renderFcpConnectedItem({ ...item, sourceInFrames: 0 }, child, byParent, assetRef, profile, unsupported)).join("\n");
    const others = children.filter(child => !child.audioPlacement);
    if (item.kind === "title" || item.kind === "caption") {
      for (const child of others) unsupported.push(`${child.id} is connected to a title, which native export cannot connect to.`);
      return renderFcpTitle(item, profile, audio);
    }
    for (const child of others) {
      unsupported.push(item.sourceMissing ? `${child.id} is connected to ${item.id}, which has no media source.` : `${child.id} is connected to a gap.`);
    }
    return `<gap name="${escapeXml(item.id)}" offset="${fcpTime(item.startFrames, profile)}" duration="${fcpTime(item.durationFrames, profile)}"><note>${escapeXml(manifest(item))}</note>${audio}</gap>`;
  }

  const childXml = children.map((child) => renderFcpConnectedItem(item, child, byParent, assetRef, profile, unsupported)).join("\n");
  const body = [`<note>${escapeXml(manifest(item))}</note>`, fcpVisual(item), fcpVolume(item), childXml].filter(Boolean).join("\n");
  return [
    `<asset-clip ref="${assetRef(requiredSource(item))}" name="${escapeXml(item.id)}" offset="${fcpTime(item.startFrames, profile)}" duration="${fcpTime(item.durationFrames, profile)}" start="${fcpTime(item.sourceInFrames, profile)}"${fcpClipAttributes(item, assetRef)}>`,
    indent(body, 2),
    `</asset-clip>`
  ].join("\n");
}

function renderFcpConnectedItem(
  parent: NativeItem,
  item: NativeItem,
  byParent: Map<string, NativeItem[]>,
  assetRef: (source: NativeSource) => string,
  profile: VideoProfile,
  unsupported: string[]
): string {
  const offset = parent.sourceInFrames + (item.startFrames - parent.startFrames);
  if (item.sync || item.audioPlacement) {
    const local = item.audioPlacement
      ? add(frameTime(parent.sourceInFrames - parent.startFrames, profile), item.audioPlacement.start)
      : frameTime(offset, profile);
    return renderFcpSound(item, local, assetRef, profile);
  }
  if (item.kind === "title" || item.kind === "caption") {
    return renderFcpTitle({ ...item, startFrames: offset }, profile);
  }
  if (item.kind === "gap" || item.sourceMissing) {
    unsupported.push(`${item.id} cannot be exported as a connected ${item.kind}.`);
    return "";
  }

  const children = byParent.get(item.id) ?? [];
  const childXml = children.map((child) => renderFcpConnectedItem(item, child, byParent, assetRef, profile, unsupported)).join("\n");
  const body = [`<note>${escapeXml(manifest(item))}</note>`, fcpVisual(item), fcpVolume(item), childXml].filter(Boolean).join("\n");
  return [
    `<asset-clip ref="${assetRef(requiredSource(item))}" name="${escapeXml(item.id)}" lane="${item.lane}" offset="${fcpTime(offset, profile)}" duration="${fcpTime(item.durationFrames, profile)}" start="${fcpTime(item.sourceInFrames, profile)}"${fcpClipAttributes(item, assetRef)}>`,
    indent(body, 2),
    `</asset-clip>`
  ].join("\n");
}

function renderFcpSound(item: NativeItem, offset: Rational, assetRef: (source: NativeSource) => string, profile: VideoProfile): string {
  const sourceIn = item.sync?.sourceIn ?? item.media?.audio?.start ?? item.sourceRange?.start ?? rational(0);
  const duration = item.audioPlacement?.duration ?? frameTime(item.durationFrames, profile);
  const role = item.mix?.role;
  const audioRole = item.sync || role === "voiceover" || role === "dialogue" ? "dialogue"
    : role === "sfx" || role === "ambience" ? "effects" : "music";
  return [
    `<asset-clip ref="${assetRef(requiredSource(item))}" name="${escapeXml(item.id)}" lane="${item.lane}" offset="${fcpRationalTime(offset)}" duration="${fcpRationalTime(duration)}" start="${fcpRationalTime(sourceIn)}" srcEnable="audio" audioRole="${audioRole}"${fcpMute(item)}>`,
    `  <note>${escapeXml(manifest(item))}</note>`,
    fcpVolume(item),
    `</asset-clip>`
  ].filter(Boolean).join("\n");
}

function fcpVisual(item: NativeItem): string {
  if (!fcpPicture(item)) return "";
  return [
    `<adjust-conform type="${item.contain ? "fit" : "fill"}"/>`,
    item.scale !== undefined ? `<adjust-transform scale="${item.scale} ${item.scale}"/>` : "",
    item.opacity !== undefined && item.opacity !== 1 ? `<adjust-blend amount="${item.opacity}"/>` : ""
  ].filter(Boolean).join("\n");
}

// Disable the audio source, not its gain: unmuting in Final Cut restores
// the original level and fades, and never disables a camera picture.
function fcpMute(item: NativeItem): string {
  if (!item.silent && !item.mix?.mute && item.mix?.volume !== 0) return "";
  return item.kind !== "audio" && fcpPicture(item) ? ` srcEnable="video"` : ` enabled="0"`;
}

function fcpVolume(item: NativeItem): string {
  const mix = item.mix;
  if (!mix || item.silent || ((mix.volume === 0 || mix.volume === 1) && !mix.fadeIn && !mix.fadeOut)) return "";
  const db = mix.volume === 0 ? 0 : Number((20 * Math.log10(mix.volume)).toFixed(6));
  const fades = [
    mix.fadeIn ? `<fadeIn type="linear" duration="${fcpRationalTime(mix.fadeIn)}"/>` : "",
    mix.fadeOut ? `<fadeOut type="linear" duration="${fcpRationalTime(mix.fadeOut)}"/>` : ""
  ].join("");
  return fades ? `<adjust-volume amount="${db}dB"><param name="amount">${fades}</param></adjust-volume>`
    : `<adjust-volume amount="${db}dB"/>`;
}

// Final Cut's built-in title generator: a <title> must reference an effect resource.
const FCP_TITLE_EFFECT_ID = "r1";
const FCP_TITLE_EFFECT_UID = ".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti";

/** A media location as Final Cut reads it: a file URL for a path on disk, a URL as it is. */
function fcpMediaSrc(location: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(location)) {
    return location;
  }
  return path.isAbsolute(location) ? pathToFileURL(location).href : location.split("/").map(encodeURIComponent).join("/");
}

function fcpFormat(id: string, profile: VideoProfile, colorSpace?: string): string {
  const size = profile.width === 1920 && profile.height === 1080 ? "1080p"
    : profile.width === 1280 && profile.height === 720 ? "720p"
    : profile.width === 3840 && profile.height === 2160 ? "3840x2160p" : undefined;
  const suffix = new Map([
    ["24000/1001", "2398"], ["30000/1001", "2997"], ["60000/1001", "5994"],
    ["24/1", "24"], ["25/1", "25"], ["30/1", "30"], ["50/1", "50"], ["60/1", "60"]
  ]).get(`${profile.frameRate.num}/${profile.frameRate.den}`);
  // A name must be a real Apple preset. Custom canvases (including vertical video)
  // use explicit dimensions; sequence color space follows the canonical CLI exporter.
  const name = size && suffix ? ` name="FFVideoFormat${size}${suffix}"` : "";
  return `<format id="${id}"${name} frameDuration="${fcpTime(1, profile)}" width="${profile.width}" height="${profile.height}"${colorSpace ? ` colorSpace="${colorSpace}"` : ""}/>`;
}

function fcpPicture(item: NativeItem): boolean {
  return item.source !== undefined && mediaKind(item.source.file) !== "audio";
}

function splitSound(item: NativeItem) {
  const { video, audio } = item.media ?? {};
  if (!video || !audio || item.silent) return;
  const lead = sub(video.start, audio.start);
  const tail = sub(audio.end, video.end);
  if (lead.num || tail.num) return { lead, tail, start: audio.start, duration: durationOf(audio) };
}

function fcpClipAttributes(item: NativeItem, assetRef: (source: NativeSource) => string): string {
  // Conform compares this source-sized clip container with its parent sequence.
  // Giving it the output canvas first would preserve Fit's bars even with Fill selected.
  const format = fcpPicture(item) ? `f${assetRef(requiredSource(item))}` : undefined;
  const split = splitSound(item);
  const audio = split ? ` audioStart="${fcpRationalTime(split.start)}" audioDuration="${fcpRationalTime(split.duration)}"` : "";
  return `${format ? ` format="${format}" tcFormat="NDF"` : ""}${audio}${fcpMute(item)}`;
}

function renderFcpTitle(item: NativeItem, profile: VideoProfile, audio = ""): string {
  return [
    `<title ref="${FCP_TITLE_EFFECT_ID}" name="${escapeXml(item.id)}" lane="${item.lane}" offset="${fcpTime(item.startFrames, profile)}" duration="${fcpTime(item.durationFrames, profile)}">`,
    `  <text>${escapeXml(item.text ?? "")}</text>`,
    `  <note>${escapeXml(manifest(item))}</note>`,
    `${audio}</title>`
  ].join("\n");
}

function childrenByParent(items: NativeItem[]): Map<string, NativeItem[]> {
  const out = new Map<string, NativeItem[]>();
  for (const item of items) {
    if (!item.parentId) {
      continue;
    }
    const children = out.get(item.parentId) ?? [];
    children.push(item);
    out.set(item.parentId, children);
  }
  for (const children of out.values()) {
    children.sort(compareNativeItems);
  }
  return out;
}

function mediaResolver(options: NativeExportOptions): (source: NativeSource) => string | undefined {
  return (source) => {
    const explicit = options.assetSrc?.[source.assetId];
    if (explicit) {
      return explicit;
    }
    if (path.isAbsolute(source.file) || /^[a-z][a-z0-9+.-]*:\/\//i.test(source.file)) {
      return source.file;
    }
    if (options.mediaRoot) {
      return path.resolve(options.mediaRoot, source.file);
    }
    return undefined;
  };
}

function requiredSource(item: NativeItem): NativeSource {
  if (!item.source) {
    throw new Error(`${item.id} has no media source.`);
  }
  return item.source;
}

function manifest(item: NativeItem): string {
  const source = item.source?.assetId ?? "";
  return `vml:id=${manifestValue(item.id)};kind=${item.kind};src=${manifestValue(source)};in=${item.sourceInFrames};dur=${item.durationFrames};lane=${item.lane}`;
}

function unsupportedNativeIntent(operation: PlanOperation, target: NativeExportTarget): string[] {
  const unsupported: string[] = [];
  if (operation.timeMap) {
    const rate = timeMapRate(operation.timeMap);
    if (!rate || rate.num !== rate.den) unsupported.push("time mapping/nested trimming");
  }
  // A subcomp's effects grade the footage inside it and its masks cut its picture as a whole: no
  // compound clip carries either yet.
  if (operation.visualEffects?.length) unsupported.push(operation.kind === "sequence" ? "subcomp effects" : "ordered visual effects");
  if (operation.masks?.length) unsupported.push(operation.kind === "sequence" ? "subcomp masks" : "authored masks");
  if (operation.multicam) unsupported.push("multicam identity/angle selection");
  if (operation.mix?.channels || (operation.mix?.bus && !operation.mix.duck && operation.mix.bus !== defaultAudioBus(operation.track, operation.mix.role)) || operation.mix?.automation || operation.mix?.pan !== undefined || (target === "premiere-project" && operation.mix?.mute)) unsupported.push("channel selection/audio routing");
  if (operation.mix?.autoLevel) unsupported.push("audio auto-leveling");
  if (operation.mix?.cleanup) unsupported.push("voice cleanup");
  if (operation.mix?.processors) unsupported.push("voice processing");
  if (operation.source?.log && nativePicture(operation, "fcpxml")) unsupported.push("log conversion");
  if (operation.mix?.duck) unsupported.push("audio ducking");
  if (operation.mix?.pitch) unsupported.push("audio pitch");
  if (target !== "fcpxml" && (operation.mix?.fadeIn || operation.mix?.fadeOut)) unsupported.push("audio fades");
  if (target === "premiere-project" && operation.mix && operation.mix.volume !== 1) unsupported.push("audio mix controls");
  if (operation.visual && hasUnsupportedNativeVisual(operation.visual, nativePicture(operation, target), target)) {
    unsupported.push("visual placement/style");
  }
  if (operation.visual?.lut !== undefined) {
    unsupported.push("lut");
  }
  if (operation.transform !== undefined && nativeScale(operation, target) === undefined) {
    unsupported.push("transform");
  }
  if (operation.layout !== undefined) {
    unsupported.push("layout");
  }
  if (operation.style !== undefined) {
    unsupported.push("style");
  }
  if (operation.typography !== undefined) {
    unsupported.push("typography");
  }
  if (operation.animations !== undefined && operation.animations.length > 0) {
    unsupported.push("keyframes");
  }
  if (operation.transitionIn !== undefined || operation.transitionOut !== undefined) {
    unsupported.push("transitions");
  }
  return unsupported;
}

function nativePicture(operation: PlanOperation, target: NativeExportTarget): boolean {
  return target !== "premiere-project" && (operation.kind === "clip" || operation.kind === "image")
    && !!operation.source && mediaKind(operation.source.file) !== "audio";
}

function nativeScale(operation: PlanOperation, target: NativeExportTarget): number | undefined {
  const transform = operation.transform;
  if (!nativePicture(operation, target) || !transform || Object.keys(transform).length !== 1) return undefined;
  return typeof transform.scale === "number" && transform.scale > 0 ? transform.scale : undefined;
}

function hasUnsupportedNativeVisual(visual: VisualIntent, picture: boolean, target: NativeExportTarget): boolean {
  return (
    (visual.region !== undefined && !isFullRegion(visual.region)) ||
    (visual.fit !== undefined && visual.fit !== "cover" && !(visual.fit === "contain" && picture)) ||
    (visual.opacity !== undefined && visual.opacity !== 1 && !(picture && target === "fcpxml")) ||
    (visual.blendMode !== undefined && visual.blendMode !== "normal")
  );
}

function isFullRegion(region: VisualIntent["region"]): boolean {
  return region === "full" || (typeof region !== "string" && region !== undefined && isFullRect(region));
}

function isFullRect(rect: RenderRect): boolean {
  return rect.x === 0 && rect.y === 0 && rect.width === 1 && rect.height === 1;
}

function manifestValue(value: string): string {
  return encodeURIComponent(value).replaceAll("%2F", "/").replaceAll("%3A", ":");
}

function fcpTime(frames: number, profile: VideoProfile): string {
  return fcpRationalTime({ num: frames * profile.frameRate.den, den: profile.frameRate.num });
}

function fcpRationalTime(time: Rational): string {
  const divisor = gcd(Math.abs(time.num), Math.abs(time.den));
  const num = time.num / divisor, den = time.den / divisor;
  return den === 1 ? `${num}s` : `${num}/${den}s`;
}

function premiereRate(profile: VideoProfile): string {
  return [`<rate>`, `  <timebase>${Math.round(profile.frameRate.num / profile.frameRate.den)}</timebase>`, `  <ntsc>${profile.frameRate.den === 1001 ? "TRUE" : "FALSE"}</ntsc>`, `</rate>`].join("\n");
}

function safeName(value: string): string {
  return (value.trim() || "project").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "project";
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function indent(value: string, spaces: number): string {
  const prefix = " ".repeat(spaces);
  return value
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

function compareNativeItems(left: NativeItem, right: NativeItem): number {
  if (left.startFrames !== right.startFrames) {
    return left.startFrames - right.startFrames;
  }
  if (left.lane !== right.lane) {
    return left.lane - right.lane;
  }
  return left.id.localeCompare(right.id);
}

function gcd(left: number, right: number): number {
  let a = left;
  let b = right;
  while (b !== 0) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a || 1;
}

// A subcomp on the storyline is laid out item by item, so what hangs on the placement (or on a
// name it lends) has no element of its own to connect to: it connects to the spine clip playing
// where it starts. One with no clip there to hold it is reported, never dropped silently.
function attachToLaidOutSubcomps(items: NativeItem[], unsupported: string[]): NativeItem[] {
  const ids = new Set(items.map((item) => item.id));
  const laidOut = (parentId: string) => !ids.has(parentId) && items.some((item) => item.id.startsWith(`${parentId}/`));
  const holds = (item: NativeItem) => !item.parentId && item.kind !== "gap" && item.kind !== "title" && item.kind !== "caption" && !item.sourceMissing;
  const hosts = items.filter(holds);
  return items.flatMap((item): NativeItem[] => {
    if (!item.parentId || !laidOut(item.parentId)) return [item];
    const host = hosts.find((candidate) => item.startFrames >= candidate.startFrames && item.startFrames < candidate.startFrames + candidate.durationFrames);
    if (host) return [{ ...item, parentId: host.id }];
    unsupported.push(`${item.id} hangs on a subcomp with no clip playing where it starts to connect it to; native export left it out.`);
    return [];
  });
}
