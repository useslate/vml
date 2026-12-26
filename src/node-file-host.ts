import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { loadProject as loadProjectFromHost } from "./graph.js";
import type { FileHost, ProjectGraph } from "./types.js";

export function nodeFileHost(): FileHost {
  return {
    readFile(file) {
      return readFile(file, "utf8");
    },
    resolve(from, specifier) {
      if (specifier.startsWith("file:")) {
        return fileURLToPath(specifier);
      }

      return path.resolve(path.dirname(from), specifier);
    }
  };
}

export function loadProject(entry: string, host: FileHost = nodeFileHost()): Promise<ProjectGraph> {
  return loadProjectFromHost(entry, host);
}
