import { stableHash } from "./hash.js";
import { max, min, mul, rational, sub, add } from "./rational.js";
import type { Effect, PlanOperation, RenditionTier } from "./types.js";

export type { RenditionTier } from "./types.js";

/** The kinds of a cleaned recording: its voice without the noise, and without the echo too (`<Asset cleanupEcho>`). */
export const VOICE_CLEANUP_KINDS = ["voice-cleanup", "voice-cleanup-echo"] as const satisfies readonly Effect["kind"][];
export type VoiceCleanupKind = (typeof VOICE_CLEANUP_KINDS)[number];

export const MATERIALIZED_EFFECT_KINDS = ["background-removal", "edit", "reverse", ...VOICE_CLEANUP_KINDS] as const satisfies readonly Effect["kind"][];
export const RENDITION_PIPELINE_VERSION = 5;

export type MaterializedEffectKind = (typeof MATERIALIZED_EFFECT_KINDS)[number];

export interface MaterializedEffectPolicy {
  /** Request ladder, in run order. */
  tiers: readonly RenditionTier[];
  /** False means hosts never enqueue from a scan (paid; user-triggered only). */
  auto: boolean;
  /** Prompt hash participates in filename and lookup key. */
  prompt: boolean;
}

export const MATERIALIZED_EFFECT_POLICIES: Record<MaterializedEffectKind, MaterializedEffectPolicy> = {
  "background-removal": { tiers: ["draft", "final"], auto: true, prompt: false },
  "edit": { tiers: ["final"], auto: false, prompt: true },
  // A source range played backwards, picture and sound: players only run media forwards.
  "reverse": { tiers: ["final"], auto: true, prompt: false },
  // A recording beside its voice alone, for its sound to be blended from: made by Slate, of the whole recording.
  "voice-cleanup": { tiers: ["final"], auto: false, prompt: false },
  "voice-cleanup-echo": { tiers: ["final"], auto: false, prompt: false }
};

export function voiceCleanupKind(echo: boolean): VoiceCleanupKind {
  return echo ? "voice-cleanup-echo" : "voice-cleanup";
}

export function isVoiceCleanupKind(kind: string): kind is VoiceCleanupKind {
  return VOICE_CLEANUP_KINDS.some((candidate) => candidate === kind);
}

export interface RenditionRange {
  startMs: number;
  endMs: number;
}

export interface RenditionDescriptor {
  contentKey: string;
  kind: MaterializedEffectKind;
  promptHash?: string;
  tier: RenditionTier;
  range: RenditionRange;
  pipelineVersion: number;
}

/** The content key of footage that is only on this device: its file here. */
export function assetContentKey(stat: { size: number; mtimeMs: number }): string {
  return stableHash({ size: stat.size, mtimeMs: stat.mtimeMs }).slice("sha256:".length, "sha256:".length + 16);
}

/**
 * The content key of footage kept in Slate: its clip's. Every device's copy of the clip shares it, so a rendition one
 * device made of it is found on every other.
 */
export function clipContentKey(slate: string): string {
  return stableHash({ slate }).slice("sha256:".length, "sha256:".length + 16);
}

/**
 * The content keys an asset's renditions go by, the one a new rendition is named by first: footage kept in Slate by
 * its clip's (`clipContentKey`), then by its file here (`stat`, while the file is here), which names the renditions
 * made of it before it was kept in Slate.
 */
export function assetContentKeys(asset: { slate?: string }, stat: { size: number; mtimeMs: number } | undefined): string[] {
  return [...(asset.slate ? [clipContentKey(asset.slate)] : []), ...(stat ? [assetContentKey(stat)] : [])];
}

export function renditionPromptHash(prompt: string): string {
  return stableHash(prompt.trim()).slice("sha256:".length, "sha256:".length + 8);
}

export function usedSourceRangeMs(op: Pick<PlanOperation, "media" | "source" | "duration" | "transitionIn" | "transitionOut" | "effects">, kind: MaterializedEffectKind): RenditionRange {
  // A cleaned recording is always the whole recording, so every clip cut from it asks for the same one.
  if (isVoiceCleanupKind(kind)) return { startMs: 0, endMs: 1 };
  const picture = op.media?.video ?? op.source?.range ?? { start: { num: 0, den: 1 }, end: op.duration };
  // A reversed clip's rendition carries its sound, which a J or L cut runs past the picture.
  const sound = op.effects.some((effect) => effect.kind === "reverse") ? op.media?.audio : undefined;
  const range = sound ? { start: min(picture.start, sound.start), end: max(picture.end, sound.end) } : picture;
  const start = op.transitionIn ? max(rational(0), sub(range.start, mul(op.transitionIn.duration, rational(1, 2)))) : range.start;
  const end = op.transitionOut ? add(range.end, mul(op.transitionOut.duration, rational(1, 2))) : range.end;
  const startMs = rationalToMilliseconds(start);
  const endMs = Math.max(startMs + 1, rationalToMilliseconds(end));
  return { startMs, endMs };
}

export function materializationLookupKey(assetId: string, kind: Effect["kind"], used: RenditionRange, promptHash?: string): string {
  return `${assetId}:${kind}${promptHash ? `:${promptHash}` : ""}:${used.startMs}-${used.endMs}`;
}

export function paddedRenditionRange(used: RenditionRange): RenditionRange {
  const startMs = Math.max(0, Math.floor((used.startMs - 1000) / 1000) * 1000);
  const endMs = Math.ceil((used.endMs + 1000) / 1000) * 1000;
  return { startMs, endMs: Math.max(startMs + 1000, endMs) };
}

export function renditionFileName(d: RenditionDescriptor): string {
  return `${renditionStem(d)}.mp4`;
}

export function renditionFailedMarkerName(d: RenditionDescriptor): string {
  return `${renditionStem(d)}.failed`;
}

export function parseRenditionFileName(name: string): (RenditionDescriptor & { marker: boolean }) | undefined {
  const match = /^([a-f0-9]{16})\.([a-z-]+)\.(?:([a-f0-9]{8})\.)?(draft|final)\.(\d+)-(\d+)\.v([1-9]\d*)\.(mp4|failed)$/.exec(name);
  if (!match) {
    return undefined;
  }
  const [, contentKey, kind, promptHash, tier, startText, endText, versionText, extension] = match;
  if (!contentKey || !kind || !tier || !startText || !endText || !versionText || !extension) {
    return undefined;
  }
  if (!isMaterializedEffectKind(kind) || (tier !== "draft" && tier !== "final")) {
    return undefined;
  }
  if (MATERIALIZED_EFFECT_POLICIES[kind].prompt !== (promptHash !== undefined)) {
    return undefined;
  }
  const startMs = Number(startText);
  const endMs = Number(endText);
  const pipelineVersion = Number(versionText);
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || endMs <= startMs || !Number.isSafeInteger(pipelineVersion)) {
    return undefined;
  }
  return {
    contentKey,
    kind,
    ...(promptHash ? { promptHash } : {}),
    tier,
    range: { startMs, endMs },
    pipelineVersion,
    marker: extension === "failed"
  };
}

/**
 * A rendition's actual range ends at its last decoded frame's start, so a range that runs
 * to the end of the source is a fraction of a frame short of what was requested. Allow up
 * to one frame (at 24 fps and faster) at the end.
 */
const RENDITION_END_TOLERANCE_MS = 42;

export function renditionCovers(artifact: RenditionRange, used: RenditionRange): boolean {
  return artifact.startMs <= used.startMs && artifact.endMs + RENDITION_END_TOLERANCE_MS >= used.endMs;
}

function renditionStem(d: RenditionDescriptor): string {
  return `${d.contentKey}.${d.kind}${d.promptHash ? `.${d.promptHash}` : ""}.${d.tier}.${d.range.startMs}-${d.range.endMs}.v${d.pipelineVersion}`;
}

function rationalToMilliseconds(value: { num: number; den: number }): number {
  return Math.round((value.num / value.den) * 1000);
}

function isMaterializedEffectKind(kind: string): kind is RenditionDescriptor["kind"] {
  return MATERIALIZED_EFFECT_KINDS.some((candidate) => candidate === kind);
}
