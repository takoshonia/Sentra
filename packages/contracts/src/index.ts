import * as z from "zod";

/** What a run is pointed at: a local checkout and the app started from it. */
export const RunInputSchema = z.object({
  repoPath: z.string().min(1),
  appUrl: z.url(),
  startCommand: z.string().min(1),
});
export type RunInput = z.infer<typeof RunInputSchema>;

/** One verification run. Add fields here as the stages need them. */
export const RunSchema = z.object({
  id: z.string().min(1),
  input: RunInputSchema,
});
export type Run = z.infer<typeof RunSchema>;

/** Recorded on every agent step so speed and cost per run can be computed. */
export const StepMetricsSchema = z.object({
  model: z.string().min(1),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
});
export type StepMetrics = z.infer<typeof StepMetricsSchema>;

export * from "./run.js";
export * from "./dashboard.js";
export * from "./issues.js";
export * from "./cloud.js";
export * from "./cli.js";
export * from "./local-vision.js";
export * from "./model.js";
