import type { Diagnostic, SourceRange } from "./types.js";

export function error(code: string, message: string, range?: SourceRange): Diagnostic {
  return range ? { code, message, severity: "error", range } : { code, message, severity: "error" };
}

export function warning(code: string, message: string, range?: SourceRange): Diagnostic {
  return range ? { code, message, severity: "warning", range } : { code, message, severity: "warning" };
}

export function hasErrors(diagnostics: Diagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === "error");
}
