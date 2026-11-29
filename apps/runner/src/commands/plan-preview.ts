import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { PlanPreviewSchema, RouteMapSchema, ScenarioPlanSchema } from "@sentra/contracts";
import type { PlanPreview, PlanPreviewPage, RouteMap, ScenarioPlan } from "@sentra/contracts";
import { renderScenarioPlan } from "../map/scenario-plan";
import type { RunPaths } from "../run/run-folder";
import { writeJsonAtomic } from "../run/run-folder";
import type { CommandHandler } from "./registry";

/**
 * Plan preview: after mapping and plan compile the runner publishes the pages it found and pauses briefly so
 * the dashboard can drop pages or customer types. The pause is bounded by `PLAN_PREVIEW_TTL_MS`; after it the
 * runner approves everything itself, so a terminal or CI run never blocks. Auto-checks only: a hand-written
 * plan is never filtered, and `cancel` never rewrites the plan.
 */

export const PLAN_PREVIEW_TTL_MS = 5_000;

const SCREEN_NAMES: Record<string, string> = { "desktop-baseline": "Desktop", "mobile-layout": "Mobile" };

export interface PlanPreviewBuildParams {
  runId: string;
  plan: ScenarioPlan;
  now: Date;
  ttlMs: number;
}

function pathnameOf({ url }: { url: string }): string {
  return new URL(url).pathname;
}

/** Pages from the plan's auto-check executions, grouped by pathname, plus their profiles and count. */
export function buildPlanPreview({ runId, plan, now, ttlMs }: PlanPreviewBuildParams): PlanPreview {
  const pagesByPathname = new Map<string, PlanPreviewPage>();
  const profileIds = new Set<string>();
  let checks = 0;
  for (const execution of plan.executions) {
    if (execution.autoCheck === undefined) {
      continue;
    }
    checks += 1;
    profileIds.add(execution.profile.id);
    const page = pathnameOf({ url: execution.autoCheck.url });
    const existing = pagesByPathname.get(page);
    if (existing === undefined) {
      pagesByPathname.set(page, { page, url: execution.autoCheck.url, executionKeys: [execution.executionKey] });
    } else {
      existing.executionKeys.push(execution.executionKey);
    }
  }
  return PlanPreviewSchema.parse({
    runId,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    state: "waiting",
    pages: [...pagesByPathname.values()].sort((left, right) => left.page.localeCompare(right.page)),
    profileIds: [...profileIds].sort(),
    checks,
    approvedExecutionKeys: null,
    decidedAt: null,
  });
}

export interface PlanDecisionParams {
  plan: ScenarioPlan;
  decision: "approve" | "cancel";
  /** Pathnames to keep; absent keeps every page. */
  pages?: string[] | undefined;
  /** Profile ids to keep; absent keeps every profile. */
  profileIds?: string[] | undefined;
}

export type PlanDecision =
  | { ok: true; plan: ScenarioPlan; keptExecutionKeys: string[] }
  | { ok: false; code: "plan-decision-empty"; message: string };

/**
 * Applies a decision to the plan. An approval keeps hand-written executions always and auto-checks only when
 * their page and profile are kept; a cancellation keeps nothing and leaves the plan alone.
 */
export function applyPlanDecision({ plan, decision, pages, profileIds }: PlanDecisionParams): PlanDecision {
  if (decision === "cancel") {
    return { ok: true, plan, keptExecutionKeys: [] };
  }
  const pageFilter = pages === undefined ? null : new Set(pages);
  const profileFilter = profileIds === undefined ? null : new Set(profileIds);
  const executions = plan.executions.filter((execution) => {
    if (execution.autoCheck === undefined) {
      return true;
    }
    if (pageFilter !== null && !pageFilter.has(pathnameOf({ url: execution.autoCheck.url }))) {
      return false;
    }
    return profileFilter === null || profileFilter.has(execution.profile.id);
  });
  if (executions.length === 0) {
    return { ok: false, code: "plan-decision-empty", message: "this decision keeps no execution; the plan is unchanged" };
  }
  return { ok: true, plan: { ...plan, executions }, keptExecutionKeys: executions.map((execution) => execution.executionKey) };
}

export interface DecidedPreviewParams {
  preview: PlanPreview;
  decision: "approve" | "cancel";
  keptExecutionKeys: string[];
  now: Date;
}

/** The preview after a decision; a cancellation never records approved keys. */
export function decidedPreview({ preview, decision, keptExecutionKeys, now }: DecidedPreviewParams): PlanPreview {
  return PlanPreviewSchema.parse({
    ...preview,
    state: decision === "approve" ? "approved" : "cancelled",
    approvedExecutionKeys: decision === "approve" ? keptExecutionKeys : null,
    decidedAt: now.toISOString(),
  });
}

/** `Desktop + Mobile`, or only the screen that applies. */
export function profileScreenLabel({ profileIds }: { profileIds: string[] }): string | null {
  const names = ["desktop-baseline", "mobile-layout"].flatMap((id) => (profileIds.includes(id) ? [SCREEN_NAMES[id] ?? id] : []));
  const extra = profileIds.filter((id) => !(id in SCREEN_NAMES)).sort();
  return [...names, ...extra].length === 0 ? null : [...names, ...extra].join(" + ");
}

/** The single line the composite prints: `Found N pages · M checks (Desktop + Mobile)`. */
export function describePlanPreview({ preview }: { preview: PlanPreview }): string {
  const screens = profileScreenLabel({ profileIds: preview.profileIds });
  return screens === null
    ? `Found ${preview.pages.length} pages · ${preview.checks} checks`
    : `Found ${preview.pages.length} pages · ${preview.checks} checks (${screens})`;
}

/** What the handlers need from the run manager; `RunManager` satisfies it. */
export interface PlanPreviewRunAccess {
  locateRun(params: { runId: string }): { paths: RunPaths } | null;
}

async function readPlan({ paths }: { paths: RunPaths }): Promise<ScenarioPlan> {
  return ScenarioPlanSchema.parse(JSON.parse(await readFile(paths.planJson, "utf8")));
}

async function readRouteMap({ paths }: { paths: RunPaths }): Promise<RouteMap> {
  return RouteMapSchema.parse(JSON.parse(await readFile(paths.routesJson, "utf8")));
}

/** A missing or unreadable preview is rebuilt, never fatal: a corrupted file must not wedge the run. */
async function readPreview({ paths }: { paths: RunPaths }): Promise<PlanPreview | null> {
  try {
    return PlanPreviewSchema.parse(JSON.parse(await readFile(paths.planPreviewJson, "utf8")));
  } catch {
    return null;
  }
}

async function writeMarkdown({ path, text }: { path: string; text: string }): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, "utf8");
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export function createPlanPreviewHandler(runs: PlanPreviewRunAccess, now: () => Date = () => new Date()): CommandHandler<"plan preview"> {
  return async (request) => {
    const location = runs.locateRun({ runId: request.runId });
    if (location === null) {
      return { ok: false, error: { code: "unknown-run", message: `Unknown run ${request.runId}` } };
    }
    try {
      const existing = await readPreview({ paths: location.paths });
      if (existing !== null) {
        return { ok: true, result: { preview: existing } };
      }
      const plan = await readPlan({ paths: location.paths });
      const preview = buildPlanPreview({ runId: request.runId, plan, now: now(), ttlMs: PLAN_PREVIEW_TTL_MS });
      writeJsonAtomic({ path: location.paths.planPreviewJson, value: preview });
      return { ok: true, result: { preview } };
    } catch (error) {
      return { ok: false, error: { code: "invalid-plan-artifact", message: error instanceof Error ? error.message : String(error) } };
    }
  };
}

/**
 * Applies the dashboard's decision. Idempotent: an already decided preview is returned unchanged, a
 * cancellation always wins, and deciding after the pause expired is the same automatic approval.
 */
export function createPlanDecideHandler(runs: PlanPreviewRunAccess, now: () => Date = () => new Date()): CommandHandler<"plan decide"> {
  return async (request) => {
    const location = runs.locateRun({ runId: request.runId });
    if (location === null) {
      return { ok: false, error: { code: "unknown-run", message: `Unknown run ${request.runId}` } };
    }
    try {
      const plan = await readPlan({ paths: location.paths });
      const existing = await readPreview({ paths: location.paths });
      const preview = existing ?? buildPlanPreview({ runId: request.runId, plan, now: now(), ttlMs: PLAN_PREVIEW_TTL_MS });
      if (preview.runId !== request.runId) {
        return { ok: false, error: { code: "invalid-plan-artifact", message: `preview.json belongs to run ${preview.runId}` } };
      }
      if (preview.state === "cancelled") {
        return { ok: true, result: { preview, keptExecutionKeys: [] } };
      }
      if (preview.state === "approved") {
        return { ok: true, result: { preview, keptExecutionKeys: preview.approvedExecutionKeys ?? [] } };
      }
      const decided = applyPlanDecision({ plan, decision: request.decision, pages: request.pages, profileIds: request.profileIds });
      if (!decided.ok) {
        return { ok: false, error: { code: decided.code, message: decided.message } };
      }
      if (request.decision === "approve") {
        // Validate and render before touching plan.json, so a broken render never leaves a half-applied plan.
        const filtered = ScenarioPlanSchema.parse(decided.plan);
        const markdown = renderScenarioPlan({ plan: filtered, routeMap: await readRouteMap({ paths: location.paths }) });
        writeJsonAtomic({ path: location.paths.planJson, value: filtered });
        await writeMarkdown({ path: location.paths.planMd, text: markdown });
      }
      const next = decidedPreview({ preview, decision: request.decision, keptExecutionKeys: decided.keptExecutionKeys, now: now() });
      writeJsonAtomic({ path: location.paths.planPreviewJson, value: next });
      return { ok: true, result: { preview: next, keptExecutionKeys: decided.keptExecutionKeys } };
    } catch (error) {
      return { ok: false, error: { code: "invalid-plan-artifact", message: error instanceof Error ? error.message : String(error) } };
    }
  };
}
