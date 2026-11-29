import * as z from "zod";

/** What a run is pointed at: a local checkout and the app started from it. */
export const RunInputSchema = z.object({
  repoPath: z.string().min(1),
  appUrl: z.url(),
  startCommand: z.string().min(1),
});
export type RunInput = z.infer<typeof RunInputSchema>;

export * from "./run.js";
export * from "./dashboard.js";
export * from "./cloud.js";
export * from "./cli.js";
export * from "./local-vision.js";
export * from "./model.js";
