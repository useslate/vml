import { warning } from "./diagnostics.js";
import { compile, hashSource, VmlCompileError } from "./compiler.js";
import { momentRange, resolveGraph, type ResolvedProject, type TimelineItem } from "./model.js";
import { parseRange, rangesIntersect } from "./rational.js";
import type {
  AssetSummary,
  CompiledPlan,
  ConnectedSummary,
  Diagnostic,
  EditingContext,
  ExplainResult,
  HostFacts,
  PeekResult,
  ProjectGraph,
  TimelineHook,
  TranscriptWiring
} from "./types.js";

export function buildContext(graph: ProjectGraph, facts: HostFacts = {}): EditingContext {
  return buildContextWithPlan(graph, facts).context;
}

/** The default plan already compiled for the context's hooks. A custom output or indexed words still need their own plan. */
export function buildContextWithPlan(graph: ProjectGraph, facts: HostFacts = {}) {
  const project = resolveGraph(graph, facts);
  const diagnostics = [...project.diagnostics];
  let hooks: TimelineHook[] = [];
  let plan: CompiledPlan | undefined;

  try {
    plan = compile(graph, facts);
    hooks = plan.sequences.flatMap((sequence) => sequence.hooks);
    diagnostics.push(...(plan.diagnostics ?? []));
  } catch (cause) {
    if (cause instanceof VmlCompileError) {
      diagnostics.push(...cause.diagnostics);
    } else {
      throw cause;
    }
  }

  const assets: AssetSummary[] = [...project.assets.values()].map((asset) => {
    const fact = facts.assets?.[asset.id];
    return {
      id: asset.id,
      file: asset.file,
      range: asset.element.range,
      ...(asset.slate !== undefined ? { slate: asset.slate } : {}),
      ...(asset.photo !== undefined ? { photo: asset.photo } : {}),
      ...(asset.transcript ? { transcript: asset.transcript } : {}),
      ...(asset.note ? { note: asset.note } : {}),
      ...(asset.prompt !== undefined ? { prompt: asset.prompt } : {}),
      ...(asset.duration ? { duration: asset.duration } : {}),
      ...(asset.aspect ? { aspect: asset.aspect } : {}),
      ...(asset.images ? { images: asset.images } : {}),
      ...(asset.sound ? { sound: { ref: asset.sound.ref, offset: asset.sound.offset } } : {}),
      ...(asset.cleanup ? { cleanup: asset.cleanup } : {}),
      ...(asset.cleanupEcho ? { cleanupEcho: asset.cleanupEcho } : {}),
      ...(asset.log ? { log: asset.log } : {}),
      ...(asset.processors ? { processors: asset.processors } : {}),
      ...(asset.moments.length > 0
        ? {
            moments: asset.moments.flatMap((moment) => {
              // An instant is the stretch that starts and ends where it is.
              const range = momentRange(moment);
              return range ? [{ id: moment.id, range, ...(moment.text ? { text: moment.text } : {}) }] : [];
            })
          }
        : {}),
      ...(fact ? { facts: fact } : {})
    };
  });

  const connected = [...project.sequences.values()].flatMap((sequence) =>
    sequence.connected.map((item, index) => connectedSummary(sequence.id, item, index)).filter((item): item is ConnectedSummary => Boolean(item))
  );

  const transcripts = transcriptWirings(project);

  const warnings = overlapWarnings(connected);
  const usage = {
    assets: Object.fromEntries(assets.map((asset) => [asset.id, assetUsage(asset.id, project, connected)])),
    hooks: Object.fromEntries(hooks.map((hook) => [hook.id, connected.filter((item) => item.on === hook.id).map((item) => item.id)]))
  };

  const context: EditingContext = {
    version: "vml/context@2",
    sourceHash: plan?.sourceHash ?? hashSource(graph),
    diagnostics,
    assets,
    hooks,
    connected,
    usage,
    warnings,
    transcripts
  };
  return { context, plan, diagnostics: project.diagnostics };
}

export function peek(context: EditingContext, assetId: string, range: string): PeekResult {
  const parsed = parseRange(range);
  const asset = context.assets.find((candidate) => candidate.id === assetId);
  const observations =
    asset?.facts?.observations?.filter((observation) => {
      try {
        return rangesIntersect(parsed, parseRange(observation.range));
      } catch {
        return false;
      }
    }) ?? [];

  return { assetId, range: parsed, observations };
}

export function explain(context: EditingContext, id: string): ExplainResult {
  // A name a sequence has itself is its own anchor's, though a subcomp lends it too.
  const byName = (matches: (candidate: TimelineHook) => boolean) => {
    const found = context.hooks.filter(matches);
    return found.find((candidate) => !candidate.lent) ?? found[0];
  };
  const hook = byName((candidate) => candidate.id === id) ?? byName((candidate) => `${candidate.sequenceId}.${candidate.id}` === id);

  const connected = hook ? context.connected.filter((item) => item.on === hook.id) : [];
  const diagnostics = context.diagnostics.filter((diagnostic) => diagnostic.message.includes(id));

  return {
    id,
    connected,
    diagnostics,
    ...(hook ? { hook } : {})
  };
}

function connectedSummary(sequenceId: string, item: TimelineItem, index: number): ConnectedSummary | undefined {
  if (!("on" in item) || !item.on) {
    return undefined;
  }

  if (item.kind === "clip") {
    const base = {
      id: `${sequenceId}:connected:${index}`,
      kind: "clip" as const,
      on: item.on,
      ref: item.ref,
      source: item.element.range
    };

    return item.range ? { ...base, range: parseRange(item.range) } : base;
  }

  if (item.kind === "title") {
    return {
      id: `${sequenceId}:connected:${index}`,
      kind: "title",
      on: item.on,
      text: item.text,
      source: item.element.range
    };
  }

  if (item.kind === "text") {
    return {
      id: `${sequenceId}:connected:${index}`,
      kind: "text",
      on: item.on,
      text: item.text,
      source: item.element.range
    };
  }

  if (item.kind === "image") {
    const base = {
      id: `${sequenceId}:connected:${index}`,
      kind: "image" as const,
      on: item.on,
      ref: item.ref,
      source: item.element.range
    };

    return item.range ? { ...base, range: parseRange(item.range) } : base;
  }

  if (item.kind === "shape" || item.kind === "adjustment") {
    return {
      id: `${sequenceId}:connected:${index}`,
      kind: item.kind,
      on: item.on,
      source: item.element.range
    };
  }

  if (item.kind === "sequence") {
    return {
      id: `${sequenceId}:connected:${index}`,
      kind: "sequence",
      on: item.on,
      ref: item.refName,
      source: item.element.range
    };
  }

  if (item.kind === "component") {
    return {
      id: `${sequenceId}:connected:${index}`,
      kind: "component",
      on: item.on,
      name: item.name,
      source: item.element.range
    };
  }

  return undefined;
}

function overlapWarnings(connected: ConnectedSummary[]): Diagnostic[] {
  const warnings: Diagnostic[] = [];
  for (let left = 0; left < connected.length; left += 1) {
    for (let right = left + 1; right < connected.length; right += 1) {
      const a = connected[left];
      const b = connected[right];
      if (!a || !b || a.on !== b.on || !a.range || !b.range) {
        continue;
      }

      if (rangesIntersect(a.range, b.range)) {
        warnings.push(warning("VML_CONNECTED_OVERLAP", `Connected items "${a.id}" and "${b.id}" overlap on hook "${a.on}".`, a.source));
      }
    }
  }

  return warnings;
}

function assetUsage(assetId: string, project: ResolvedProject, connected: ConnectedSummary[]): string[] {
  const uses: string[] = [];

  for (const sequence of project.sequences.values()) {
    for (const item of [...sequence.storyline, ...sequence.connected]) {
      collectTimelineAssetUsage(assetId, sequence.id, item, uses, project);
    }
    for (const audio of sequence.audio) {
      if (audio.ref === assetId) {
        uses.push(`${sequence.id}:${audio.element.range.start.line}:${audio.element.range.start.column}`);
      }
    }
  }

  for (const item of connected) {
    if ((item.kind === "clip" || item.kind === "image") && item.ref === assetId && !uses.includes(item.id)) {
      uses.push(item.id);
    }
  }

  return uses;
}

function collectTimelineAssetUsage(assetId: string, sequenceId: string, item: TimelineItem, uses: string[], project: ResolvedProject): void {
  if ((item.kind === "clip" || item.kind === "image") && item.ref === assetId) {
    uses.push(`${sequenceId}:${item.element.range.start.line}:${item.element.range.start.column}`);
    return;
  }

  if (item.kind === "transcript") {
    const asset = project.assets.get(assetId);
    if (asset?.transcript === item.refPath) {
      uses.push(`${sequenceId}:${item.element.range.start.line}:${item.element.range.start.column}`);
    }
  }
}

function transcriptWirings(project: ResolvedProject): TranscriptWiring[] {
  const wirings = new Map<string, TranscriptWiring>();

  function add(refPath: string, sequenceId: string, assetId?: string): void {
    const key = `${refPath}\u0000${assetId ?? ""}`;
    const existing = wirings.get(key);
    if (existing) {
      if (!existing.sequenceIds.includes(sequenceId)) {
        existing.sequenceIds.push(sequenceId);
      }
      return;
    }
    wirings.set(key, {
      refPath,
      ...(assetId !== undefined ? { assetId } : {}),
      sequenceIds: [sequenceId]
    });
  }

  for (const sequence of project.sequences.values()) {
    for (const asset of project.assets.values()) {
      if (!asset.transcript) {
        continue;
      }
      if (sequenceUsesAsset(sequence, asset.id)) {
        add(asset.transcript, sequence.id, asset.id);
      }
    }

    for (const item of sequence.storyline) {
      if (item.kind !== "transcript") {
        continue;
      }
      const asset = [...project.assets.values()].find((candidate) => candidate.transcript === item.refPath);
      add(item.refPath, sequence.id, asset?.id);
    }
  }

  return [...wirings.values()];
}

function sequenceUsesAsset(sequence: { storyline: TimelineItem[]; connected: TimelineItem[]; audio: Array<{ ref: string }> }, assetId: string): boolean {
  return [...sequence.storyline, ...sequence.connected].some((item) => (item.kind === "clip" || item.kind === "image") && item.ref === assetId) || sequence.audio.some((audio) => audio.ref === assetId);
}
