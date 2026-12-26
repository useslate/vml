import { defaultAudioBus } from "./audio-defaults.js";
import { heardThrough, narrativeOf } from "./narrative.js";
import { toNumber } from "./rational.js";
import type { AudioMixBus, CompiledPlan, CompiledSequence, PlanOperation, SpokenStretch } from "./types.js";

/** Seconds of quiet between two words that a duck following words stays down through, so music doesn't rise into every breath. */
const HELD_PAUSE_SECONDS = 1;

/**
 * `sequence` with every duck that follows words told where they are said. `plan` holds the sequences it places, and
 * may hold others. A sequence without such a duck comes back as it is.
 */
export function withSpokenDucks(plan: Pick<CompiledPlan, "sequences">, sequence: CompiledSequence): CompiledSequence {
  const graph = sequence.audioGraph;
  if (!graph?.buses.some((bus) => bus.duck?.follow === "words")) return sequence;
  const told = narrativeOf({ sequences: [...plan.sequences.filter(({ id }) => id !== sequence.id), sequence] }, sequence.id);
  return { ...sequence, audioGraph: { ...graph, buses: graph.buses.map((bus) =>
    bus.duck?.follow === "words" ? { ...bus, duck: { ...bus.duck, spoken: spokenStretches(told, bus.duck.under, graph.sampleRate) } } : bus) } };
}

/** Where words are said that bus `under` carries, in samples: what a compound clip says included, what is muted or switched off not. */
function spokenStretches(told: CompiledSequence, under: string, sampleRate: number): SpokenStretch[] {
  const words = told.operations
    .filter((operation) => operation.track === "storyline" && operation.enabled !== false && operation.captions?.length && isHeard(told, operation, under))
    .flatMap((operation) => operation.captions ?? [])
    .map(({ start, duration }) => ({ start: toNumber(start), end: toNumber(start) + toNumber(duration) }))
    .sort((left, right) => left.start - right.start);
  const stretches: { start: number; end: number }[] = [];
  for (const word of words) {
    const last = stretches[stretches.length - 1];
    if (last && word.start - last.end < HELD_PAUSE_SECONDS) last.end = Math.max(last.end, word.end);
    else stretches.push({ ...word });
  }
  return stretches.map(({ start, end }) => ({ start: Math.round(start * sampleRate), end: Math.round(end * sampleRate) }));
}

/** Whether the sound an item's words are in reaches bus `under`: its own, or that of the recording it is linked to. */
function isHeard(told: CompiledSequence, operation: PlanOperation, under: string): boolean {
  return [operation, ...told.operations.filter((other) => other.kind === "audio" && operation.linkId !== undefined && other.linkId === operation.linkId && other !== operation)]
    .some((sound) => {
      if (sound.enabled === false || !sound.media?.audio || sound.mix?.mute || sound.mix?.volume === 0) return false;
      let reached: ReadonlySet<string> | undefined = new Set([sound.mix?.bus ?? defaultAudioBus(sound.track, sound.mix?.role ?? "dialogue")]);
      // From the sequence that has the item outwards: a compound clip's bus also counts as the one of that name outside it.
      for (const { audioGraph } of heardThrough(told, sound)) {
        reached = reached && busesReached(audioGraph?.buses ?? [], reached);
        if (audioGraph?.master.mute) reached = undefined;
      }
      return reached !== undefined && (under === "master" || reached.has(under));
    });
}

/** The buses a sound passes through from those in `from`, or nothing when one of them is muted. */
function busesReached(buses: readonly AudioMixBus[], from: ReadonlySet<string>): ReadonlySet<string> | undefined {
  const reached = new Set(from);
  for (const id of reached) {
    const bus = buses.find((candidate) => candidate.id === id);
    if (bus?.mute) return undefined;
    if (bus?.route) reached.add(bus.route);
  }
  return reached;
}
