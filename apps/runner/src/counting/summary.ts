import { existsSync } from "node:fs";
import type {
  Agent,
  BrowserProfile,
  CostCoverage,
  Engine,
  FindingStatus,
  IssueGroup,
  IssueInput,
  PlanExecution,
  ProfileRef,
  ReproResult,
  RunnerLabel,
  Severity,
  TerminalState,
  TriageResult,
  VerifyResult,
} from "@sentra/contracts";
import { groupIssues, plannedPhases } from "@sentra/contracts";
import type { BugNoteRecord } from "./bug-notes";
import { PRIORITY_BY_SEVERITY } from "./bug-notes";
import { absoluteEvidencePath } from "./read-run";
import type { ReadProblem, RunModel } from "./read-run";

/**
 * One validated model of the run, derived once from the files and shared by chat tables, metrics.json and
 * report.config.json so the three can never disagree.
 */

export interface ExecutionOutcome {
  executionKey: string;
  scenarioId: string;
  agent: Agent;
  engine: Engine;
  profile: ProfileRef;
  flow: string;
  status: FindingStatus;
  observed: string;
  evidence: string;
  /** `synthesized` rows have no findings row on disk (interrupted run, blocked support or missing row). */
  source: "recorded" | "synthesized";
}

export interface ConfirmedBug {
  bugId: string;
  severity: Severity | null;
  title: string;
  location: string;
  agent: Agent | null;
  area: string;
  defectSignature: string;
  executionKeys: string[];
  note: BugNoteRecord | null;
  screenshotPath: string | null;
}

export type ReproClass =
  | { kind: "fails-as-expected"; attempts: number }
  | { kind: "not-reproduced"; reason: string };

export type FixView =
  | { kind: "skipped-report-only" }
  | { kind: "patch-ready"; worktreePath: string; worktreePresent: boolean }
  | { kind: "no-root-cause"; reason: string }
  | { kind: "ineligible"; reason: string }
  | { kind: "blocked"; reason: string };

export type VerifyView =
  | { kind: "result"; result: VerifyResult }
  | { kind: "unreadable"; message: string }
  | { kind: "absent" };

export type TerminalView =
  | { status: "ended"; state: TerminalState; reason: string | null; endedAt: string; provisional: boolean }
  | { status: "in-progress"; phase: string };

export interface RunSummary {
  model: RunModel;
  interruption: { state: TerminalState; reason: string } | null;
  terminal: TerminalView;
  executions: ExecutionOutcome[];
  planExecutions: PlanExecution[];
  confirmed: ConfirmedBug[];
  flaky: TriageResult[];
  inconclusive: TriageResult[];
  reproByBug: Map<string, ReproClass>;
  fixByBug: Map<string, FixView>;
  verifyByBug: Map<string, VerifyView>;
  verifiedBugIds: string[];
  cost: CostCoverage;
  problems: ReadProblem[];
  /** Distinct customer-facing problems behind the FAIL executions, grouped by message. */
  problemGroups: IssueGroup[];
}

export function profileRefOf({ profile }: { profile: Pick<BrowserProfile, "id" | "revision" | "resolvedHash"> }): ProfileRef {
  return { id: profile.id, revision: profile.revision, resolvedHash: profile.resolvedHash };
}

interface ExecutionsParams {
  model: RunModel;
  interruption: RunSummary["interruption"];
  problems: ReadProblem[];
}

function buildExecutions({ model, interruption, problems }: ExecutionsParams): { executions: ExecutionOutcome[]; plan: PlanExecution[] } {
  if (model.plan.status !== "ok") {
    return { executions: [], plan: [] };
  }
  const rowsByKey = new Map<string, { status: FindingStatus; observed: string; evidence: string }>();
  for (const read of Object.values(model.findings)) {
    if (read.status !== "ok") {
      continue;
    }
    for (const row of read.value) {
      if (rowsByKey.has(row.scenarioKey)) {
        problems.push({ path: model.paths.runFolder, message: `duplicate findings row for ${row.scenarioKey}; first row used` });
        continue;
      }
      rowsByKey.set(row.scenarioKey, { status: row.status, observed: row.observed, evidence: row.evidence });
    }
  }
  const planKeys = new Set(model.plan.value.executions.map((execution) => execution.executionKey));
  for (const key of rowsByKey.keys()) {
    if (!planKeys.has(key)) {
      problems.push({ path: model.paths.runFolder, message: `findings row ${key} is not an execution in plan.json; ignored` });
    }
  }
  const executions = model.plan.value.executions.map((execution): ExecutionOutcome => {
    const base = {
      executionKey: execution.executionKey,
      scenarioId: execution.scenarioId,
      agent: execution.agent,
      engine: execution.engine,
      profile: profileRefOf({ profile: execution.profile }),
      flow: execution.flow,
    };
    const row = rowsByKey.get(execution.executionKey);
    if (row !== undefined) {
      return { ...base, ...row, source: "recorded" };
    }
    if (interruption !== null) {
      return { ...base, status: "BLOCKED", observed: `Not run: ${interruption.reason}`, evidence: "", source: "synthesized" };
    }
    if (execution.support.status !== "supported") {
      return { ...base, status: "BLOCKED", observed: `${execution.support.status}: ${execution.support.reason}`, evidence: "", source: "synthesized" };
    }
    problems.push({ path: model.paths.runFolder, message: `no findings row recorded for ${execution.executionKey}; counted BLOCKED` });
    return { ...base, status: "BLOCKED", observed: "No findings row recorded", evidence: "", source: "synthesized" };
  });
  return { executions, plan: model.plan.value.executions };
}

interface ConfirmedParams {
  model: RunModel;
  executions: ExecutionOutcome[];
  problems: ReadProblem[];
}

function buildConfirmed({ model, executions, problems }: ConfirmedParams): ConfirmedBug[] {
  if (model.triage.status !== "ok") {
    return [];
  }
  const notes = model.bugNotes.status === "ok" ? model.bugNotes.value : [];
  const agentByKey = new Map(executions.map((execution) => [execution.executionKey, execution.agent]));
  const byBug = new Map<string, ConfirmedBug>();
  for (const result of model.triage.value.results) {
    if (result.outcome !== "confirmed") {
      continue;
    }
    if (result.bugId === undefined) {
      problems.push({ path: model.paths.triageJson, message: `confirmed record ${result.executionKey} has no bug id; not counted` });
      continue;
    }
    const existing = byBug.get(result.bugId);
    if (existing !== undefined) {
      existing.executionKeys.push(result.executionKey);
      continue;
    }
    const note = notes.find((candidate) => candidate.frontmatter.id === result.bugId) ?? null;
    if (note === null) {
      problems.push({ path: model.paths.bugsDir, message: `bug note for ${result.bugId} is missing or unreadable` });
    }
    const screenshot = note?.body.screenshotPaths[0] ?? result.initialObservation.screenshotPath;
    byBug.set(result.bugId, {
      bugId: result.bugId,
      severity: note?.frontmatter.severity ?? null,
      title: note?.body.title ?? result.defectSignature,
      location: note?.body.location ?? "unknown",
      agent: note?.body.agent ?? agentByKey.get(result.executionKey) ?? null,
      area: note?.frontmatter.area ?? "unknown",
      defectSignature: result.defectSignature,
      executionKeys: [result.executionKey],
      note,
      screenshotPath: screenshot === null || screenshot === undefined ? null : absoluteEvidencePath({ runFolder: model.paths.runFolder, path: screenshot }),
    });
  }
  return [...byBug.values()].sort((left, right) => bugNumber({ bugId: left.bugId }) - bugNumber({ bugId: right.bugId }));
}

export function bugNumber({ bugId }: { bugId: string }): number {
  return Number(bugId.replace(/^\D+/, "")) || 0;
}

interface ProblemGroupParams {
  executions: readonly ExecutionOutcome[];
  planExecutions: readonly PlanExecution[];
}

function pageOf({ execution }: { execution: PlanExecution }): string {
  if (execution.autoCheck !== undefined) {
    try {
      return new URL(execution.autoCheck.url).pathname;
    } catch {
      // A plan that passed the schema always carries a valid URL; the flow name stays readable.
    }
  }
  return execution.flow;
}

/** The FAIL executions as customer-facing problems: one group per message, whatever the page count. */
function buildProblemGroups({ executions, planExecutions }: ProblemGroupParams): IssueGroup[] {
  const planByKey = new Map(planExecutions.map((execution) => [execution.executionKey, execution]));
  const issues: IssueInput[] = executions
    .filter((execution) => execution.status === "FAIL")
    .map((execution) => {
      const planned = planByKey.get(execution.executionKey);
      return {
        executionKey: execution.executionKey,
        page: planned === undefined ? execution.flow : pageOf({ execution: planned }),
        profileId: planned?.profile.id ?? execution.profile.id,
        observed: execution.observed,
      };
    });
  return groupIssues({ issues });
}

/** Equal script errors are never evidence: only valid `bug-present` attempts reproduce a defect. */
function classifyRepro({ attempts }: { attempts: ReproResult[] }): ReproClass {
  if (attempts.length === 0) {
    return { kind: "not-reproduced", reason: "no repro attempt recorded" };
  }
  const invalid = attempts.find((attempt) => attempt.outcome !== "bug-present");
  if (invalid === undefined) {
    return { kind: "fails-as-expected", attempts: attempts.length };
  }
  if (invalid.outcome === "bug-absent") {
    return { kind: "not-reproduced", reason: "defect not present on the dev app" };
  }
  return { kind: "not-reproduced", reason: `${invalid.outcome}: ${invalid.executionErrorReason ?? "no reason recorded"}` };
}

/** The results file is append-only: earlier drafts (other `reproHash`) stay recorded but only the latest module's attempts count. */
function currentDevAttempts({ attempts, bugId }: { attempts: ReproResult[]; bugId: string }): ReproResult[] {
  const devAttempts = attempts.filter((attempt) => attempt.bugId === bugId && attempt.target === "dev");
  const latest = devAttempts[devAttempts.length - 1];
  return latest === undefined ? [] : devAttempts.filter((attempt) => attempt.reproHash === latest.reproHash);
}

function buildCost({ model }: { model: RunModel }): CostCoverage {
  const steps = model.steps.status === "ok" ? model.steps.value : [];
  const costed = steps.filter((step) => step.costUsd !== null);
  const sum = (values: (number | null)[]): number | null => {
    const present = values.filter((value): value is number => value !== null);
    return present.length === 0 ? null : present.reduce((total, value) => total + value, 0);
  };
  return {
    recordedCostUsd: sum(costed.map((step) => step.costUsd)),
    recordedInputTokens: sum(steps.map((step) => step.inputTokens)),
    recordedOutputTokens: sum(steps.map((step) => step.outputTokens)),
    stepsWithRecordedCost: costed.length,
    totalSteps: steps.length,
  };
}

function terminalOf({ model }: { model: RunModel }): TerminalView {
  const { state, completedPhases, config } = model.record;
  if (state.phase === "finished") {
    return { status: "ended", state: "finished", reason: null, endedAt: state.endedAt, provisional: false };
  }
  if (state.phase === "failed" || state.phase === "cancelled" || state.phase === "timed-out") {
    return { status: "ended", state: state.phase, reason: state.reason, endedAt: state.endedAt, provisional: false };
  }
  // P3: `run end finished` counts the current phase, so the report is built while the run is still in `reporting`;
  // after `run stop` the terminal state is already written and counting commands stay allowed.
  if (state.phase === "reporting") {
    const missing = plannedPhases({ mode: config.mode }).filter((phase) => phase !== "reporting" && !completedPhases.includes(phase));
    return missing.length === 0
      ? { status: "ended", state: "finished", reason: null, endedAt: model.record.updatedAt, provisional: true }
      : { status: "ended", state: "failed", reason: `reporting reached without evidence for: ${missing.join(", ")}`, endedAt: model.record.updatedAt, provisional: true };
  }
  return { status: "in-progress", phase: state.phase };
}

export function summarizeRun({ model }: { model: RunModel }): RunSummary {
  const problems: ReadProblem[] = [...model.problems];
  const terminal = terminalOf({ model });
  const state = model.record.state;
  const interruption =
    state.phase === "failed" || state.phase === "cancelled" || state.phase === "timed-out"
      ? { state: state.phase, reason: state.reason }
      : terminal.status === "ended" && terminal.state !== "finished"
        ? { state: terminal.state, reason: terminal.reason ?? "interrupted" }
        : null;
  const built = buildExecutions({ model, interruption, problems });
  const confirmed = buildConfirmed({ model, executions: built.executions, problems });
  const confirmedIds = new Set(confirmed.map((bug) => bug.bugId));
  const triageResults = model.triage.status === "ok" ? model.triage.value.results : [];

  const reproAttempts = model.reproResults.status === "ok" ? model.reproResults.value : [];
  const reproByBug = new Map<string, ReproClass>();
  for (const bug of confirmed) {
    reproByBug.set(
      bug.bugId,
      classifyRepro({ attempts: currentDevAttempts({ attempts: reproAttempts, bugId: bug.bugId }) }),
    );
  }

  const verifyByBug = new Map<string, VerifyView>();
  const verifiedBugIds: string[] = [];
  const verifyEntries = model.verify.status === "ok" ? model.verify.value : [];
  for (const bug of confirmed) {
    const entry = verifyEntries.find((candidate) => candidate.bugId === bug.bugId);
    if (entry === undefined) {
      verifyByBug.set(bug.bugId, { kind: "absent" });
    } else if (entry.result.status === "ok") {
      verifyByBug.set(bug.bugId, { kind: "result", result: entry.result.value });
      // Only a schema-valid terminal `verified` state counts; pending is not verified.
      if (entry.result.value.state.status === "verified") {
        verifiedBugIds.push(bug.bugId);
      }
    } else {
      verifyByBug.set(bug.bugId, { kind: "unreadable", message: entry.result.status === "malformed" ? entry.result.message : "unavailable" });
    }
  }
  for (const entry of verifyEntries) {
    if (!confirmedIds.has(entry.bugId)) {
      problems.push({ path: entry.path, message: `verify file for ${entry.bugId}, which is not a confirmed bug in triage.json; ignored` });
    }
  }

  const baselines = model.baseline.status === "ok" ? model.baseline.value.results : [];
  const fixByBug = new Map<string, FixView>();
  const fixRecords = model.fix.status === "ok" ? model.fix.value : [];
  for (const bug of confirmed) {
    const verify = verifyByBug.get(bug.bugId);
    const baseline = baselines.find((candidate) => candidate.bugId === bug.bugId);
    const recorded = fixRecords.find((candidate) => candidate.bugId === bug.bugId);
    if (model.record.config.mode === "report-only") {
      fixByBug.set(bug.bugId, { kind: "skipped-report-only" });
    } else if (recorded?.outcome === "no-root-cause") {
      fixByBug.set(bug.bugId, { kind: "no-root-cause", reason: recorded.reason ?? "no reason recorded" });
    } else if (verify?.kind === "result") {
      fixByBug.set(bug.bugId, {
        kind: "patch-ready",
        worktreePath: verify.result.worktreePath,
        worktreePresent: verifyEntries.find((entry) => entry.bugId === bug.bugId)?.worktree?.status === "present",
      });
    } else if (recorded?.outcome === "patch-ready" && recorded.worktreePath !== undefined) {
      fixByBug.set(bug.bugId, { kind: "patch-ready", worktreePath: recorded.worktreePath, worktreePresent: existsSync(recorded.worktreePath) });
    } else if (baseline !== undefined && !baseline.eligibility.eligible) {
      fixByBug.set(bug.bugId, { kind: "ineligible", reason: baseline.eligibility.reason });
    } else {
      fixByBug.set(bug.bugId, { kind: "blocked", reason: "no fix or verification artifact recorded" });
    }
  }

  return {
    model,
    interruption,
    terminal,
    executions: built.executions,
    planExecutions: built.plan,
    confirmed,
    flaky: triageResults.filter((result) => result.outcome === "flaky"),
    inconclusive: triageResults.filter((result) => result.outcome === "inconclusive"),
    reproByBug,
    fixByBug,
    verifyByBug,
    verifiedBugIds,
    cost: buildCost({ model }),
    problems,
    problemGroups: buildProblemGroups({ executions: built.executions, planExecutions: built.plan }),
  };
}

export interface ExecutionCountValues {
  planned: number;
  run: number;
  passed: number;
  failed: number;
  blocked: number;
  skipped: number;
}

export function countExecutions({ executions }: { executions: readonly ExecutionOutcome[] }): ExecutionCountValues {
  const count = (status: FindingStatus): number => executions.filter((execution) => execution.status === status).length;
  const passed = count("PASS");
  const failed = count("FAIL");
  return { planned: executions.length, run: passed + failed, passed, failed, blocked: count("BLOCKED"), skipped: count("SKIPPED") };
}

export function priorityOf({ severity }: { severity: Severity }): "high" | "medium" | "low" {
  return PRIORITY_BY_SEVERITY[severity];
}

export interface RunnerLabelParams {
  summary: RunSummary;
  agentExecution: Pick<ExecutionOutcome, "engine" | "profile">;
}

/**
 * P2/P4 do not persist the RunnerLabel (it exists only on `session open`), so it is rebuilt from capacity.json's
 * machine and the frozen plan profile. Screen/touch are emulated; the host OS is diagnostic only.
 */
export function runnerLabelFor({ summary, agentExecution }: RunnerLabelParams): RunnerLabel {
  const { engine, profile } = agentExecution;
  const planProfile = summary.planExecutions.find(
    (execution) => execution.engine === engine && execution.profile.resolvedHash === profile.resolvedHash,
  )?.profile;
  const machine = summary.model.capacity.status === "ok" ? summary.model.capacity.value.machine : null;
  const sameEngine = machine !== null && machine.engine === engine;
  const viewport = planProfile?.screen.viewport ?? { width: 1, height: 1 };
  const touch = planProfile?.screen.touch ?? false;
  const browserName = engine === "chromium" ? "Chromium" : engine === "webkit" ? "WebKit" : "Firefox";
  const browserVersion = sameEngine ? machine.engineVersion : "unknown";
  const launchMode = sameEngine ? machine.launchMode : null;
  const os = machine === null ? "unknown" : `${machine.os} ${machine.osVersion} ${machine.arch}`;
  const scale = planProfile?.screen.deviceScaleFactor ?? 1;
  return {
    runnerKind: "local",
    engine,
    browserName,
    browserVersion,
    launchMode,
    os,
    viewport,
    touch,
    emulated: true,
    profile,
    displayText: `${browserName} ${browserVersion}${launchMode === null ? "" : ` (${launchMode})`}, ${viewport.width}x${viewport.height} @${scale}x, ${touch ? "touch" : "mouse"} (emulated), profile ${profile.id} r${profile.revision}, simulated conditions, host ${os} (diagnostic only)`,
  };
}
