import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { hostFactsSchema, loadProject, type FileHost, type HostFacts, type ProjectGraph } from "../src/index.js";

const dirname = path.dirname(fileURLToPath(import.meta.url));

export const fixtureRoot = path.join(dirname, "fixtures", "treehouse-ladder");
export const fixtureEntry = path.join(fixtureRoot, "main.vml");
export const fixtureFactsPath = path.join(fixtureRoot, "main.vml.json");

export async function loadFixture(): Promise<{ graph: ProjectGraph; facts: HostFacts }> {
  const graph = await loadProject(fixtureEntry);
  const raw: unknown = JSON.parse(await readFile(fixtureFactsPath, "utf8"));
  const facts = hostFactsSchema.parse(raw);
  return { graph, facts };
}

export function memoryHost(files: Record<string, string>, root = "/project"): FileHost {
  return {
    readFile(file) {
      const text = files[file];
      if (text === undefined) {
        throw new Error(`Missing fixture file ${file}`);
      }
      return Promise.resolve(text);
    },
    resolve(from, specifier) {
      return path.resolve(path.dirname(from), specifier);
    }
  };
}

export function projectFile(root: string, file: string): string {
  return path.join(root, file);
}
