import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { RunMetricsSchema, StepLogEntrySchema, TriageFileSchema } from "@sentra/contracts";
import type { StepLogEntry, TriageResult } from "@sentra/contracts";
import { createTriageRecordHandler } from "../commands/triage";
import { runPathsFor } from "../run/run-folder";
import type { RunPaths } from "../run/run-folder";
import { parseBugNote } from "./bug-notes";
import { loadSummary } from "./load-summary";
import type { RunLocator } from "./load-summary";
import { buildMetrics } from "./metrics";
import { readRun } from "./read-run";
import { buildReportConfig, reportLocations, writeReportInputs } from "./report-config";
import { renderTable } from "./tables";
import type { RunSummary } from "./summary";

type Variant = "full" | "partial" | "zero-bug";

const FIXTURES = fileURLToPath(new URL("../../test-fixtures/run-sample/", import.meta.url));
const RUN_IDS: Record<Variant, string> = { full: "2026-11-28-full", partial: "2026-11-28-partial", "zero-bug": "2026-11-28-zero" };
const workDirs: string[] = [];

interface PreparedRun {
  runId: string;
  paths: RunPaths;
  locator: RunLocator;
}

/** Copies a fixture run folder into `<tmp>/.sentra/runs/<id>` so the real path helpers apply. */
function prepareRun({ variant }: { variant: Variant }): PreparedRun {
  const repoPath = mkdtempSync(join(tmpdir(), "sentra-run-sample-"));
  workDirs.push(repoPath);
  const runId = RUN_IDS[variant];
  const paths = runPathsFor({ repoPath, runId });
  mkdirSync(paths.runFolder, { recursive: true });
  cpSync(join(FIXTURES, variant), paths.runFolder, { recursive: true });
  return { runId, paths, locator: { locateRun: () => ({ paths }) } };
}

function summaryOf({ variant }: { variant: Variant }): RunSummary {
  const run = prepareRun({ variant });
  const loaded = loadSummary({ locator: run.locator, runId: run.runId });
  if (loaded.status !== "ok") {
    throw new Error(`fixture ${variant} did not load: ${loaded.message}`);
  }
  return loaded.summary;
}

interface HealedStepParams {
  paths: RunPaths;
  /** Fixture line to clone (0 = FN-CART-DB, a passing initial execution). */
  lineIndex: number;
  stepIndex: number;
  originalTarget: string;
  screenshotPath: string;
  /** Attribute the step to another execution than the cloned line's own (defaults to the clone's). */
  execution?: { executionKey: string; scenarioId: string; scenarioKey: string };
}

/** Appends one record with `healing.outcome = "healed"`, the field P4-A writes. */
function appendHealedStep({ paths, lineIndex, stepIndex, originalTarget, screenshotPath, execution }: HealedStepParams): void {
  const lines = readFileSync(paths.stepsJsonl, "utf8").split(/\r?\n/).filter((line) => line.trim() !== "");
  const base = StepLogEntrySchema.parse(JSON.parse(lines[lineIndex] ?? ""));
  const healed: StepLogEntry = {
    ...base,
    ...execution,
    attemptId: `${base.attemptId}-healed-${stepIndex}`,
    stepIndex,
    target: { by: "selector", value: "add-to-cart" },
    clickPoint: { x: 412, y: 318 },
    screenshot: { status: "captured", path: screenshotPath },
    healing: {
      outcome: "healed",
      trigger: "click-failed",
      originalTarget,
      instruction: "Output the center point of the position corresponding to the following instruction: add to cart button",
      clickPoint: { x: 412, y: 318 },
      modelLabel: "ui-venus-1.5-2b",
      durationMs: 820,
      note: "testid not found",
    },
  };
  appendFileSync(paths.stepsJsonl, `${JSON.stringify(healed)}\n`, "utf8");
}

/** The full fixture plus two healed steps on the same passing execution (FN-CART-DB). */
function summaryWithHealedSteps(): RunSummary {
  const run = prepareRun({ variant: "full" });
  appendHealedStep({ paths: run.paths, lineIndex: 0, stepIndex: 2, originalTarget: "add-to-cart", screenshotPath: "FN/FN-CART-DB-step1.png" });
  appendHealedStep({ paths: run.paths, lineIndex: 0, stepIndex: 3, originalTarget: "place order button", screenshotPath: "FN/FN-CART-DB-step3.png" });
  const loaded = loadSummary({ locator: run.locator, runId: run.runId });
  if (loaded.status !== "ok") {
    throw new Error(`healed fixture did not load: ${loaded.message}`);
  }
  return loaded.summary;
}

/** The full fixture plus one healed step on a failing execution (FN-OFAL-SF), which must not count as healed. */
function summaryWithHealedStepOnFailed(): RunSummary {
  const run = prepareRun({ variant: "full" });
  appendHealedStep({
    paths: run.paths,
    lineIndex: 0,
    stepIndex: 4,
    originalTarget: "orders list",
    screenshotPath: "FN/FN-OFAL-SF-step4.png",
    execution: { executionKey: "FN-OFAL-SF", scenarioId: "FN-OFAL", scenarioKey: "FN-OFAL-SF" },
  });
  const loaded = loadSummary({ locator: run.locator, runId: run.runId });
  if (loaded.status !== "ok") {
    throw new Error(`healed-on-failed fixture did not load: ${loaded.message}`);
  }
  return loaded.summary;
}

after(() => {
  for (const directory of workDirs) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("fixture run folders parse through contracts", () => {
  for (const variant of ["full", "partial", "zero-bug"] as const) {
    it(`reads ${variant} without problems`, () => {
      const run = prepareRun({ variant });
      const read = readRun({ paths: run.paths });
      assert.equal(read.status, "ok");
      if (read.status === "ok") {
        assert.deepEqual(read.model.problems, []);
      }
    });
  }
});

describe("full run (confirmed + flaky + inconclusive)", () => {
  const summary = summaryOf({ variant: "full" });
  const metrics = buildMetrics({ summary });

  it("counts initial executions: planned = passed + failed + blocked + skipped, run = passed + failed", () => {
    assert.equal(metrics.status, "ok");
    if (metrics.status !== "ok") return;
    assert.deepEqual(metrics.metrics.executions, { planned: 9, run: 7, passed: 2, failed: 5, blocked: 1, skipped: 1, healed: 0 });
    assert.ok(metrics.metrics.breakdown.every((row) => row.healed === 0), "runs without healing keep breakdown healed at 0");
    assert.equal(metrics.metrics.distinctLogicalScenarios, 7);
    assert.equal(RunMetricsSchema.safeParse(metrics.metrics).success, true);
  });

  it("adds no healed text when no step was healed", () => {
    assert.doesNotMatch(renderTable({ summary, phase: "test" }), /healed/i);
    assert.doesNotMatch(renderTable({ summary, phase: "final" }), /healed|update your test/i);
    if (metrics.status !== "ok") return;
    const config = buildReportConfig({ summary, metrics: metrics.metrics, locations: reportLocations({ reportDir: "/tmp/report" }) });
    assert.doesNotMatch(JSON.stringify(config), /healed|update your test/i);
  });

  it("projects findings rows for the report exactly as before when there is no healing data", () => {
    const reportDir = mkdtempSync(join(tmpdir(), "sentra-report-"));
    workDirs.push(reportDir);
    const locations = reportLocations({ reportDir });
    writeReportInputs({ summary, locations });
    const findings = readFileSync(join(locations.projectedRunDir, "FN", "findings.md"), "utf8");
    const absoluteScreenshot = join(summary.model.paths.runFolder, "FN", "FN-CART-DB-step1.png");
    assert.ok(findings.includes(`| FN-CART-DB | PASS | Order placed, confirmation shown | ${absoluteScreenshot} |`), findings);
  });

  it("deduplicates confirmed defects across profile variants and keeps every execution reference", () => {
    assert.deepEqual(summary.confirmed.map((bug) => bug.bugId), ["SN-1", "SN-2"]);
    assert.deepEqual(summary.confirmed[0]?.executionKeys, ["CH-DBLS-IU", "CH-DBLS-SC"]);
  });

  it("excludes flaky and inconclusive from confirmed bugs but keeps them in the failed count", () => {
    if (metrics.status !== "ok") return;
    assert.equal(metrics.metrics.confirmedBugs, 2);
    assert.equal(metrics.metrics.flakyFailures, 1);
    assert.equal(metrics.metrics.inconclusiveRetries, 1);
    const failedKeys = summary.executions.filter((execution) => execution.status === "FAIL").map((execution) => execution.executionKey);
    assert.ok(failedKeys.includes("FN-OFAL-SF"));
    assert.ok(failedKeys.includes("VS-FILT-ML"));
  });

  it("groups failed executions into problems with a page count, not one row per execution", () => {
    const final = renderTable({ summary, phase: "final" });
    assert.match(final, /Problems: 5/);
    assert.match(final, /\| Problem \| Customer types \| Pages \|/);
    assert.match(final, /\| Two orders created after a double click \| Desktop \| 1 \|/);
  });

  it("triage table has the PRD columns and scenario keys without severity for flaky/inconclusive rows", () => {
    const table = renderTable({ summary, phase: "triage" });
    assert.match(table, /\| ID \| Severity \| Title \| Location \| Agent \| Status \|/);
    assert.match(table, /\| FN-OFAL-SF \| {2}\|.*\| Flaky \|/);
    assert.match(table, /\| VS-FILT-ML \| {2}\|.*\| Inconclusive \|/);
    assert.match(table, /\| SN-1 \| high \|.*\| Confirmed \|/);
  });

  it("equal script errors never count as a reproduction", () => {
    const table = renderTable({ summary, phase: "repro" });
    assert.match(table, /\| SN-1 \|.*\| Fails as expected \|/);
    assert.match(table, /\| SN-2 \|.*\| Could not reproduce: script-error/);
  });

  it("verify requires a valid terminal artifact: pending or absent is Unverified", () => {
    const table = renderTable({ summary, phase: "verify" });
    assert.match(table, /\| SN-1 \| src\/routes\/Cart\.tsx \| Fails 2\/2 \| Passes 2\/2 \|.*\| Verified \|/);
    assert.match(table, /\| SN-2 \|.*Unverified/);
    assert.equal(metrics.status === "ok" ? metrics.metrics.fixesVerified : -1, 1);
  });

  it("report config headline equals metrics", () => {
    if (metrics.status !== "ok") return;
    const config = buildReportConfig({ summary, metrics: metrics.metrics, locations: reportLocations({ reportDir: "/tmp/report" }) });
    assert.equal(config.extraKpis[0]?.value, String(metrics.metrics.confirmedBugs));
    assert.ok(config.verdict.points.length >= 4 && config.verdict.points.length <= 6);
    assert.deepEqual(config.docs.map((doc) => doc.id), ["FN", "CH", "VS"]);
  });
});

describe("healed steps", () => {
  const summary = summaryWithHealedSteps();

  it("counts a passing execution with healed steps as passed, never failed, and shows it separately", () => {
    const test = renderTable({ summary, phase: "test" });
    assert.match(test, /\| Total \| {2}\| {2}\| {2}\| 7 \| 2 \(1 healed\) \| 5 \| 1 \| 1 \|/);
    assert.doesNotMatch(test, /\| 0 \(/);
    const final = renderTable({ summary, phase: "final" });
    assert.match(final, /Scenario executions: 9 planned, 7 run, 2 passed \(1 healed\), 5 failed, 1 blocked, 1 skipped\./);
    assert.match(final, /Healed by vision \(passed with a warning\): FN-CART-DB: "add-to-cart" not found, clicked at 412,318; FN-CART-DB: "place order button" not found, clicked at 412,318\. Update your tests\./);
  });

  it("shows healed beside passed in the report verdict instead of an unexplained pass count", () => {
    const metrics = buildMetrics({ summary });
    assert.equal(metrics.status, "ok");
    if (metrics.status !== "ok") return;
    const config = buildReportConfig({ summary, metrics: metrics.metrics, locations: reportLocations({ reportDir: "/tmp/report" }) });
    assert.match(config.verdict.points[0] ?? "", /2 passed \(1 healed\)/);
    assert.ok(config.verdict.points.some((point) => /\*\*2\*\* healed step\(s\) in 1 passing execution\(s\).*update your tests\./i.test(point)));
    assert.equal(config.verdict.title, "2 confirmed bug(s), 1 fix(es) verified");
  });

  it("lists each healed step with its original target, the captured screenshot and Update your test", () => {
    const reportDir = mkdtempSync(join(tmpdir(), "sentra-report-"));
    workDirs.push(reportDir);
    const locations = reportLocations({ reportDir });
    writeReportInputs({ summary, locations });
    const findings = readFileSync(join(locations.projectedRunDir, "FN", "findings.md"), "utf8");
    assert.match(findings, /^\| FN-CART-DB \| PASS \(2 healed\) \|/m);
    const screenshot = join(summary.model.paths.runFolder, "FN", "FN-CART-DB-step1.png");
    assert.ok(
      findings.includes(
        `Healed by vision: "add-to-cart" not found, clicked at 412,318 (screenshot ${screenshot}). Update your test.`,
      ),
      findings,
    );
    assert.ok(findings.includes("Healed by vision: \"place order button\" not found"), findings);
    // The screenshot already captured for the step is listed as evidence, not replaced by a new capture.
    assert.ok(findings.includes(screenshot), findings);
  });
});

describe("healed counts in metrics", () => {
  const FUNCTIONAL_HEALED_HASH = "15e5235397f758a9";
  const FUNCTIONAL_FAILED_HASH = "a419cba92c4073b5";

  it("counts two healed steps in one passed execution once and only in that execution's group", () => {
    const result = buildMetrics({ summary: summaryWithHealedSteps() });
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    const { metrics } = result;
    // Healed executions, not healed steps: FN-CART-DB has two healed steps.
    assert.deepEqual(metrics.executions, { planned: 9, run: 7, passed: 2, failed: 5, blocked: 1, skipped: 1, healed: 1 });
    const healedRow = metrics.breakdown.find((row) => row.agent === "functional" && row.profile.resolvedHash === FUNCTIONAL_HEALED_HASH);
    assert.equal(healedRow?.healed, 1);
    assert.ok(metrics.breakdown.filter((row) => row !== healedRow).every((row) => row.healed === 0), "other groups are not credited");
    assert.equal(metrics.breakdown.reduce((total, row) => total + (row.healed ?? 0), 0), metrics.executions.healed);
    assert.equal(RunMetricsSchema.safeParse(metrics).success, true);
  });

  it("does not count a healed step on a failed execution", () => {
    const result = buildMetrics({ summary: summaryWithHealedStepOnFailed() });
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    const { metrics } = result;
    assert.equal(metrics.executions.healed, 0);
    const failedRow = metrics.breakdown.find((row) => row.profile.resolvedHash === FUNCTIONAL_FAILED_HASH);
    assert.equal(failedRow?.failed, 1);
    assert.equal(failedRow?.healed, 0);
    assert.ok(metrics.breakdown.every((row) => row.healed === 0));
    assert.equal(RunMetricsSchema.safeParse(metrics).success, true);
  });
});

describe("partial run", () => {
  const summary = summaryOf({ variant: "partial" });

  it("turns missing initial rows into BLOCKED with the interruption reason", () => {
    const blocked = summary.executions.filter((execution) => execution.status === "BLOCKED");
    assert.deepEqual(blocked.map((execution) => execution.executionKey), ["CH-DBLS-IU", "VS-CATP-ML"]);
    assert.match(blocked[0]?.observed ?? "", /sentra stop/);
  });

  it("marks phases never reached as unavailable, not malformed and not empty successes", () => {
    const { model } = summary;
    assert.equal(model.triage.status, "unavailable");
    assert.equal(model.verify.status, "unavailable");
    assert.equal(model.reproResults.status, "unavailable");
  });

  it("cannot look successfully finished", () => {
    const metrics = buildMetrics({ summary });
    assert.equal(metrics.status === "ok" ? metrics.metrics.terminalState : null, "cancelled");
    assert.match(renderTable({ summary, phase: "final" }), /Run cancelled: .*Partial results/);
  });
});

describe("zero confirmed bugs", () => {
  const summary = summaryOf({ variant: "zero-bug" });

  it("says No confirmed bugs, shows scenario totals and does not hide the failed scenario", () => {
    const table = renderTable({ summary, phase: "final" });
    assert.match(table, /No confirmed bugs\. Scenario executions: 3 planned, 3 run, 2 passed, 1 failed/);
    assert.match(renderTable({ summary, phase: "triage" }), /\| FN-OFAL-SF \| {2}\|.*\| Flaky \|/);
  });

  it("maps a legacy flaky note to a report-only projection that is never a bug", () => {
    assert.equal(summary.confirmed.length, 0);
    assert.deepEqual(summary.model.legacyFlakyNotes.map((legacy) => legacy.id), ["SN-9"]);
    const raw = readFileSync(summary.model.legacyFlakyNotes[0]?.path ?? "", "utf8");
    assert.deepEqual(parseBugNote({ text: raw }), { kind: "legacy-flaky", id: "SN-9" });
  });
});

describe("zero executed checks", () => {
  const summary = summaryOf({ variant: "zero-bug" });
  const blocked: RunSummary = { ...summary, executions: summary.executions.map((execution) => ({ ...execution, status: "BLOCKED" })) };

  it("says there are no checks for an empty plan instead of reporting 0 failed", () => {
    const empty: RunSummary = { ...summary, executions: [] };
    const final = renderTable({ summary: empty, phase: "final" });
    assert.match(final, /No checks ran: no checks for this site\./);
    assert.doesNotMatch(final, /0 failed|failed check\(s\)/);
  });

  it("says every planned check was blocked or skipped when none executed", () => {
    const final = renderTable({ summary: blocked, phase: "final" });
    assert.match(final, /No checks ran: all 3 planned checks were blocked or skipped\./);
    assert.doesNotMatch(final, /0 failed|failed check\(s\)/);
    assert.doesNotMatch(final, /Scenario executions:/);
  });

  it("keeps the verdict honest: No checks ran, not No confirmed bugs and not a good tone", () => {
    for (const variant of [blocked, { ...summary, executions: [] } as RunSummary]) {
      const metrics = buildMetrics({ summary: variant });
      assert.equal(metrics.status, "ok");
      if (metrics.status !== "ok") return;
      const config = buildReportConfig({ summary: variant, metrics: metrics.metrics, locations: reportLocations({ reportDir: "/tmp/report" }) });
      assert.equal(config.verdict.title, "No checks ran");
      assert.equal(config.verdict.tone, "bad");
      assert.match(config.verdict.points[0] ?? "", /^No checks ran:/);
      assert.doesNotMatch(JSON.stringify(config.verdict), /0 failed|failed check\(s\)/);
    }
  });

  it("keeps the existing summary when checks ran", () => {
    const final = renderTable({ summary, phase: "final" });
    assert.match(final, /No confirmed bugs\. Scenario executions: 3 planned, 3 run, 2 passed, 1 failed/);
    assert.doesNotMatch(final, /No checks ran/);
  });
});

describe("triage record", () => {
  it("assigns bug ids serially, deduplicates by defect signature and refuses a repeat", async () => {
    const run = prepareRun({ variant: "full" });
    rmSync(run.paths.triageJson);
    rmSync(run.paths.bugsDir, { recursive: true });
    mkdirSync(run.paths.bugsDir);
    const full = TriageFileSchema.parse(JSON.parse(readFileSync(join(FIXTURES, "full", "triage.json"), "utf8")));
    const handler = createTriageRecordHandler(run.locator);
    const confirmed = full.results.filter((result) => result.outcome === "confirmed");
    const assigned: string[] = [];
    for (const result of confirmed) {
      const withoutId = { ...result, bugId: undefined };
      const note =
        result.executionKey === "CH-DBLS-SC"
          ? undefined
          : {
              title: result.executionKey === "VS-CATP-ML" ? "Catalog grid overflows" : "Double submit creates two orders",
              agent: result.executionKey === "VS-CATP-ML" ? ("visual" as const) : ("chaos" as const),
              location: "src/routes/Cart.tsx",
              defectSignature: result.defectSignature,
              expected: "one order",
              actual: "two orders",
              setupSteps: [],
              reproSteps: ["do the thing"],
              profiles: [result.profile],
              faultEvidence: [],
              fixture: null,
              screenshotPaths: [],
              severity: "high" as const,
              area: "Checkout",
            };
      const outcome = await handler({ command: "triage record", runId: run.runId, result: withoutId as TriageResult, bugNote: note });
      assert.equal(outcome.ok, true, JSON.stringify(outcome));
      if (outcome.ok && outcome.result.result.outcome === "confirmed") {
        assigned.push(outcome.result.result.bugId ?? "none");
      }
    }
    assert.deepEqual(assigned, ["SN-1", "SN-1", "SN-2"]);
    const first = confirmed[0];
    assert.ok(first !== undefined);
    const repeat = await handler({ command: "triage record", runId: run.runId, result: { ...first, bugId: undefined } });
    assert.equal(repeat.ok, false);
  });
});
