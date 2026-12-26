#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { activeOperations, agentContextMarkdown, vmlCatalog } from "./agent.js";
import { buildContext, explain, peek } from "./context.js";
import { check, compile, defaultProfile, verticalProfile, VmlCompileError } from "./compiler.js";
import { hasErrors } from "./diagnostics.js";
import { editorialDiagnostics, type ShotFiles } from "./editorial.js";
import { applySourcePatches } from "./source-patch.js";
import { exportCaptionFile, type CaptionFileFormat } from "./caption-files.js";
import { exportFcpXml, exportPremiereProject, exportPremiereXml, type NativeExportOptions, type NativeExportTarget } from "./native-export.js";
import { resolveGraph } from "./model.js";
import { loadProject } from "./node-file-host.js";
import { importPremiereSequence, premiereSequences } from "./premiere/index.js";
import { hostFactsSchema } from "./schema.js";
import { z } from "zod";
import type { AssetFacts, CompiledPlan, Diagnostic, HostFacts, ProjectGraph, Rational, VideoProfile } from "./types.js";

interface CliOptions {
  out?: string;
  facts?: string;
  target?: NativeExportTarget | CaptionFileFormat;
  mediaRoot?: string;
  sequence?: string;
  projectName?: string;
  frameRate?: Rational;
  vertical?: boolean;
  profileOverride?: boolean;
  at?: string;
  format?: "json" | "md";
  fix?: boolean;
}

async function main(argv: string[]): Promise<void> {
  const [command, entry, ...rest] = argv;
  const options = parseOptions(rest);

  if (!command || (command !== "catalog" && !entry)) {
    usage();
    process.exitCode = 1;
    return;
  }

  if (command === "catalog") {
    await writeOutput(options.out, vmlCatalog());
    return;
  }

  if (command === "import") {
    const [file] = rest.filter((value) => !value.startsWith("--"));
    if (entry !== "premiere" || !file) {
      throw new Error("import requires: premiere <project.prproj> [--sequence <uid> --out <dir>].");
    }
    // Without a sequence, list the project's sequences so the caller can choose one.
    if (!options.sequence) {
      writeJson(await premiereSequences(file));
      return;
    }
    if (!options.out) {
      throw new Error("import --sequence requires --out <dir>.");
    }
    writeJson({ out: path.resolve(options.out), ...(await importPremiereSequence(file, options.sequence, options.out)) });
    return;
  }

  let graph = await loadProject(entry!);
  const facts = await loadFacts(entry!, options.facts);

  if (command === "check") {
    let diagnostics = checkWithEditorial(graph, facts);
    // A fix can expose the next one (a shot extended to a cut now meets the next shot's
    // gap), so apply, re-check, and stop once nothing fixable is left.
    for (let pass = 0; options.fix && pass < 5 && diagnostics.some((diagnostic) => diagnostic.fix); pass += 1) {
      const result = applySourcePatches(graph, oneFixPerElement(diagnostics));
      for (const [file, text] of Object.entries(result.files)) await writeFile(file, text);
      graph = await loadProject(entry!);
      diagnostics = checkWithEditorial(graph, facts);
    }
    writeJson({ diagnostics });
    process.exitCode = hasErrors(diagnostics) ? 1 : 0;
    return;
  }

  if (command === "compile") {
    try {
      const plan = compile(graph, facts, profile(options));
      await writeOutput(options.out, plan);
    } catch (cause) {
      handleError(cause);
    }
    return;
  }

  if (command === "export") {
    try {
      const plan = compile(graph, facts, profile(options));
      const exportOptions = nativeExportOptions(options);
      const target = options.target ?? "fcpxml";
      if (target === "srt" || target === "vtt") {
        const result = exportCaptionFile(plan, target, exportOptions.sequenceId ? { sequenceId: exportOptions.sequenceId } : {});
        await writeText(options.out, result.content);
        return;
      }
      const footage = await localFootage(plan, options.mediaRoot ?? path.dirname(entry!));
      exportOptions.assetSrc = footage.src;
      exportOptions.assetFacts = footage.facts;
      if (target === "fcpxml") {
        const result = exportFcpXml(plan, exportOptions);
        writeUnsupported([...result.unsupported, ...footage.notes]);
        await writeText(options.out, result.content);
        return;
      }
      if (target === "premiere-xml") {
        const result = exportPremiereXml(plan, exportOptions);
        writeUnsupported([...result.unsupported, ...footage.notes]);
        await writeText(options.out, result.content);
        return;
      }
      const result = exportPremiereProject(plan, exportOptions);
      writeUnsupported([...result.unsupported, ...footage.notes]);
      await writeBinary(options.out, result.content);
    } catch (cause) {
      handleError(cause);
    }
    return;
  }

  if (command === "context") {
    const context = buildContext(graph, facts);
    if (options.format === "md") {
      await writeText(options.out, agentContextMarkdown(graph, context));
      return;
    }
    await writeOutput(options.out, context);
    return;
  }

  if (command === "ops") {
    if (!options.at) {
      throw new Error("ops requires --at <time>.");
    }
    try {
      const plan = compile(graph, facts, profile(options));
      const sequence = options.sequence ?? "main";
      await writeOutput(options.out, {
        at: options.at,
        sequence,
        sourceHash: plan.sourceHash,
        planHash: plan.planHash,
        ops: activeOperations(plan, sequence, options.at)
      });
    } catch (cause) {
      handleError(cause);
    }
    return;
  }

  if (command === "peek") {
    const [asset, range] = rest.filter((value) => !value.startsWith("--"));
    if (!asset || !range) {
      throw new Error("peek requires <asset> <range>.");
    }
    await writeOutput(options.out, peek(buildContext(graph, facts), asset, range));
    return;
  }

  if (command === "explain") {
    const [id] = rest.filter((value) => !value.startsWith("--"));
    if (!id) {
      throw new Error("explain requires <hook-or-node-id>.");
    }
    await writeOutput(options.out, explain(buildContext(graph, facts), id));
    return;
  }

  usage();
  process.exitCode = 1;
}

// Two fixes can rewrite the same attribute of one element (a shot that ends just before one
// cut and starts just after another); apply the first and let the next pass re-measure.
function oneFixPerElement(diagnostics: Diagnostic[]) {
  const seen = new Set<string>();
  return diagnostics.flatMap((diagnostic) => {
    const key = diagnostic.range ? `${diagnostic.range.file}:${diagnostic.range.start.offset}` : diagnostic.code;
    if (!diagnostic.fix || seen.has(key)) return [];
    seen.add(key);
    return diagnostic.fix;
  });
}

// Source diagnostics, plus the compiler's and the editorial warnings measured on the compiled
// timeline when the project compiles.
function checkWithEditorial(graph: ProjectGraph, facts: HostFacts): Diagnostic[] {
  const project = projectConfig(graph.entry);
  const profile = project.profile ?? defaultProfile;
  const diagnostics = check(graph, facts, profile);
  if (hasErrors(diagnostics)) return diagnostics;
  const plan = compile(graph, facts, profile);
  return [...(plan.diagnostics ?? []), ...editorialDiagnostics(plan, facts, shotFiles(graph, facts, project))];
}

// Which declared assets have no file in the project's folder, the same test a workspace makes of its media, and the
// sequence the project plays when it names one that is not its main cut's own, as the render reads it.
function shotFiles(graph: ProjectGraph, facts: HostFacts, project: ProjectConfig): ShotFiles {
  const assets = [...resolveGraph(graph, facts, project.profile ?? defaultProfile).assets.values()];
  const root = path.dirname(graph.entry);
  const main = path.resolve(root, project.entry || "main.vml") === path.resolve(graph.entry);
  return {
    assets,
    missing: new Set(assets.filter((asset) => !existsSync(path.resolve(root, asset.file))).map((asset) => asset.id)),
    ...(main && project.sequenceId ? { sequenceId: project.sequenceId } : {})
  };
}

interface ProjectConfig {
  entry?: string;
  sequenceId?: string;
  profile?: VideoProfile;
}

function projectConfig(entry: string): ProjectConfig {
  const file = path.join(path.dirname(entry), ".vml", "project.json");
  if (!existsSync(file)) return {};
  // A file that holds `null` names nothing, as Slate reads it.
  return (JSON.parse(readFileSync(file, "utf8")) as ProjectConfig | null) ?? {};
}

function parseOptions(args: string[]): CliOptions {
  const options: CliOptions = {};

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--out") {
      const value = args[index + 1];
      if (!value) {
        throw new Error("--out requires a path.");
      }
      options.out = value;
      index += 1;
      continue;
    }

    if (arg === "--fix") {
      options.fix = true;
      continue;
    }

    if (arg === "--facts") {
      const value = args[index + 1];
      if (!value) {
        throw new Error("--facts requires a path.");
      }
      options.facts = value;
      index += 1;
      continue;
    }

    if (arg === "--target") {
      const value = args[index + 1];
      if (!isExportTarget(value)) {
        throw new Error("--target requires fcpxml, premiere-xml, premiere-project, srt, or vtt.");
      }
      options.target = value;
      index += 1;
      continue;
    }

    if (arg === "--media-root") {
      const value = args[index + 1];
      if (!value) {
        throw new Error("--media-root requires a path.");
      }
      options.mediaRoot = value;
      index += 1;
      continue;
    }

    if (arg === "--sequence") {
      const value = args[index + 1];
      if (!value) {
        throw new Error("--sequence requires an id.");
      }
      options.sequence = value;
      index += 1;
      continue;
    }

    if (arg === "--project-name") {
      const value = args[index + 1];
      if (!value) {
        throw new Error("--project-name requires a value.");
      }
      options.projectName = value;
      index += 1;
      continue;
    }

    if (arg === "--frame-rate") {
      const value = args[index + 1];
      if (!value) {
        throw new Error("--frame-rate requires a value.");
      }
      options.frameRate = parseFrameRate(value);
      options.profileOverride = true;
      index += 1;
      continue;
    }

    if (arg === "--vertical") {
      options.vertical = true;
      options.profileOverride = true;
      continue;
    }

    if (arg === "--at") {
      const value = args[index + 1];
      if (!value) {
        throw new Error("--at requires a time.");
      }
      options.at = value;
      index += 1;
      continue;
    }

    if (arg === "--format") {
      const value = args[index + 1];
      if (value === "md" || value === "markdown") {
        options.format = "md";
        index += 1;
        continue;
      }
      if (value !== "short_form" && value !== "long_form" && value !== "json") {
        throw new Error("--format requires short_form, long_form, json, md, or markdown.");
      }
      if (value === "json") {
        options.format = "json";
      } else {
        options.vertical = value === "short_form";
        options.profileOverride = true;
      }
      index += 1;
      continue;
    }

  }

  return options;
}

async function loadFacts(entry: string, explicitPath: string | undefined): Promise<HostFacts> {
  const factsPath = explicitPath ?? entry.replace(/\.vml$/, ".vml.json");
  if (!existsSync(factsPath)) {
    return {};
  }

  const raw: unknown = JSON.parse(await readFile(factsPath, "utf8"));
  return hostFactsSchema.parse(raw);
}

async function writeOutput(out: string | undefined, value: unknown): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await writeText(out, text);
}

async function writeText(out: string | undefined, text: string): Promise<void> {
  if (!out) {
    process.stdout.write(text);
    return;
  }

  await writeFile(path.resolve(out), text);
}

async function writeBinary(out: string | undefined, value: Uint8Array): Promise<void> {
  if (!out) {
    process.stdout.write(value);
    return;
  }

  await writeFile(path.resolve(out), value);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function writeUnsupported(unsupported: string[]): void {
  if (unsupported.length > 0) {
    process.stderr.write(`${JSON.stringify({ unsupported }, null, 2)}\n`);
  }
}

function nativeExportOptions(options: CliOptions): NativeExportOptions {
  const out: NativeExportOptions = {};
  if (options.sequence) {
    out.sequenceId = options.sequence;
  }
  if (options.projectName) {
    out.projectName = options.projectName;
  }
  if (options.mediaRoot) {
    out.mediaRoot = options.mediaRoot;
  }
  return out;
}

/**
 * The footage the cut plays, as an editing app opens it. A Slate project plays its footage through links in its
 * `media/` folder, often to a lighter copy made for editing; the export names the creator's own file, which the copy's
 * record says it was made from, and states that file's own size, which Premiere scales it from.
 */
async function localFootage(plan: CompiledPlan, root: string) {
  const files = new Map(plan.sequences.flatMap(({ operations }) => operations.flatMap(({ source }) => (source ? [[source.assetId, source.file] as const] : []))));
  const src: Record<string, string> = {};
  const facts: Record<string, AssetFacts> = {};
  const notes: string[] = [];
  const waiting = [...files];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [id, name] = next;
      const file = await realpath(path.resolve(root, name)).catch(() => undefined);
      if (!file) continue;
      const original = await originalOf(file);
      src[id] = original ?? file;
      if (!original && path.basename(path.dirname(file)) === "proxies") {
        notes.push(`${id} is exported as its lighter copy: its original is not on this Mac.`);
      }
      const read = await sourceFacts(src[id]);
      if (read) facts[id] = read;
      else notes.push(`${id} could not be read for its size: check how large its picture is after importing.`);
    }
  }));
  return { src, facts, notes };
}

const probeSchema = z.object({
  streams: z.array(z.object({
    codec_type: z.string().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    channels: z.number().optional(),
    sample_rate: z.coerce.number().optional(),
    disposition: z.object({ attached_pic: z.number().optional() }).optional(),
    side_data_list: z.array(z.object({ rotation: z.number().optional() })).optional()
  }))
});

/** What an editing app needs of a file, read by the ffprobe Slate's tools carry. A phone's upright video is stored on its side. */
async function sourceFacts(file: string): Promise<AssetFacts | undefined> {
  const probe = await promisify(execFile)("ffprobe", ["-v", "error", "-show_streams", "-of", "json", file]).catch(() => undefined);
  if (!probe) return undefined;
  const { streams } = probeSchema.parse(JSON.parse(probe.stdout));
  const video = streams.find((stream) => stream.codec_type === "video" && !stream.disposition?.attached_pic);
  const audio = streams.find((stream) => stream.codec_type === "audio");
  const onItsSide = video?.side_data_list?.some(({ rotation }) => rotation !== undefined && Math.abs(rotation) % 180 === 90);
  return {
    hasVideo: video !== undefined,
    hasAudio: audio !== undefined,
    ...(video?.width && video.height ? (onItsSide ? { width: video.height, height: video.width } : { width: video.width, height: video.height }) : {}),
    ...(audio ? { audioStreams: [{ index: 0, sampleRate: audio.sample_rate, channels: audio.channels }] } : {})
  };
}

const copyRecordSchema = z.object({ source: z.object({ path: z.string() }) });

/** The file a working copy was made from, when its record can be read and that file is here. */
async function originalOf(copy: string): Promise<string | undefined> {
  return readFile(`${copy}.json`, "utf8")
    .then((record) => realpath(copyRecordSchema.parse(JSON.parse(record)).source.path))
    .catch(() => undefined);
}

function profile(options: CliOptions): VideoProfile {
  const base = options.vertical ? verticalProfile : defaultProfile;
  if (options.frameRate) {
    return { ...base, frameRate: options.frameRate };
  }
  return options.profileOverride ? { ...base } : base;
}

function parseFrameRate(value: string): Rational {
  const [rawNum, rawDen, extra] = value.split("/");
  if (!rawNum || extra !== undefined) {
    throw new Error("--frame-rate must be an integer or num/den.");
  }

  const num = Number(rawNum);
  const den = rawDen === undefined ? 1 : Number(rawDen);
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) {
    throw new Error("--frame-rate must be a positive integer or num/den.");
  }

  return { num, den };
}

function isExportTarget(value: string | undefined): value is NativeExportTarget | CaptionFileFormat {
  return value === "fcpxml" || value === "premiere-xml" || value === "premiere-project" || value === "srt" || value === "vtt";
}

function handleError(cause: unknown): void {
  if (cause instanceof VmlCompileError) {
    writeJson({ diagnostics: cause.diagnostics });
    process.exitCode = 1;
    return;
  }

  throw cause;
}

function usage(): void {
  process.stderr.write("Usage: vml <catalog|check|compile|context|ops|peek|explain|export> <entry.vml> [args]\n");
  process.stderr.write("  check [--fix]   report problems; --fix applies each warning's proposed edit\n");
  process.stderr.write("  import premiere <project.prproj> [--sequence <uid> --out <dir>]   read a finished Premiere edit as a VML reference\n");
}

main(process.argv.slice(2)).catch((cause: unknown) => {
  process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
  process.exitCode = 1;
});
