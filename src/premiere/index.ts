import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { PremiereImportError, readPremiereProject } from "./document.js";
import { annotationsSchema, type ReferenceAnnotations } from "./manifest.js";
import { buildReference } from "./reference.js";
import { SEQUENCES } from "../sequence-files.js";
import { sequenceCandidates, type PremiereCandidate, type PremiereUnsupported } from "./timeline.js";

export { PremiereImportError } from "./document.js";

/** The sequences in a Premiere project, most likely edit first. */
export async function premiereSequences(file: string): Promise<{ sequences: PremiereCandidate[] }> {
  return { sequences: sequenceCandidates(await readPremiereProject(file)) };
}

/** The annotations kept in a reference's folder, when it has any. */
async function readAnnotations(out: string): Promise<ReferenceAnnotations | undefined> {
  const file = path.join(out, "annotations.json");
  if (!existsSync(file)) return undefined;
  const parsed = annotationsSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
  if (!parsed.success) throw new PremiereImportError(`${file} is not a reference's annotations: ${parsed.error.message}`);
  return parsed.data;
}

/**
 * Writes sequence `uid` of the project at `file` into `out` as an editing reference. An
 * `annotations.json` already in `out` is folded in, so importing again keeps what was added.
 */
export async function importPremiereSequence(file: string, uid: string, out: string): Promise<{ files: string[]; unsupported: PremiereUnsupported[] }> {
  const document = await readPremiereProject(file);
  const reference = buildReference(document, uid, {
    project: path.basename(file),
    annotations: await readAnnotations(out),
    resolveMedia(source) {
      // Projects move with their footage, so the path relative to the project outlives the
      // absolute one it was saved with. A project saved on Windows writes both with backslashes.
      const relativePath = /^[A-Za-z]:\\|^\\\\/.test(source.path) ? source.relativePath?.replaceAll("\\", "/") : source.relativePath;
      const beside = relativePath ? path.resolve(path.dirname(file), relativePath) : undefined;
      if (beside && existsSync(beside)) return { file: beside, found: true };
      return { file: source.path, found: existsSync(source.path) };
    }
  });
  // The sequences an edit is cut from are written fresh, so none from an earlier import is
  // left beside them.
  await rm(path.join(out, SEQUENCES), { recursive: true, force: true });
  for (const [name, contents] of reference.files) {
    const target = path.join(out, name);
    await mkdir(path.dirname(target), { recursive: true });
    // Moved into place whole, so an import that is interrupted leaves no half-written file for
    // the library to trip over.
    await writeFile(`${target}.part`, contents);
    await rename(`${target}.part`, target);
  }
  return { files: [...reference.files.keys()], unsupported: reference.unsupported };
}
