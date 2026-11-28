import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import type { Page } from "playwright";
import type { FindingStatus, FixtureDeclaration, PlanExecution, ScenarioAction, ScenarioTarget, StepLogEntry, VisualIssue } from "@sentra/contracts";
import type { StepExecutor, StepIdentity } from "../browser/execute-step";
import { assessProfile } from "../browser/profiles";
import type { SessionManager } from "../browser/session-manager";
import type { ScenarioRunState } from "../commands/scenario-run";
import type { ActiveRunView } from "../run/run-manager";
import { SchedulerError } from "../run/scheduler";
import type { SlotLease, SlotWorkClass } from "../run/scheduler";
import { buildVisualIssues, clearHighlights, drawHighlights, runGeometryChecks, thresholdSummary, viewportCaveat, VISUAL_THRESHOLDS } from "./checks";
import type { RawGeometryResult } from "./checks";
import { appendGeometryEvidence, geometryEvidencePath } from "./geometry-evidence";

/**
 * Visual agent: for each planned visual execution (fixed key, frozen profile, one route) open a fresh context under that
 * profile with A's step executor (setup + actions reach the page, one step-log line and screenshot per page load), run the
 * deterministic geometry checks, then log one check step whose screenshot highlights the offenders. Only executions named by
 * the plan run; nothing is inferred from the engine or profile.
 */

export interface VisualExecutionResult {
  executionKey: string;
  /** Attempt id in `steps.jsonl`; null when the execution never started an attempt. */
  attemptId: string | null;
  status: FindingStatus;
  issues: VisualIssue[];
  /** One findings.md Observed cell. */
  observed: string;
  /** Screenshot paths relative to the run folder. */
  evidence: string[];
}

export interface RunVisualParams {
  executions: PlanExecution[];
  run: ActiveRunView;
  sessions: SessionManager;
  executor: StepExecutor;
  attempts: ScenarioRunState;
  /** Plan executions that must finish before adverse work (the plan's whole baseline set). */
  baselineKeys: string[];
  /** Replay target (P8 baseline/patched instance). Omitted = the run's dev target. */
  target?: ScenarioTarget;
}

const NO_USAGE = { inputTokens: null, outputTokens: null, costUsd: null } as const;
const FULL_PAGE_TIMEOUT_MS = 15_000;
const MAX_LISTED_ISSUES = 3;
const DYNAMIC_SEGMENT = /(^|\/)(:[A-Za-z_]|\[[^\]]+\]|\{[^}]+\}|\*)/;

function workClassFor({ execution }: { execution: PlanExecution }): SlotWorkClass {
  return execution.profile.id === "desktop-baseline" ? "baseline" : "adverse";
}

type VisualExecutionBody = Omit<VisualExecutionResult, "attemptId">;
interface AttemptHolder { attemptId: string | null }

function result({ execution, status, observed, issues = [], evidence = [] }: { execution: PlanExecution; status: FindingStatus; observed: string; issues?: VisualIssue[]; evidence?: string[] }): VisualExecutionBody {
  return { executionKey: execution.executionKey, status, issues, observed, evidence };
}

function blocked({ execution, reason, evidence = [] }: { execution: PlanExecution; reason: string; evidence?: string[] }): VisualExecutionBody {
  return result({ execution, status: "BLOCKED", observed: `BLOCKED: ${reason}`, evidence });
}

type RouteResolution = { ok: true; path: string } | { ok: false; reason: string };

/** The concrete page an execution checks: its last `open` action. Dynamic or missing paths are Blocked, never guessed. */
function resolveRoute({ execution }: { execution: PlanExecution }): RouteResolution {
  const opens = [...execution.setup, ...execution.actions].flatMap((action) => (action.kind === "open" ? [action.path] : []));
  const path = opens.at(-1);
  if (path === undefined) {
    return { ok: false, reason: "plan has no concrete open path for this visual execution" };
  }
  const pathname = path.split(/[?#]/)[0] ?? path;
  if (DYNAMIC_SEGMENT.test(pathname)) {
    return { ok: false, reason: `route ${path} is dynamic and the plan gives no concrete URL` };
  }
  return { ok: true, path };
}

function screenshotPathOf({ entry }: { entry: StepLogEntry }): string | null {
  return entry.screenshot.status === "captured" ? entry.screenshot.path : null;
}

function describeCounts({ issues }: { issues: VisualIssue[] }): string {
  const counts = new Map<string, number>();
  for (const issue of issues) {
    counts.set(issue.kind, (counts.get(issue.kind) ?? 0) + 1);
  }
  return [...counts.entries()].map(([kind, count]) => `${count} ${kind}`).join(", ");
}

function failObserved({ issues, route, width, notes }: { issues: VisualIssue[]; route: string; width: number; notes: string[] }): string {
  const listed = issues.slice(0, MAX_LISTED_ISSUES).map((issue) => `${issue.kind} ${issue.selector}: ${issue.detail}`);
  const more = issues.length > MAX_LISTED_ISSUES ? [`+${issues.length - MAX_LISTED_ISSUES} more in the step log screenshot`] : [];
  return [`FAIL: ${describeCounts({ issues })} at ${route}, ${width}px`, ...listed, ...more, ...notes].join("; ");
}

async function capturePageForCheck({ page, boxes }: { page: Page; boxes: VisualIssue["box"][] }): Promise<Buffer> {
  if (boxes.length > 0) {
    await drawHighlights({ page, boxes });
  }
  try {
    return await page.screenshot({ type: "png", fullPage: true, timeout: FULL_PAGE_TIMEOUT_MS });
  } finally {
    if (boxes.length > 0) {
      await clearHighlights({ page }).catch(() => undefined);
    }
  }
}

export interface CheckOneParams {
  execution: PlanExecution;
  run: ActiveRunView;
  sessions: SessionManager;
  executor: StepExecutor;
  attempts: ScenarioRunState;
  target?: ScenarioTarget;
}

async function checkOneExecution(params: CheckOneParams): Promise<VisualExecutionResult> {
  const holder: AttemptHolder = { attemptId: null };
  const body = await checkOneExecutionBody({ ...params, holder });
  return { ...body, attemptId: holder.attemptId };
}

async function checkOneExecutionBody({ execution, run, sessions, executor, attempts, target, holder }: CheckOneParams & { holder: AttemptHolder }): Promise<VisualExecutionBody> {
  if (execution.support.status === "blocked") {
    return blocked({ execution, reason: execution.support.reason });
  }
  if (execution.support.status === "untested") {
    return result({ execution, status: "SKIPPED", observed: `SKIPPED: untested, ${execution.support.reason}` });
  }
  if (execution.fixture.required) {
    return blocked({ execution, reason: "visual checks are read-only and start no fixture instance, but the plan requires one" });
  }
  const route = resolveRoute({ execution });
  if (!route.ok) {
    return blocked({ execution, reason: route.reason });
  }
  const fixture: FixtureDeclaration = { declared: false };
  const assessment = assessProfile({ profile: execution.profile, fixture });
  if (assessment.status === "rejected") {
    return blocked({ execution, reason: `${assessment.code}: ${assessment.reason}` });
  }

  const { limits } = run;
  const actionTimeoutMs = Math.min(execution.timings.actionTimeoutMs, limits.limits.actionTimeoutMs);
  let lease: SlotLease;
  try {
    lease = await run.scheduler.acquire({ workClass: workClassFor({ execution }), signal: limits.signal, waitTimeoutMs: limits.limits.startupTimeoutMs });
  } catch (error) {
    if (error instanceof SchedulerError) {
      return blocked({ execution, reason: `no browser slot: ${error.message}` });
    }
    throw error;
  }

  const targetInstance = target?.targetInstance ?? "dev";
  const targetBaseUrl = target?.baseUrl ?? run.config.appUrl;
  const evidence: string[] = [];
  let sessionId: string | null = null;
  const relativeEvidence = (path: string): string => relative(run.paths.runFolder, path);
  try {
    const attemptId = await attempts.nextAttemptId({ runId: run.config.runId, executionKey: execution.executionKey, stepsPath: run.paths.stepsJsonl });
    holder.attemptId = attemptId;
    const session = await sessions.open({
      runId: run.config.runId,
      attemptId,
      executionKey: execution.executionKey,
      targetInstance,
      baseUrl: targetBaseUrl,
      profile: execution.profile,
      fixture,
    });
    sessionId = session.sessionId;
    const identity: StepIdentity = {
      runId: run.config.runId,
      agent: "visual",
      scenarioId: execution.scenarioId,
      executionKey: execution.executionKey,
      scenarioKey: execution.executionKey,
      purpose: "test",
      attemptId,
      bugId: undefined,
      targetInstance,
      inRepro: false,
    };

    const steps: ScenarioAction[] = [...execution.setup, ...execution.actions];
    let currentUrl: string | null = null;
    for (const action of steps) {
      if (limits.signal.aborted) {
        return blocked({ execution, reason: "run stopped or its deadline passed", evidence });
      }
      const step = await executor.execute({
        session,
        paths: run.paths,
        identity,
        action,
        caller: { modelLabel: null, usage: { ...NO_USAGE } },
        actionTimeoutMs,
        canonicalBaseUrl: run.config.appUrl,
        settle: "full",
      });
      const captured = screenshotPathOf({ entry: step.entry });
      if (captured !== null) {
        evidence.push(relativeEvidence(captured));
      }
      currentUrl = step.entry.currentUrl ?? currentUrl;
      if (step.entry.errorText !== null || step.entry.expectationMet === false) {
        const why = step.entry.errorText ?? "expectation not met";
        return blocked({ execution, reason: `page could not be prepared at step ${step.entry.stepIndex} (${step.entry.actionKind}): ${why}`, evidence });
      }
      if (step.unshapedPageEventIds.length > 0) {
        return blocked({ execution, reason: "an extra page opened under a shaped profile and was closed", evidence });
      }
    }

    let raw: RawGeometryResult;
    try {
      raw = await runGeometryChecks({ page: session.page });
    } catch (error) {
      return blocked({ execution, reason: `geometry check could not run: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, evidence });
    }
    const viewportWidth = execution.profile.screen.viewport.width;
    const routePath = currentUrl === null ? route.path : new URL(currentUrl).pathname;
    const issues = buildVisualIssues({ raw, route: routePath, viewportWidth });
    const caveat = viewportCaveat({ viewport: raw.viewport, deviceWidth: viewportWidth });
    const notes = [...(caveat === null ? [] : [caveat]), ...(raw.overlapTruncated ? [`overlap compared only the first ${VISUAL_THRESHOLDS.maxInteractiveElements} interactive elements`] : [])];

    const checkStep = await executor.execute({
      session,
      paths: run.paths,
      identity,
      action: {
        kind: "snapshot",
        instruction: `Visual geometry check at ${viewportWidth}px (layout ${raw.viewport.layoutWidth}px): ${issues.length === 0 ? "no issues" : describeCounts({ issues })}`,
      },
      caller: { modelLabel: null, usage: { ...NO_USAGE } },
      actionTimeoutMs,
      canonicalBaseUrl: run.config.appUrl,
      settle: "none",
      captureScreenshot: ({ page }) => capturePageForCheck({ page, boxes: issues.map((issue) => issue.box) }),
    });
    appendGeometryEvidence({
      path: geometryEvidencePath({ visualDir: run.paths.visualDir }),
      record: {
        runId: run.config.runId,
        executionKey: execution.executionKey,
        attemptId,
        sessionId: checkStep.entry.sessionId,
        stepIndex: checkStep.entry.stepIndex,
        targetInstance,
        targetOrigin: new URL(targetBaseUrl).origin,
        profileHash: execution.profile.resolvedHash,
        viewportWidth,
        layoutWidth: raw.viewport.layoutWidth,
        issueCount: issues.length,
      },
    });
    const checkShot = screenshotPathOf({ entry: checkStep.entry });
    if (checkShot !== null) {
      evidence.push(relativeEvidence(checkShot));
    }
    const screenshotNote = checkShot === null ? ["check screenshot failed to capture"] : [];

    if (issues.length > 0) {
      return result({ execution, status: "FAIL", issues, evidence, observed: failObserved({ issues, route: routePath, width: viewportWidth, notes: [...notes, ...screenshotNote] }) });
    }
    return result({
      execution,
      status: "PASS",
      evidence,
      observed: [`PASS: no overflow, clipped text or overlap at ${routePath}, ${viewportWidth}px (profile ${execution.profile.id} r${execution.profile.revision})`, ...notes, ...screenshotNote].join("; "),
    });
  } catch (error) {
    const reason = error instanceof Error ? (error.message.split("\n")[0] ?? "unknown") : String(error);
    return blocked({ execution, reason: `infrastructure error: ${reason}`, evidence });
  } finally {
    if (sessionId !== null) {
      await sessions.close(sessionId).catch(() => undefined);
    }
    lease.release();
  }
}

/**
 * Baseline executions first (together, up to the slot limit); adverse (small-touch) executions after them. When the
 * scheduler's baseline barrier is still held by other plan executions the adverse ones answer BLOCKED instead of waiting,
 * as `scenario run` does. Finished baseline executions are recorded on the shared state so that rule sees them.
 */
export async function runVisualChecks({ executions, run, sessions, executor, attempts, baselineKeys, target }: RunVisualParams): Promise<VisualExecutionResult[]> {
  const byKey = new Map<string, VisualExecutionResult>();
  const pendingBaseline = (): string[] => baselineKeys.filter((key) => !attempts.baselineDone({ runId: run.config.runId }).has(key));
  // A replay on an owned instance neither waits on nor completes the dev baseline barrier (same rule as `scenario run`).
  const isReplay = target !== undefined;
  const barrierHeld = !isReplay && run.scheduler.stats().baselineBarrierHeld;

  const runOne = async (execution: PlanExecution): Promise<void> => {
    const outcome = await checkOneExecution({ execution, run, sessions, executor, attempts, target });
    byKey.set(execution.executionKey, outcome);
    if (!isReplay && workClassFor({ execution }) === "baseline" && outcome.status !== "BLOCKED") {
      attempts.markBaselineDone({ runId: run.config.runId, executionKey: execution.executionKey });
      if (pendingBaseline().length === 0) {
        run.scheduler.completeBaseline();
      }
    }
  };

  await Promise.all(executions.filter((execution) => workClassFor({ execution }) === "baseline").map(runOne));
  await Promise.all(
    executions
      .filter((execution) => workClassFor({ execution }) !== "baseline")
      .map(async (execution) => {
        const pending = pendingBaseline();
        if (barrierHeld && pending.length > 0 && run.scheduler.stats().baselineBarrierHeld) {
          byKey.set(execution.executionKey, { ...blocked({ execution, reason: `baseline barrier: baseline executions must complete first (pending: ${pending.join(", ")})` }), attemptId: null });
          return;
        }
        await runOne(execution);
      }),
  );
  return executions.flatMap((execution) => {
    const outcome = byKey.get(execution.executionKey);
    return outcome === undefined ? [] : [outcome];
  });
}

export interface WriteFindingsParams {
  findingsPath: string;
  results: VisualExecutionResult[];
  /** Plan order of every visual execution key, used to order rows. */
  planKeys: string[];
}

export function cell({ value }: { value: string }): string {
  return value.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();
}

export function rowKeyOf({ line }: { line: string }): string | null {
  const match = /^\|\s*([^|\s]+)\s*\|/.exec(line);
  return match === null || match[1] === "ID" || /^-+$/.test(match[1] ?? "") ? null : (match[1] ?? null);
}

export function existingRows({ findingsPath }: { findingsPath: string }): Map<string, string> {
  const rows = new Map<string, string>();
  let text: string;
  try {
    text = readFileSync(findingsPath, "utf8");
  } catch {
    return rows;
  }
  const marker = text.indexOf("## Results");
  if (marker < 0) {
    return rows;
  }
  for (const line of text.slice(marker + "## Results".length).split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      break;
    }
    const key = rowKeyOf({ line });
    if (key !== null) {
      rows.set(key, line);
    }
  }
  return rows;
}

/** `VS/findings.md` in the qa-run-report shape. Rows of keys not re-run this time are kept. Written via rename. */
export function writeVisualFindings({ findingsPath, results, planKeys }: WriteFindingsParams): void {
  const rows = existingRows({ findingsPath });
  for (const outcome of results) {
    const evidence = outcome.evidence.length === 0 ? "none" : outcome.evidence.join(", ");
    rows.set(outcome.executionKey, `| ${outcome.executionKey} | ${outcome.status} | ${cell({ value: outcome.observed })} | ${cell({ value: evidence })} |`);
  }
  const order = (key: string): number => {
    const index = planKeys.indexOf(key);
    return index < 0 ? planKeys.length : index;
  };
  const sorted = [...rows.entries()].sort((a, b) => order(a[0]) - order(b[0]) || a[0].localeCompare(b[0]));
  const text = [
    "# Visual findings",
    "",
    "Deterministic DOM geometry checks (no model judgement): horizontal overflow, clipped text, overlapping interactive elements. One row per planned layout execution.",
    "",
    "## Results",
    "",
    "| ID | Status | Observed | Evidence |",
    "| --- | --- | --- | --- |",
    ...sorted.map(([, line]) => line),
    "",
    "## Heuristic",
    "",
    "Geometry checks, not proof that every overlap or clip is unintended. Overlap ignores parent/child pairs, hidden, zero-size, off-screen and fixed decorative elements; clipped text ignores ellipsis or line clamp with a title attribute; a mobile context without a viewport meta lays out at 980 px and is reported as a caveat, not as overflow.",
    "",
    `Thresholds: ${thresholdSummary()}.`,
    "",
  ].join("\n");
  mkdirSync(dirname(findingsPath), { recursive: true });
  const temporary = `${findingsPath}.${process.pid}.tmp`;
  writeFileSync(temporary, text, "utf8");
  renameSync(temporary, findingsPath);
}
