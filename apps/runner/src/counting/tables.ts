import type { Agent, IssueGroup, Point, TablePhase, VerifyResult } from "@sentra/contracts";
import { absoluteEvidencePath } from "./read-run";
import type { ArtifactRead, ReadProblem } from "./read-run";
import { countExecutions, runnerLabelFor } from "./summary";
import type { ConfirmedBug, ExecutionCountValues, ExecutionOutcome, RunSummary } from "./summary";

/** Chat tables. Exact column names come from the PRD "Progress in the chat" section. */

/**
 * A step the vision model clicked on the agent's behalf (`healing.outcome === "healed"`).
 * A healed step is a pass with a warning, never a failure, so counts show it beside passed.
 */
export interface HealedStepView {
  executionKey: string | null;
  stepIndex: number;
  originalTarget: string;
  clickPoint: Point | null;
  /** Run-folder-relative path of the screenshot already captured for the step. */
  screenshotPath: string | null;
}

/**
 * Healing only affects initial test executions: repro and verification replays must not inflate the
 * initial counts (same rule as `RunMetricsSchema`). Old run folders have no `healing` field.
 */
export function healedSteps({ summary }: { summary: RunSummary }): HealedStepView[] {
  const steps = summary.model.steps.status === "ok" ? summary.model.steps.value : [];
  return steps
    .filter((step) => step.healing?.outcome === "healed" && step.purpose === "test" && !step.inRepro)
    .map((step) => ({
      executionKey: step.executionKey,
      stepIndex: step.stepIndex,
      originalTarget: step.healing?.originalTarget ?? "",
      clickPoint: step.healing?.clickPoint ?? null,
      screenshotPath: step.screenshot.status === "captured" ? step.screenshot.path : null,
    }));
}

/** Passed executions that needed at least one healed step (the contract's `healed` count). */
export function healedPassedKeys({ summary }: { summary: RunSummary }): Set<string> {
  const passed = new Set(summary.executions.filter((execution) => execution.status === "PASS").map((execution) => execution.executionKey));
  return new Set(
    healedSteps({ summary })
      .map((step) => step.executionKey)
      .filter((key): key is string => key !== null && passed.has(key)),
  );
}

function healedPassedCount({ healedKeys, executions }: { healedKeys: ReadonlySet<string>; executions: readonly ExecutionOutcome[] }): number {
  return executions.filter((execution) => healedKeys.has(execution.executionKey)).length;
}

/** `2 passed (1 healed)` when healing happened; plain `2 passed` otherwise. */
function passedText({ passed, healed }: { passed: number; healed: number }): string {
  return healed === 0 ? `${passed} passed` : `${passed} passed (${healed} healed)`;
}

export interface RenderTableParams {
  summary: RunSummary;
  phase: TablePhase;
  /** Final table only: where the report was or will be written. */
  reportPath?: string;
  /** Final table only: unified diff per verified bug id. */
  fixDiffs?: ReadonlyMap<string, string>;
}

interface MarkdownTableParams {
  headers: readonly string[];
  rows: readonly (readonly string[])[];
}

function cell({ value }: { value: string }): string {
  return value.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();
}

export function markdownTable({ headers, rows }: MarkdownTableParams): string {
  const line = (values: readonly string[]): string => `| ${values.map((value) => cell({ value })).join(" | ")} |`;
  return [line(headers), line(headers.map(() => "---")), ...rows.map(line)].join("\n");
}

function withScreenshot({ text, screenshotPath }: { text: string; screenshotPath: string | null }): string {
  return screenshotPath === null ? text : `${text} (${screenshotPath})`;
}

function mapTable({ summary }: { summary: RunSummary }): string {
  const plan = summary.model.plan;
  if (plan.status !== "ok") {
    return `Map unavailable: ${describeUnavailable({ read: plan })}`;
  }
  // Coverage comes from the selected executions (plan.json validates they sit inside the scope), not from draft flow definitions.
  const selectedFlowNames = [...new Set(plan.value.executions.map((execution) => execution.flow))];
  const rows = selectedFlowNames.map((flowName) => {
    const flowExecutions = plan.value.executions.filter((execution) => execution.flow === flowName);
    return [
      flowName,
      String(new Set(flowExecutions.map((execution) => execution.scenarioId)).size),
      String(new Set(flowExecutions.flatMap((execution) => execution.routeIds)).size),
    ];
  });
  const coveredRoutes = new Set(plan.value.executions.flatMap((execution) => execution.routeIds));
  const discoveredRoutes = summary.model.routes.status === "ok" ? summary.model.routes.value.routes.length : null;
  rows.push([
    "Total",
    String(new Set(plan.value.executions.map((execution) => execution.scenarioId)).size),
    discoveredRoutes === null ? String(coveredRoutes.size) : `${coveredRoutes.size} of ${discoveredRoutes}`,
  ]);
  return markdownTable({ headers: ["Group", "Scenarios", "Routes covered (planned)"], rows });
}

export function describeUnavailable({ read }: { read: ArtifactRead<unknown> }): string {
  if (read.status === "malformed") {
    return `unreadable (${read.message})`;
  }
  if (read.status === "unavailable") {
    return read.reason.kind === "phase-not-reached" ? `phase not reached (${read.reason.phase})` : read.reason.kind;
  }
  return "ok";
}

interface GroupKey {
  agent: Agent;
  engine: string;
  profileId: string;
}

function testTable({ summary }: { summary: RunSummary }): string {
  const groups = new Map<string, { key: GroupKey; executions: ExecutionOutcome[] }>();
  for (const execution of summary.executions) {
    const id = `${execution.agent}|${execution.engine}|${execution.profile.resolvedHash}`;
    const group = groups.get(id) ?? { key: { agent: execution.agent, engine: execution.engine, profileId: execution.profile.id }, executions: [] };
    group.executions.push(execution);
    groups.set(id, group);
  }
  const healedKeys = healedPassedKeys({ summary });
  const rows = [...groups.values()].map((group) => {
    const counts = countExecutions({ executions: group.executions });
    const first = group.executions[0];
    const runner = first === undefined ? "" : runnerLabelFor({ summary, agentExecution: first }).displayText;
    // Healed is a suffix on the Passed cell, not a new column: the PRD fixes this table's columns.
    const groupHealed = healedPassedCount({ healedKeys, executions: group.executions });
    const passed = groupHealed === 0 ? String(counts.passed) : `${counts.passed} (${groupHealed} healed)`;
    return [group.key.agent, group.key.engine, group.key.profileId, runner, String(counts.run), passed, String(counts.failed), String(counts.blocked), String(counts.skipped)];
  });
  const total = countExecutions({ executions: summary.executions });
  const healed = healedPassedCount({ healedKeys, executions: summary.executions });
  rows.push(["Total", "", "", "", String(total.run), healed === 0 ? String(total.passed) : `${total.passed} (${healed} healed)`, String(total.failed), String(total.blocked), String(total.skipped)]);
  return markdownTable({
    headers: ["Agent", "Engine", "Profile", "Runner", "Executions run", "Passed", "Failed", "Blocked", "Skipped"],
    rows,
  });
}

function triageTable({ summary }: { summary: RunSummary }): string {
  const scenarioTitles = new Map(
    summary.model.plan.status === "ok" ? summary.model.plan.value.scenarios.map((scenario) => [scenario.id, scenario.title] as const) : [],
  );
  const runFolder = summary.model.paths.runFolder;
  const rows: string[][] = summary.confirmed.map((bug) => [
    bug.bugId,
    bug.severity ?? "unknown",
    withScreenshot({ text: bug.title, screenshotPath: bug.screenshotPath }),
    bug.location,
    bug.agent ?? "unknown",
    "Confirmed",
  ]);
  const others = [
    ...summary.flaky.map((result) => ({ result, status: "Flaky" })),
    ...summary.inconclusive.map((result) => ({ result, status: "Inconclusive" })),
  ];
  for (const { result, status } of others) {
    const execution = summary.executions.find((candidate) => candidate.executionKey === result.executionKey);
    const screenshot = result.initialObservation.screenshotPath;
    rows.push([
      result.executionKey,
      "",
      withScreenshot({
        text: scenarioTitles.get(result.scenarioId) ?? result.initialObservation.observed,
        screenshotPath: screenshot === null ? null : absoluteEvidencePath({ runFolder, path: screenshot }),
      }),
      execution?.flow ?? "unknown",
      execution?.agent ?? "unknown",
      status,
    ]);
  }
  return markdownTable({ headers: ["ID", "Severity", "Title", "Location", "Agent", "Status"], rows });
}

function reproTable({ summary }: { summary: RunSummary }): string {
  const rows = summary.confirmed.map((bug) => {
    const repro = summary.reproByBug.get(bug.bugId);
    const result = repro?.kind === "fails-as-expected" ? "Fails as expected" : `Could not reproduce: ${repro?.reason ?? "no repro attempt recorded"}`;
    return [bug.bugId, reproScriptPath({ summary, bugId: bug.bugId }), result];
  });
  return markdownTable({ headers: ["ID", "Repro script", "Result"], rows });
}

/** P7: repro modules live at `<run folder>/repro/<bugId>.mjs` (apps/runner/src/repro/README.md). */
function reproScriptPath({ summary, bugId }: { summary: RunSummary; bugId: string }): string {
  const { reproDir } = summary.model.paths;
  return `${reproDir}/${bugId}.mjs`;
}

function fixTable({ summary }: { summary: RunSummary }): string {
  if (summary.model.record.config.mode === "report-only") {
    return "Fix skipped (mode report-only).";
  }
  const rows = summary.confirmed.map((bug) => {
    const fix = summary.fixByBug.get(bug.bugId);
    switch (fix?.kind) {
      case "patch-ready":
        return [bug.bugId, fix.worktreePresent ? fix.worktreePath : `${fix.worktreePath} (unavailable: worktree not on disk)`, "Patch ready"];
      case "no-root-cause":
        return [bug.bugId, "", `No root cause: ${fix.reason}`];
      case "ineligible":
        return [bug.bugId, "", `Ineligible: ${fix.reason}`];
      case "blocked":
        return [bug.bugId, "", `Blocked: ${fix.reason}`];
      default:
        return [bug.bugId, "", "Blocked: no fix status"];
    }
  });
  return markdownTable({ headers: ["ID", "Worktree", "Result"], rows });
}

function countAttempts({ attempts, outcome }: { attempts: readonly { outcome: string }[]; outcome: string }): string {
  return `${attempts.filter((attempt) => attempt.outcome === outcome).length}/${attempts.length}`;
}

function otherChecks({ result }: { result: VerifyResult }): string {
  const repros = result.otherRepros.requiredBugIds.filter((bugId) => {
    const check = result.otherRepros.results.find((candidate) => candidate.bugId === bugId);
    return check !== undefined && check.before.length >= 2 && check.after.length >= 2;
  }).length;
  const others = result.impactedScenarios.filter((scenario) => !scenario.ownScenario);
  const passing = others.filter(
    (scenario) =>
      (scenario.baselineStatus === "PASS" && scenario.patchedStatus === "PASS") ||
      (scenario.baselineStatus === "FAIL" && scenario.patchedStatus === "FAIL" && scenario.baselineDefectSignature !== null && scenario.baselineDefectSignature === scenario.patchedDefectSignature),
  ).length;
  return `repros ${repros}/${result.otherRepros.requiredBugIds.length}, scenarios ${passing}/${others.length} unchanged`;
}

function verifyRow({ summary, bug }: { summary: RunSummary; bug: ConfirmedBug }): string[] {
  const view = summary.verifyByBug.get(bug.bugId);
  if (view?.kind !== "result") {
    const why = view?.kind === "unreadable" ? `unreadable verify file: ${view.message}` : "no verification artifact";
    return [bug.bugId, "", "", "", "", `Unverified (${why})`];
  }
  const { result } = view;
  const before = result.reproBefore.status === "recorded" ? `Fails ${countAttempts({ attempts: result.reproBefore.attempts, outcome: "bug-present" })}` : `Missing: ${result.reproBefore.reason}`;
  const after = result.reproAfter.status === "recorded" ? `Passes ${countAttempts({ attempts: result.reproAfter.attempts, outcome: "bug-absent" })}` : `Missing: ${result.reproAfter.reason}`;
  const verdict =
    result.state.status === "verified"
      ? "Verified"
      : result.state.status === "unverified"
        ? `Unverified (${result.state.reason})`
        : "Unverified (pending scenario replay)";
  return [bug.bugId, result.changedFiles.join(", "), before, after, otherChecks({ result }), verdict];
}

function verifyTable({ summary }: { summary: RunSummary }): string {
  if (summary.model.record.config.mode === "report-only") {
    return "Verify skipped (mode report-only).";
  }
  return markdownTable({
    headers: ["ID", "Fix files", "Repro before", "Repro after", "Other checks", "Verdict"],
    rows: summary.confirmed.map((bug) => verifyRow({ summary, bug })),
  });
}

/** Report-only runs skip model triage, so failed executions are neither confirmed nor ruled out. */
function untriagedFailures({ summary, failed }: { summary: RunSummary; failed: number }): boolean {
  return failed > 0 && summary.model.record.config.mode === "report-only" && summary.model.triage.status !== "ok";
}

/**
 * A run that executed no checks must say so. "0 failed" would read like a clean run, and a plan whose
 * checks were all blocked or skipped says nothing about the site. Null when at least one check ran.
 */
export function zeroRunText({ counts }: { counts: ExecutionCountValues }): string | null {
  if (counts.run !== 0) {
    return null;
  }
  return counts.planned === 0 ? "No checks ran: no checks for this site." : `No checks ran: all ${counts.planned} planned checks were blocked or skipped.`;
}

/** Chat-level warning naming each healed step; null when nothing was healed. */
function healedNote({ summary }: { summary: RunSummary }): string | null {
  const steps = healedSteps({ summary });
  if (steps.length === 0) {
    return null;
  }
  const items = steps.map((step) => {
    const where = step.executionKey ?? `step ${step.stepIndex}`;
    const point = step.clickPoint === null ? "" : `, clicked at ${step.clickPoint.x},${step.clickPoint.y}`;
    return `${where}: "${step.originalTarget}" not found${point}`;
  });
  return `Healed by vision (passed with a warning): ${items.join("; ")}. Update your tests.`;
}

/**
 * The failed checks as customer-facing problems: one row per problem with the pages it covers, so the
 * same message never appears once per page. Null when nothing failed.
 */
function problemsTable({ groups }: { groups: readonly IssueGroup[] }): string | null {
  if (groups.length === 0) {
    return null;
  }
  return markdownTable({
    headers: ["Problem", "Customer types", "Pages"],
    rows: groups.map((group) => [group.title, group.customerTypes.join(", "), String(group.pages.length)]),
  });
}

function finalTable({ summary, reportPath, fixDiffs }: RenderTableParams & { summary: RunSummary }): string {
  const parts: string[] = [];
  const terminal = summary.terminal;
  if (terminal.status === "ended" && terminal.state !== "finished") {
    parts.push(`Run ${terminal.state}: ${terminal.reason ?? "no reason recorded"}. Partial results.`);
  }
  const totals = countExecutions({ executions: summary.executions });
  const healedKeys = healedPassedKeys({ summary });
  const healedPassed = healedPassedCount({ healedKeys, executions: summary.executions });
  const zeroRun = zeroRunText({ counts: totals });
  const totalsLine = zeroRun ?? `Scenario executions: ${totals.planned} planned, ${totals.run} run, ${passedText({ passed: totals.passed, healed: healedPassed })}, ${totals.failed} failed, ${totals.blocked} blocked, ${totals.skipped} skipped.`;
  const healedLine = healedNote({ summary });
  if (summary.confirmed.length === 0) {
    parts.push(
      zeroRun ??
        (untriagedFailures({ summary, failed: totals.failed }) ? `${totals.failed} failed check(s) (not triaged: report-only run). ${totalsLine}` : `No confirmed bugs. ${totalsLine}`),
    );
    if (summary.flaky.length + summary.inconclusive.length > 0) {
      parts.push(`Flaky: ${summary.flaky.length}, inconclusive: ${summary.inconclusive.length} (see triage).`);
    }
  } else {
    parts.push(
      markdownTable({
        headers: ["ID", "Severity", "Title", "Verdict"],
        rows: summary.confirmed.map((bug) => [bug.bugId, bug.severity ?? "unknown", bug.title, summary.verifiedBugIds.includes(bug.bugId) ? "Verified" : "Unverified"]),
      }),
    );
    parts.push(totalsLine);
  }
  // Healing is never hidden: a run is not "no problems" when the model had to click for the test.
  if (healedLine !== null) {
    parts.push(healedLine);
  }
  const problems = problemsTable({ groups: summary.problemGroups });
  if (problems !== null) {
    parts.push(`Problems: ${summary.problemGroups.length}\n${problems}`);
  }
  if (reportPath !== undefined) {
    parts.push(`Report: ${reportPath}`);
  }
  for (const bugId of summary.verifiedBugIds) {
    const diff = fixDiffs?.get(bugId);
    parts.push(`Fix ${bugId} (verified alone; patch combinations not checked):\n\`\`\`diff\n${diff ?? "(diff not available)"}\n\`\`\``);
  }
  return parts.join("\n\n");
}

export function renderProblems({ problems }: { problems: readonly ReadProblem[] }): string {
  if (problems.length === 0) {
    return "";
  }
  return `Unreadable or inconsistent artifacts:\n${problems.map((problem) => `- ${problem.path}: ${problem.message}`).join("\n")}`;
}

/** One markdown table per phase, always followed by any read problems so nothing is skipped silently. */
export function renderTable(params: RenderTableParams): string {
  const { summary, phase } = params;
  const body = {
    map: () => mapTable({ summary }),
    test: () => testTable({ summary }),
    triage: () => triageTable({ summary }),
    repro: () => reproTable({ summary }),
    fix: () => fixTable({ summary }),
    verify: () => verifyTable({ summary }),
    final: () => finalTable(params),
  }[phase]();
  const problems = renderProblems({ problems: summary.problems });
  return problems === "" ? body : `${body}\n\n${problems}`;
}
