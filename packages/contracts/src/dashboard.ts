import * as z from "zod";
import {
  BugNoteSchema,
  FindingRowSchema,
  FixRecordSchema,
  AgentSchema,
  PlanPreviewSchema,
  RunMetricsSchema,
  RunPhaseSchema,
  TerminalStateSchema,
  RunRecordSchema,
  RunResourcesSchema,
  StepLogEntrySchema,
  TriageResultSchema,
  VerifyStateSchema,
} from "./run.js";

/**
 * Dashboard read model. `apps/api` builds these from the run folder (every file parsed with the
 * run contracts) and the dashboard parses them again at the network boundary.
 */

/** One row of `GET /runs`. `endedState` is null while the run is still active. */
export const RunListItemSchema = z.object({
  runId: z.string().min(1),
  name: z.string().min(1),
  appUrl: z.url(),
  phase: RunPhaseSchema,
  startedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  endedState: TerminalStateSchema.nullable(),
});
export type RunListItem = z.infer<typeof RunListItemSchema>;

export const RunListSchema = z.array(RunListItemSchema);
export type RunList = z.infer<typeof RunListSchema>;

/** `findings.md` rows per agent. Empty array when that agent has not written findings. */
export const RunFindingsSchema = z.object({
  functional: z.array(FindingRowSchema),
  chaos: z.array(FindingRowSchema),
  visual: z.array(FindingRowSchema),
});
export type RunFindings = z.infer<typeof RunFindingsSchema>;

/** Bug list entry derived from a `BugNote`: id, title, severity and status. */
export const RunBugSchema = z.object({
  id: BugNoteSchema.shape.frontmatter.shape.id,
  title: BugNoteSchema.shape.body.shape.title,
  severity: BugNoteSchema.shape.frontmatter.shape.severity,
  status: BugNoteSchema.shape.frontmatter.shape.status,
});
export type RunBug = z.infer<typeof RunBugSchema>;

/** When one browser context was open (`resources.json`). `closedAt` is null while it is still open. */
export const BrowserContextSpanSchema = z.object({
  openedAt: RunResourcesSchema.shape.contexts.element.shape.openedAt,
  closedAt: RunResourcesSchema.shape.contexts.element.shape.closedAt,
});
export type BrowserContextSpan = z.infer<typeof BrowserContextSpanSchema>;

/** One execution of `plan.json`, listed before it runs so the dashboard can show it as queued. */
export const PlannedExecutionSchema = z.object({
  executionKey: z.string().min(1),
  agent: AgentSchema,
  /** Profile id of the frozen profile (a built-in id for hand-written tests). */
  profileId: z.string().min(1),
  /** Set on a generated route auto-check: the page it opens. Null for hand-written executions. */
  autoCheck: z.object({ url: z.url() }).nullable().default(null),
});
export type PlannedExecution = z.infer<typeof PlannedExecutionSchema>;

/** `GET /runs/:id`. */
export const RunDetailSchema = z.object({
  record: RunRecordSchema,
  metrics: RunMetricsSchema.nullable(),
  findings: RunFindingsSchema,
  bugs: z.array(RunBugSchema),
  triage: z.array(TriageResultSchema),
  /** Keyed by bug id. A bug without an entry has not reached verification. */
  verifyStates: z.record(z.string(), VerifyStateSchema),
  fixes: z.array(FixRecordSchema),
  /** Every browser context the run opened (calibration, map and tests included). Empty when `resources.json` is unreadable. */
  browserContexts: z.array(BrowserContextSpanSchema).default([]),
  /** Executions of `plan.json` in plan order. Empty until the plan is compiled. */
  plannedExecutions: z.array(PlannedExecutionSchema).default([]),
  /** The auto-check plan preview while the run pauses for approval; null before or without one. */
  preview: PlanPreviewSchema.nullable().default(null),
});
export type RunDetail = z.infer<typeof RunDetailSchema>;

/** SSE payload of `GET /runs/:id/events`: one `steps.jsonl` line plus its 0-based position. */
export const RunEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  entry: StepLogEntrySchema,
});
export type RunEvent = z.infer<typeof RunEventSchema>;

/**
 * `POST /api/local/plan` on the CLI's loopback stack: the dashboard's decision on a plan preview.
 * Absent `pages` keeps every page, absent `profileIds` keeps every profile; hand-written executions
 * are always kept.
 */
export const LocalPlanDecisionRequestSchema = z.object({
  runId: z.string().min(1),
  decision: z.enum(["approve", "cancel"]),
  pages: z.array(z.string().min(1)).optional(),
  profileIds: z.array(z.string().min(1)).optional(),
});
export type LocalPlanDecisionRequest = z.infer<typeof LocalPlanDecisionRequestSchema>;

/** The runner's `plan decide` answer, proxied unchanged to the dashboard. */
export const LocalPlanDecisionResponseSchema = z.object({
  preview: PlanPreviewSchema,
  keptExecutionKeys: z.array(z.string().min(1)),
});
export type LocalPlanDecisionResponse = z.infer<typeof LocalPlanDecisionResponseSchema>;
