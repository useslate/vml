import type { CompiledPlan, PlanExporter } from "./types.js";

export function exportPlan<TOutput>(plan: CompiledPlan, exporter: PlanExporter<TOutput>): TOutput {
  return exporter.export(plan);
}
