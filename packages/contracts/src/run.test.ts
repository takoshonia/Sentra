/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ActionTargetSchema,
  ApiFaultSchema,
  BaselineResultSchema,
  BrowserProfileSchema,
  BugNoteSchema,
  CapacityResultSchema,
  ConditionEventSchema,
  ConditionSettingRecordSchema,
  AdmissionEventSchema,
  LockRecordSchema,
  LocalRunCapabilitySchema,
  LocalStartRunRequestSchema,
  LogicalScenarioSchema,
  ProfilesDocumentSchema,
  SourceManifestSchema,
  allowsTargetHost,
  isBotProtection,
  plannedPhases,
  targetModeForUrl,
  FindingRowSchema,
  HandStepSchema,
  NetworkSettingsSchema,
  NO_GIT_COMMIT,
  NO_GIT_STATUS,
  PlanPreviewSchema,
  ReproObservationSchema,
  ReproResultSchema,
  RouteMapSchema,
  RunConfigSchema,
  RunMetricsSchema,
  RunnerCommandSchema,
  RunnerRequestSchema,
  RunnerResponseSchema,
  RunRecordSchema,
  RunResourcesSchema,
  RunStateSchema,
  ScenarioPlanSchema,
  StepLogEntrySchema,
  TriageResultSchema,
  VerifyResultSchema,
  VisionUrlSchema,
  VisualIssueSchema,
} from "./run.js";
import type {
  BaselineResult,
  BrowserProfile,
  CapacityResult,
  ConditionEvent,
  ProfileRef,
  ReproResult,
  RunConfig,
  RunMetrics,
  RunRecord,
  ScenarioPlan,
  StepLogEntry,
  TierMeasurement,
  TriageResult,
  VerifyResult,
} from "./run.js";

// Run with `npx tsx --test packages/contracts/src/run.test.ts` when asked. Not run by default.


const desktop: BrowserProfile = {
  id: "desktop-baseline", revision: 1, resolvedHash: "9f2c1a7e44b0d3a8", engine: "chromium",
  screen: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, touch: false, input: "mouse" },
  network: { mode: "normal" }, apiRules: [], user: { kind: "normal" }, cpuSlowdownRate: null,
  cachePolicy: { httpCache: "default", serviceWorkers: "block" }, pagesPerContext: 1, support: { status: "supported" }, capabilityGaps: [],
};
const mobile: BrowserProfile = { ...desktop, id: "mobile-layout", resolvedHash: "1b7d90c2e35a6f41",
  screen: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, touch: true, input: "touch" } };
const slow: BrowserProfile = { ...desktop, id: "slow-connection", resolvedHash: "c04e8a19d27b5563",
  network: { mode: "throttled", scope: "page", addedLatencyMs: 150, downloadKbitPerSecond: 1500, uploadKbitPerSecond: 750 },
  cachePolicy: { httpCache: "disabled", serviceWorkers: "block" },
  capabilityGaps: [{ capability: "popup-transport-unshaped", status: "unsupported", reason: "Shaping is per page target; a popup or extra page is unshaped, so the execution is BLOCKED" }] };
const serviceFailure: BrowserProfile = { ...desktop, id: "service-failure", resolvedHash: "7a33f0b8c1e29d05",
  apiRules: [{ id: "orders-503", match: { method: "GET", relativePath: "/api/orders", occurrence: 1 },
    trigger: { kind: "after-step", stepIndex: 1 }, fixtureOnly: true, fault: { kind: "http-error", status: 503, body: null } }] };
const impatient: BrowserProfile = { ...desktop, id: "impatient-user", resolvedHash: "e5198b6d3f70a2c4",
  apiRules: [{ id: "submit-delay", match: { method: "POST", relativePath: "/api/orders", occurrence: 1 },
    trigger: { kind: "after-step", stepIndex: 2 }, fixtureOnly: true, fault: { kind: "delay", delayMs: 2000 } }],
  user: { kind: "repeat-action", action: "double-click", count: 2, intervalMs: 50,
    trigger: { kind: "pending-request", match: { method: "POST", relativePath: "/api/orders", occurrence: 1 } } } };
const bundles = [desktop, mobile, slow, serviceFailure, impatient];
const ref = (p: BrowserProfile): ProfileRef => ({ id: p.id, revision: p.revision, resolvedHash: p.resolvedHash });

const plan: ScenarioPlan = {
  runId: "2026-11-28-demo",
  flows: [{ name: "Checkout", routeIds: ["route-cart", "route-checkout"] }],
  scope: { kind: "named", flowNames: ["checkout"] },
  scenarios: [
    { id: "FN-CART", agent: "functional", flow: "Checkout", title: "Place an order from the cart" },
    { id: "CH-DBLS", agent: "chaos", flow: "Checkout", title: "Double submit while the order request is pending" },
  ],
  executions: [
    { executionKey: "FN-CART-DB", scenarioId: "FN-CART", engine: "chromium", profile: desktop, agent: "functional", flow: "Checkout",
      setup: [{ kind: "open", path: "/cart", instruction: "Open the cart" }],
      actions: [{ kind: "click", target: { by: "text", value: "Place order" }, instruction: "Submit the order",
        expectation: { kind: "text-visible", text: "Order placed" } }],
      checks: [{ description: "Confirmation is shown", expectation: { kind: "url-contains", text: "/confirmation" } }],
      timings: { actionTimeoutMs: 10000, executionTimeoutMs: 60000 }, triggers: [], expectedResult: {},
      routeIds: ["route-cart", "route-checkout"], fixture: { required: false }, support: { status: "supported" } },
    { executionKey: "FN-CART-SC", scenarioId: "FN-CART", engine: "chromium", profile: slow, agent: "functional", flow: "Checkout",
      setup: [{ kind: "open", path: "/cart", instruction: "Open the cart" }],
      actions: [{ kind: "click", target: { by: "text", value: "Place order" }, instruction: "Submit the order" }],
      checks: [{ description: "Loading state then confirmation", expectation: { kind: "text-visible", text: "Order placed" } }],
      timings: { actionTimeoutMs: 10000, executionTimeoutMs: 60000 }, triggers: [],
      expectedResult: { loading: "Spinner visible while the request transfers", recovery: "Confirmation appears without reload" },
      routeIds: ["route-cart", "route-checkout"], fixture: { required: false }, support: { status: "supported" } },
    { executionKey: "CH-DBLS-IU", scenarioId: "CH-DBLS", engine: "chromium", profile: impatient, agent: "chaos", flow: "Checkout",
      setup: [{ kind: "open", path: "/cart", instruction: "Open the cart" }],
      actions: [{ kind: "double-click", target: { by: "text", value: "Place order" },
        instruction: "Double-click submit while the order request is held" }],
      checks: [{ description: "Exactly one order exists", expectation: { kind: "text-visible", text: "1 order" } }],
      timings: { actionTimeoutMs: 10000, executionTimeoutMs: 60000 },
      triggers: [{ kind: "pending-request", match: { method: "POST", relativePath: "/api/orders", occurrence: 1 } }],
      expectedResult: { loading: "Submit disabled while pending", recovery: "One order after the delayed response" },
      routeIds: ["route-cart"], fixture: { required: true, fixtureId: "verification-app", stateSeed: "seed-checkout-1" },
      support: { status: "supported" } },
  ],
};

const firedDelay: ConditionEvent = {
  id: "ce-1", executionKey: "CH-DBLS-IU", attemptId: "CH-DBLS-IU-retry", profileHash: impatient.resolvedHash,
  condition: "api-delay", scheduledAt: "2026-11-28T10:00:01.000Z", firedAt: "2026-11-28T10:00:02.100Z",
  restoredAt: "2026-11-28T10:00:04.150Z", trigger: { kind: "after-step", stepIndex: 2 },
  requestMatch: { method: "POST", relativePath: "/api/orders", occurrence: 1 },
  measurements: [{ metric: "delay-ms", target: 2000, observed: 2049 }], origin: "expected-injection", cleanup: "restored",
};

const triage: TriageResult = {
  runId: "2026-11-28-demo", executionKey: "CH-DBLS-IU", scenarioId: "CH-DBLS", engine: "chromium", profile: ref(impatient),
  conditionEvidence: [firedDelay],
  initialObservation: { observed: "Two orders created after a double click", screenshotPath: "/repo/.sentra/runs/2026-11-28-demo/CH/CH-DBLS-IU-step3.png" },
  reason: "Retry reproduced two orders with the same fired delay",
  outcome: "confirmed",
  retry: { attemptId: "CH-DBLS-IU-retry", evidence: "Order list shows 2 orders", screenshotPath: "/repo/.sentra/runs/2026-11-28-demo/CH/CH-DBLS-IU-retry.png", status: "fail" },
  defectSignature: "duplicate-order-on-double-submit",
};

function reproResult(over: Partial<ReproResult> & Pick<ReproResult, "target" | "attemptId" | "outcome">): ReproResult {
  const present = over.outcome === "bug-present";
  return {
    bugId: "SN-1", baseUrl: "http://127.0.0.1:5301", exitCode: present ? 1 : 0, durationMs: 4210, outputTail: "",
    reproHash: "b81f5c0a99d2e317", engine: "chromium", profile: ref(impatient),
    faultSelectors: [{ method: "POST", relativePath: "/api/orders", occurrence: 1 }], firedConditions: [firedDelay],
    fixture: { fixtureId: "verification-app", stateSeed: "seed-checkout-1", resetId: `reset-${over.attemptId}` },
    defectSignature: "duplicate-order-on-double-submit", expectedObservation: "exactly one order exists",
    completionMarker: { status: "valid", observation: {
      result: present ? "defect-present" : "expected-behavior", defectSignature: "duplicate-order-on-double-submit",
      expectedObservation: "exactly one order exists", measuredActual: { orderCount: present ? 2 : 1 },
      expectationCheck: { matched: !present, detail: "orderCount === 1" }, defectCheck: { matched: present, detail: "orderCount > 1" } } },
    setupState: "ready", executionErrorReason: null, ...over,
  };
}

const baseline: BaselineResult = {
  bugId: "SN-1", recordedCommit: "61b43ed0000000000000000000000000000000aa", reproHash: "b81f5c0a99d2e317", planHash: "4d6e2b90f1c37a58",
  engine: "chromium", profile: ref(impatient),
  devAttempts: [reproResult({ target: "dev", attemptId: "dev-1", outcome: "bug-present" }), reproResult({ target: "dev", attemptId: "dev-2", outcome: "bug-present" })],
  cleanHeadAttempts: [reproResult({ target: "worktree-before", attemptId: "head-1", outcome: "bug-present" }), reproResult({ target: "worktree-before", attemptId: "head-2", outcome: "bug-present" })],
  sourceFingerprint: "a73c9d10e8b2f465", eligibility: { eligible: true },
};

const step: StepLogEntry = {
  runId: "2026-11-28-demo", sessionId: "sess-7", agent: "functional", engine: "chromium", profile: ref(desktop),
  scenarioId: "FN-CART", executionKey: "FN-CART-DB",
  conditions: [{ axis: "screen", requested: "1440x900 scale 1 no-touch", applied: "1440x900 scale 1 no-touch" }, { axis: "network", requested: "normal", applied: "normal" }],
  conditionEventIds: [], errors: [], scenarioKey: "FN-CART-DB", purpose: "test", attemptId: "FN-CART-DB-a1", targetInstance: "dev",
  currentUrl: "http://localhost:5173/confirmation", transportUrl: "http://localhost:5173/confirmation", navigationSucceeded: true,
  stepIndex: 1, timestamp: "2026-11-28T10:01:12.000Z", actionKind: "click", instruction: "Submit the order",
  target: { by: "text", value: "Place order" }, viewport: { width: 1440, height: 900 }, clickPoint: { x: 720, y: 512 },
  modelLabel: "claude-sonnet-5-5", expectation: { kind: "text-visible", text: "Order placed" }, expectationMet: true,
  screenshot: { status: "captured", path: "/repo/.sentra/runs/2026-11-28-demo/FN/01-FN-CART-DB-step1.png" }, durationMs: 1830,
  inputTokens: null, outputTokens: null, costUsd: null, inRepro: false, errorText: null,
};

const verifyPending: VerifyResult = {
  bugId: "SN-1", worktreePath: "/repo/.sentra/worktrees/2026-11-28-demo/SN-1", patchFingerprint: "d2f6a0c85b19e743", changedFiles: ["src/routes/Cart.tsx"],
  reproBefore: { status: "recorded", attempts: [reproResult({ target: "worktree-before", attemptId: "vb-1", outcome: "bug-present" }), reproResult({ target: "worktree-before", attemptId: "vb-2", outcome: "bug-present" })] },
  reproAfter: { status: "recorded", attempts: [reproResult({ target: "worktree-after", attemptId: "va-1", outcome: "bug-absent" }), reproResult({ target: "worktree-after", attemptId: "va-2", outcome: "bug-absent" })] },
  otherRepros: { requiredBugIds: [], results: [] },
  impactedScenarios: [
    { executionKey: "CH-DBLS-IU", selectionReason: "bug's own scenario", ownScenario: true, baselineStatus: null, patchedStatus: null, baselineDefectSignature: null, patchedDefectSignature: null },
    { executionKey: "FN-CART-DB", selectionReason: "Cart.tsx is a source file of route-cart", ownScenario: false, baselineStatus: null, patchedStatus: null, baselineDefectSignature: null, patchedDefectSignature: null },
  ],
  incompleteReasons: [], state: { status: "awaiting-scenarios", baselinePort: 5301, patchedPort: 5302 },
};

const partialRun: RunRecord = {
  config: {
    runId: "2026-11-28-demo", name: "demo", appUrl: "http://localhost:5173", repoPath: "/Users/dev/example-shop",
    targetMode: "local", allowWrites: false, startCommand: "npm run dev -- --port {port}",
    portBinding: { kind: "placeholder" }, engines: ["chromium"], profiles: bundles.map(ref), requestedBrowserSlots: 10, capacityArtifact: { path: ".sentra/runs/2026-11-28-demo/capacity.json" },
    fixture: { declared: false }, browserLocalState: { supported: true }, scope: { kind: "all" }, mode: "fix", agents: ["functional", "chaos", "visual"],
    commitSha: "61b43ed0000000000000000000000000000000aa", gitStatus: " M src/App.jsx", sourceFingerprint: { hash: "a73c9d10e8b2f465", includesTracked: true, includesUntracked: true, exclusions: [".git", ".sentra", "node_modules", "dist"] },
    startedAt: "2026-11-28T10:00:00.000Z", executionDeadlineAt: "2026-11-28T10:30:00.000Z",
    limits: { executionBudgetMs: 1800000, cleanupGraceMs: 120000, actionTimeoutMs: 10000, startupTimeoutMs: 60000, reproTimeoutMs: 60000, fixAgentTimeoutMs: 300000, maxModelTestingRoles: 3, maxFixAuthors: 2 },
  },
  state: { phase: "cancelled", endedAt: "2026-11-28T10:12:40.000Z", reason: "`sentra stop` received during testing" },
  completedPhases: ["preparing", "mapping"],
  sourceDrift: { checkedAt: "2026-11-28T10:12:00.000Z", drifted: false, observedFingerprint: "a73c9d10e8b2f465", changedPaths: [] },
  updatedAt: "2026-11-28T10:12:41.000Z",
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

function verifiedSample(): VerifyResult {
  const verified = clone(verifyPending);
  verified.state = { status: "verified" };
  verified.impactedScenarios = [
    { executionKey: "CH-DBLS-IU", selectionReason: "bug's own scenario", ownScenario: true, baselineStatus: "FAIL", patchedStatus: "PASS", baselineDefectSignature: "duplicate-order-on-double-submit", patchedDefectSignature: null },
    { executionKey: "FN-CART-DB", selectionReason: "Cart.tsx is a source file of route-cart", ownScenario: false, baselineStatus: "PASS", patchedStatus: "PASS", baselineDefectSignature: null, patchedDefectSignature: null },
  ];
  return verified;
}

function metricsSample(): RunMetrics {
  const counts = { planned: 3, run: 3, passed: 2, failed: 1, blocked: 0, skipped: 0 };
  return {
    runId: "2026-11-28-demo",
    startedAt: "2026-11-28T10:00:00.000Z",
    endedAt: "2026-11-28T10:20:00.000Z",
    terminalState: "finished",
    terminalReason: null,
    missingArtifacts: [],
    agents: [
      {
        agent: "functional",
        runner: {
          runnerKind: "local", engine: "chromium", browserName: "Chromium", browserVersion: "159.0.8154.6", launchMode: "headless-shell", os: "macOS 26",
          viewport: { width: 1440, height: 900 }, touch: false, emulated: true, profile: ref(desktop),
          displayText: "Chromium 159 / desktop-baseline r1 (simulated, host macOS)",
        },
      },
    ],
    executions: counts,
    breakdown: [{ agent: "functional", engine: "chromium", profile: ref(desktop), ...counts }],
    distinctLogicalScenarios: 2,
    concurrency: { requested: 10, validated: 2, effective: 2, peakProcesses: 2, peakContexts: 2, peakPages: 2 },
    modelRoles: { testingRolesUsed: 2, fixAuthorsUsed: 1 },
    confirmedBugs: 1,
    flakyFailures: 0,
    inconclusiveRetries: 0,
    reprosFailedAsExpected: 1,
    fixesVerified: 1,
    cost: { recordedCostUsd: null, recordedInputTokens: null, recordedOutputTokens: null, stepsWithRecordedCost: 0, totalSteps: 40 },
  };
}

describe("run contracts: valid samples", () => {
  it("parses the five demo profile bundles", () => {
    for (const profile of bundles) assert.ok(BrowserProfileSchema.safeParse(profile).success, profile.id);
  });

  it("parses plan, triage, baseline, step, pending verification and partial run", () => {
    assert.ok(ScenarioPlanSchema.safeParse(plan).success);
    assert.ok(TriageResultSchema.safeParse(triage).success);
    assert.ok(BaselineResultSchema.safeParse(baseline).success);
    assert.ok(StepLogEntrySchema.safeParse(step).success);
    assert.ok(VerifyResultSchema.safeParse(verifyPending).success);
    assert.ok(RunRecordSchema.safeParse(partialRun).success);
    assert.ok(RunMetricsSchema.safeParse(metricsSample()).success);
  });

  it("parses a verified result that has every required check", () => {
    assert.ok(VerifyResultSchema.safeParse(verifiedSample()).success);
  });

  it("keeps null for absent cost and accepts a supplied zero", () => {
    const parsed = StepLogEntrySchema.parse(step);
    assert.equal(parsed.costUsd, null);
    assert.equal(parsed.inputTokens, null);
    assert.equal(StepLogEntrySchema.parse({ ...step, costUsd: 0 }).costUsd, 0);
    assert.equal(StepLogEntrySchema.safeParse({ ...step, costUsd: undefined }).success, false);
  });

  it("keeps unique execution keys stable across profiles of one logical scenario", () => {
    const keys = plan.executions.filter((execution) => execution.scenarioId === "FN-CART").map((e) => e.executionKey);
    assert.deepEqual(keys, ["FN-CART-DB", "FN-CART-SC"]);
    assert.ok(RunnerRequestSchema.safeParse({ command: "scenario run", runId: "r", executionKeys: keys }).success);
  });
});

describe("run contracts: runner commands", () => {
  it("rejects an unknown command", () => {
    assert.equal(RunnerRequestSchema.safeParse({ command: "launch", runId: "r" }).success, false);
    assert.equal(RunnerResponseSchema.safeParse({ command: "launch", ok: true, result: {} }).success, false);
  });

  it("accepts every declared command name as a request option", () => {
    const declared = RunnerRequestSchema.options.map((option) => option.shape.command.value);
    assert.deepEqual([...declared].sort(), [...RunnerCommandSchema.options].sort());
  });

  it("requires a base URL for a session without a run id", () => {
    const request = {
      command: "session open", attemptId: "a1", executionKey: null, targetInstance: "dev", profile: desktop,
    };
    assert.equal(RunnerRequestSchema.safeParse(request).success, false);
    assert.ok(RunnerRequestSchema.safeParse({ ...request, baseUrl: "http://127.0.0.1:3000" }).success);
    assert.ok(RunnerRequestSchema.safeParse({ ...request, runId: "r" }).success);
  });

  it("returns ok with a typed result or an error code and message", () => {
    assert.ok(RunnerResponseSchema.safeParse({ command: "table", ok: true, result: { markdown: "| a |" } }).success);
    assert.ok(RunnerResponseSchema.safeParse({ command: "table", ok: false, error: { code: "run-not-found", message: "no run" } }).success);
    assert.equal(RunnerResponseSchema.safeParse({ command: "table", ok: true, result: {} }).success, false);
  });

  it("rejects a run end without a reason unless finished", () => {
    assert.equal(RunnerRequestSchema.safeParse({ command: "run end", runId: "r", state: "failed" }).success, false);
    assert.ok(RunnerRequestSchema.safeParse({ command: "run end", runId: "r", state: "finished" }).success);
  });

  it("rejects a worker ceiling outside 1-50", () => {
    const init = {
      command: "run init", name: "demo", appUrl: "http://localhost:5173", repoPath: "/r", startCommand: "npm run dev -- --port {port}",
      scope: { kind: "all" }, mode: "fix", agents: ["functional"],
    };
    assert.ok(RunnerRequestSchema.safeParse({ ...init, requestedBrowserSlots: 50 }).success);
    assert.equal(RunnerRequestSchema.safeParse({ ...init, requestedBrowserSlots: 0 }).success, false);
    assert.equal(RunnerRequestSchema.safeParse({ ...init, requestedBrowserSlots: 51 }).success, false);
    const config = clone(partialRun.config);
    assert.equal(RunConfigSchema.safeParse({ ...config, requestedBrowserSlots: 51 }).success, false);
    assert.equal(RunConfigSchema.safeParse({ ...config, requestedBrowserSlots: 0 }).success, false);
  });

  it("rejects limits that expand the locked defaults", () => {
    const init = {
      command: "run init", name: "demo", appUrl: "http://localhost:5173", repoPath: "/r", startCommand: "npm run dev -- --port {port}",
      scope: { kind: "all" }, mode: "fix", agents: ["functional"],
    };
    assert.ok(RunnerRequestSchema.safeParse({ ...init, limits: { executionBudgetMs: 60000 } }).success);
    assert.equal(RunnerRequestSchema.safeParse({ ...init, limits: { executionBudgetMs: 3600000 } }).success, false);
  });

  it("carries an optional crawl cap and auto-check profiles on run init", () => {
    const init = {
      command: "run init", name: "demo", appUrl: "http://localhost:5173", repoPath: "/r", startCommand: "npm run dev -- --port {port}",
      scope: { kind: "all" }, mode: "fix", agents: ["functional"],
    };
    assert.ok(RunnerRequestSchema.safeParse({ ...init, maxPages: 1, autoCheckProfiles: ["desktop-baseline"] }).success);
    assert.ok(RunnerRequestSchema.safeParse({ ...init, maxPages: 50, autoCheckProfiles: ["desktop-baseline", "mobile-layout"] }).success);
    assert.equal(RunnerRequestSchema.safeParse({ ...init, maxPages: 0 }).success, false);
    assert.equal(RunnerRequestSchema.safeParse({ ...init, maxPages: 51 }).success, false);
    assert.equal(RunnerRequestSchema.safeParse({ ...init, autoCheckProfiles: [] }).success, false);
    assert.equal(RunnerRequestSchema.safeParse({ ...init, autoCheckProfiles: ["slow-connection"] }).success, false);
    assert.equal(RunConfigSchema.safeParse({ ...clone(partialRun.config), autoCheckProfiles: ["mobile-layout", "mobile-layout"] }).success, false);
  });

  it("parses a plan preview and its two commands", () => {
    const preview = {
      runId: "r",
      createdAt: "2026-11-28T10:00:00.000Z",
      expiresAt: "2026-11-28T10:00:05.000Z",
      state: "waiting",
      pages: [{ page: "/", url: "https://example.com/", executionKeys: ["FN-PAGE-1-DB"] }],
      profileIds: ["desktop-baseline", "mobile-layout"],
      checks: 1,
      approvedExecutionKeys: null,
      decidedAt: null,
    };
    assert.ok(PlanPreviewSchema.safeParse(preview).success);
    assert.ok(PlanPreviewSchema.safeParse({ ...preview, state: "approved", approvedExecutionKeys: ["FN-PAGE-1-DB"], decidedAt: "2026-11-28T10:00:04.000Z" }).success);
    assert.equal(PlanPreviewSchema.safeParse({ ...preview, state: "waiting", pages: [{ page: "/", url: "https://example.com/", executionKeys: [] }] }).success, false);
    assert.ok(RunnerRequestSchema.safeParse({ command: "plan preview", runId: "r" }).success);
    assert.ok(RunnerResponseSchema.safeParse({ command: "plan preview", ok: true, result: { preview } }).success);
    assert.ok(RunnerRequestSchema.safeParse({ command: "plan decide", runId: "r", decision: "approve", pages: ["/"], profileIds: ["desktop-baseline"] }).success);
    assert.ok(RunnerRequestSchema.safeParse({ command: "plan decide", runId: "r", decision: "cancel" }).success);
    assert.equal(RunnerRequestSchema.safeParse({ command: "plan decide", runId: "r", decision: "maybe" }).success, false);
    assert.ok(
      RunnerResponseSchema.safeParse({ command: "plan decide", ok: true, result: { preview: { ...preview, state: "approved", approvedExecutionKeys: ["FN-PAGE-1-DB"], decidedAt: "2026-11-28T10:00:04.000Z" }, keptExecutionKeys: ["FN-PAGE-1-DB"] } }).success,
    );
  });
});

describe("run contracts: lifecycle", () => {
  it("rejects failed, cancelled and timed-out states without a reason", () => {
    for (const phase of ["failed", "cancelled", "timed-out"] as const) {
      assert.equal(RunStateSchema.safeParse({ phase, endedAt: "2026-11-28T10:12:40.000Z" }).success, false, phase);
      assert.ok(RunStateSchema.safeParse({ phase, endedAt: "2026-11-28T10:12:40.000Z", reason: "stopped" }).success, phase);
    }
  });

  it("does not let a partial run look finished", () => {
    const record = clone(partialRun);
    record.state = { phase: "finished", endedAt: "2026-11-28T10:12:40.000Z" };
    assert.equal(RunRecordSchema.safeParse(record).success, false);
    record.completedPhases = ["preparing", "mapping", "testing", "triage", "reproducing", "fixing", "verifying", "reporting"];
    assert.ok(RunRecordSchema.safeParse(record).success);
  });

  it("requires only the report-only phases for a report-only finish", () => {
    const record = clone(partialRun);
    record.config.mode = "report-only";
    record.state = { phase: "finished", endedAt: "2026-11-28T10:12:40.000Z" };
    record.completedPhases = ["preparing", "mapping", "testing", "triage", "reproducing", "reporting"];
    assert.ok(RunRecordSchema.safeParse(record).success);
  });

  it("requires recorded source-fingerprint exclusions", () => {
    const config = clone(partialRun.config);
    config.sourceFingerprint.exclusions = ["node_modules"];
    assert.equal(RunConfigSchema.safeParse(config).success, false);
  });

  it("parses a public config that records no git repository", () => {
    const config: RunConfig = {
      ...clone(partialRun.config),
      targetMode: "public",
      appUrl: "https://example.com",
      repoPath: "/tmp/not-a-repo",
      startCommand: "",
      portBinding: { kind: "external" },
      mode: "report-only",
      requestedBrowserSlots: 2,
      commitSha: NO_GIT_COMMIT,
      gitStatus: NO_GIT_STATUS,
      sourceFingerprint: { hash: NO_GIT_COMMIT, includesTracked: false, includesUntracked: false, exclusions: [".git", ".sentra"] },
    };
    assert.ok(RunConfigSchema.safeParse(config).success);
    assert.ok(RunRecordSchema.safeParse({ ...partialRun, config }).success);
    // The sentinel is a public-run record only: a local run still needs a real fingerprint.
    assert.equal(RunConfigSchema.safeParse({ ...config, targetMode: "local", startCommand: "npm run dev -- --port {port}" }).success, false);
  });
});

describe("run contracts: profiles and conditions", () => {
  it("rejects unsupported engine and touch settings", () => {
    assert.equal(BrowserProfileSchema.safeParse({ ...desktop, engine: "webkit", cpuSlowdownRate: 4 }).success, false);
    assert.ok(BrowserProfileSchema.safeParse({ ...desktop, cpuSlowdownRate: 4 }).success);
    const touchWithMouse = { ...desktop, screen: { ...desktop.screen, touch: true } };
    assert.equal(BrowserProfileSchema.safeParse(touchWithMouse).success, false);
  });

  it("rejects unscoped API injections", () => {
    const rule = serviceFailure.apiRules[0];
    assert.ok(rule);
    const withRule = (patch: object) => ({ ...serviceFailure, apiRules: [{ ...rule, ...patch }] });
    assert.equal(BrowserProfileSchema.safeParse(withRule({ fixtureOnly: false })).success, false);
    assert.equal(
      BrowserProfileSchema.safeParse(withRule({ match: { ...rule.match, relativePath: "http://prod.example.com/api" } })).success,
      false,
    );
    assert.equal(BrowserProfileSchema.safeParse(withRule({ match: { ...rule.match, relativePath: "/api/*" } })).success, false);
    assert.equal(BrowserProfileSchema.safeParse(withRule({ match: { ...rule.match, method: "ANY" } })).success, false);
    assert.equal(BrowserProfileSchema.safeParse(withRule({ match: { ...rule.match, occurrence: 0 } })).success, false);
  });

  it("requires an application timeout fault to be held past the app deadline", () => {
    const fault = { kind: "application-timeout", appTimeoutMs: 3000, holdMs: 5000 };
    assert.ok(ApiFaultSchema.safeParse(fault).success);
    assert.equal(ApiFaultSchema.safeParse({ ...fault, holdMs: 2000 }).success, false);
  });

  it("keeps latency/bandwidth shaping distinct from API delay", () => {
    assert.ok(NetworkSettingsSchema.safeParse(slow.network).success);
    assert.equal(NetworkSettingsSchema.safeParse({ mode: "throttled", addedLatencyMs: 150 }).success, false);
    assert.equal(NetworkSettingsSchema.safeParse({ mode: "delay", delayMs: 2000 }).success, false);
  });

  it("rejects a condition event whose profile hash differs from the triage profile", () => {
    const mismatched = clone(triage);
    mismatched.conditionEvidence = [{ ...firedDelay, profileHash: "ffffffffffffffff" }];
    assert.equal(TriageResultSchema.safeParse(mismatched).success, false);
  });

  it("rejects a restored condition that never fired", () => {
    assert.equal(ConditionEventSchema.safeParse({ ...firedDelay, firedAt: null }).success, false);
  });
});

describe("run contracts: scenario plan", () => {
  it("rejects an execution that references an unknown scenario or flow", () => {
    const badScenario = clone(plan);
    const first = badScenario.executions[0];
    assert.ok(first);
    first.scenarioId = "FN-MISS";
    assert.equal(ScenarioPlanSchema.safeParse(badScenario).success, false);

    const badFlow = clone(plan);
    const scenario = badFlow.scenarios[0];
    assert.ok(scenario);
    scenario.flow = "Missing flow";
    assert.equal(ScenarioPlanSchema.safeParse(badFlow).success, false);
  });

  it("rejects duplicate execution keys", () => {
    const duplicate = clone(plan);
    const second = duplicate.executions[1];
    assert.ok(second);
    second.executionKey = "FN-CART-DB";
    assert.equal(ScenarioPlanSchema.safeParse(duplicate).success, false);
  });

  it("does not silently broaden an unknown named scope", () => {
    const unknownScope = clone(plan);
    unknownScope.scope = { kind: "named", flowNames: ["Checkout", "Nonexistent"] };
    assert.equal(ScenarioPlanSchema.safeParse(unknownScope).success, false);
  });

  it("rejects an execution whose flow is outside the selected scope", () => {
    const outside = clone(plan);
    outside.flows.push({ name: "Search", routeIds: ["route-search"] });
    outside.scope = { kind: "named", flowNames: ["Search"] };
    assert.equal(ScenarioPlanSchema.safeParse(outside).success, false);
  });

  it("requires a disposable fixture for API injection", () => {
    const noFixture = clone(plan);
    const chaos = noFixture.executions.find((execution) => execution.executionKey === "CH-DBLS-IU");
    assert.ok(chaos);
    chaos.fixture = { required: false };
    assert.equal(ScenarioPlanSchema.safeParse(noFixture).success, false);
  });

  it("requires an expected result for a supported adverse execution", () => {
    const noExpectation = clone(plan);
    const slowExecution = noExpectation.executions.find((execution) => execution.executionKey === "FN-CART-SC");
    assert.ok(slowExecution);
    slowExecution.expectedResult = {};
    assert.equal(ScenarioPlanSchema.safeParse(noExpectation).success, false);
    slowExecution.support = { status: "untested", reason: "no known recovery expectation" };
    assert.ok(ScenarioPlanSchema.safeParse(noExpectation).success);
  });

  it("rejects prose as the only deterministic action", () => {
    const prose = clone(plan);
    const first = prose.executions[0];
    assert.ok(first);
    first.actions = [{ kind: "tap", instruction: "tap it" } as never];
    assert.equal(ScenarioPlanSchema.safeParse(prose).success, false);
  });
});

describe("run contracts: triage, repro and baseline", () => {
  it("allows a bug id only on a confirmed triage result", () => {
    assert.ok(TriageResultSchema.safeParse({ ...triage, bugId: "SN-1" }).success);
    const flaky = {
      ...triage, outcome: "flaky", retry: { ...triage.retry, status: "pass" }, defectSignature: null, bugId: "SN-2",
    };
    assert.equal(TriageResultSchema.safeParse(flaky).success, false);
    const inconclusive = {
      ...triage, outcome: "inconclusive", retry: { ...triage.retry, status: "blocked" }, defectSignature: null,
    };
    assert.ok(TriageResultSchema.safeParse(inconclusive).success);
  });

  it("does not let a passing retry confirm a bug", () => {
    assert.equal(TriageResultSchema.safeParse({ ...triage, retry: { ...triage.retry, status: "pass" } }).success, false);
  });

  it("does not accept an exit code alone as bug evidence", () => {
    const noMarker = { ...reproResult({ target: "dev", attemptId: "x", outcome: "bug-present" }), completionMarker: { status: "missing", reason: "no marker" } };
    assert.equal(ReproResultSchema.safeParse(noMarker).success, false);
    const wrongExit = { ...reproResult({ target: "dev", attemptId: "x", outcome: "bug-present" }), exitCode: 2 };
    assert.equal(ReproResultSchema.safeParse(wrongExit).success, false);
  });

  it("requires a reason for script errors and blocked repros", () => {
    const errored = { ...reproResult({ target: "dev", attemptId: "x", outcome: "script-error" }), exitCode: 3 };
    assert.equal(ReproResultSchema.safeParse(errored).success, false);
    assert.ok(ReproResultSchema.safeParse({ ...errored, executionErrorReason: "module threw" }).success);
  });

  it("requires fired-condition evidence for every original fault selector", () => {
    const missingFault = { ...reproResult({ target: "dev", attemptId: "x", outcome: "bug-present" }), firedConditions: [] };
    assert.equal(ReproResultSchema.safeParse(missingFault).success, false);
  });

  it("rejects an eligible baseline without two matching bug-present attempts per side", () => {
    const single = clone(baseline);
    single.cleanHeadAttempts = single.cleanHeadAttempts.slice(0, 1);
    assert.equal(BaselineResultSchema.safeParse(single).success, false);
    assert.ok(BaselineResultSchema.safeParse({ ...single, eligibility: { eligible: false, reason: "dirty-only defect" } }).success);
  });

  it("rejects a baseline attempt that used another profile hash", () => {
    const drifted = clone(baseline);
    const attempt = drifted.devAttempts[0];
    assert.ok(attempt);
    attempt.profile = { ...attempt.profile, resolvedHash: "ffffffffffffffff" };
    assert.equal(BaselineResultSchema.safeParse(drifted).success, false);
  });
});

describe("run contracts: verification", () => {
  it("never treats a pending result as verified", () => {
    const pending = VerifyResultSchema.parse(verifyPending);
    assert.equal(pending.state.status, "awaiting-scenarios");
    const premature = clone(verifyPending);
    premature.state = { status: "verified" };
    assert.equal(VerifyResultSchema.safeParse(premature).success, false);
  });

  it("fails closed when a required replay result is missing", () => {
    const missing = verifiedSample();
    const scenario = missing.impactedScenarios[1];
    assert.ok(scenario);
    scenario.patchedStatus = null;
    assert.equal(VerifyResultSchema.safeParse(missing).success, false);
  });

  it("rejects a regression and a changed known failure", () => {
    const regression = verifiedSample();
    const scenario = regression.impactedScenarios[1];
    assert.ok(scenario);
    scenario.patchedStatus = "FAIL";
    assert.equal(VerifyResultSchema.safeParse(regression).success, false);

    const changed = verifiedSample();
    const known = changed.impactedScenarios[1];
    assert.ok(known);
    known.baselineStatus = "FAIL";
    known.patchedStatus = "FAIL";
    known.baselineDefectSignature = "a";
    known.patchedDefectSignature = "b";
    assert.equal(VerifyResultSchema.safeParse(changed).success, false);
  });

  it("rejects a verified result with a missing other-repro result or incomplete reasons", () => {
    const missingOther = verifiedSample();
    missingOther.otherRepros = { requiredBugIds: ["SN-2"], results: [] };
    assert.equal(VerifyResultSchema.safeParse(missingOther).success, false);

    const incomplete = verifiedSample();
    incomplete.incompleteReasons = ["baseline port unreachable"];
    assert.equal(VerifyResultSchema.safeParse(incomplete).success, false);
  });

  it("rejects equal script errors on both sides", () => {
    const equalErrors = verifiedSample();
    const errored = (side: "before" | "after") => ({
      ...reproResult({
        target: side === "before" ? "worktree-before" : "worktree-after", attemptId: `e-${side}`, outcome: "script-error",
      }),
      bugId: "SN-2", exitCode: 3, executionErrorReason: "module threw",
    });
    equalErrors.otherRepros = {
      requiredBugIds: ["SN-2"],
      results: [{ bugId: "SN-2", before: [errored("before"), errored("before")], after: [errored("after"), errored("after")] }],
    };
    assert.equal(VerifyResultSchema.safeParse(equalErrors).success, false);
  });

  it("rejects verified repro evidence that is missing or has a different profile hash", () => {
    const noBefore = verifiedSample();
    noBefore.reproBefore = { status: "missing", reason: "worktree never started" };
    assert.equal(VerifyResultSchema.safeParse(noBefore).success, false);

    const drifted = verifiedSample();
    const evidence = drifted.reproAfter;
    assert.equal(evidence.status, "recorded");
    if (evidence.status === "recorded") {
      const attempt = evidence.attempts[0];
      assert.ok(attempt);
      attempt.profile = { ...attempt.profile, resolvedHash: "ffffffffffffffff" };
    }
    assert.equal(VerifyResultSchema.safeParse(drifted).success, false);
  });

  it("rejects a verified result with an unfired fault", () => {
    const unfired = verifiedSample();
    const evidence = unfired.reproAfter;
    if (evidence.status === "recorded") {
      for (const attempt of evidence.attempts) attempt.firedConditions = [];
    }
    assert.equal(VerifyResultSchema.safeParse(unfired).success, false);
  });
});

describe("run contracts: capacity, metrics and routes", () => {
  const tierMeasurement = (slots: number): TierMeasurement => ({
    mix: ["desktop-baseline"], wallMs: 2600, executions: slots, passed: slots, failed: 0, timeouts: 0,
    peakProcesses: slots + 3, peakContexts: slots, peakPages: slots, idleRssMiB: 340, peakRssSumMiB: 900 + slots * 100,
    cpuSecondsTotal: 2, meanCpuPercent: 40 + slots * 5, peakIntervalCpuPercent: 80, execMsP50: 1200, execMsMax: 2600,
    throughputPerSecond: 2, swapUsedMiBBefore: 2440, swapUsedMiBAfter: 2440, sampleCount: 6,
  });
  const capacity = (overrides: Partial<CapacityResult>): CapacityResult => ({
    runId: "r", measuredAt: "2026-11-28T10:00:00.000Z", requestedCeiling: 50, hardCeiling: 50,
    tiers: [
      { status: "validated", slots: 1, measured: tierMeasurement(1) },
      { status: "validated", slots: 5, measured: tierMeasurement(5) },
      { status: "untested", slots: 50, reason: "projected RSS 5839 MiB exceeds the 5530 MiB admission limit" },
    ],
    validatedSlots: 5, effectiveSlots: 5,
    machine: {
      os: "macOS", osVersion: "26.6.2", arch: "arm64", cpuModel: "Apple M3", logicalCpus: 8, memoryBytes: 17179869184,
      node: "24.21.0", playwright: "1.65.1", engine: "chromium", engineVersion: "159.0.8154.6", launchMode: "headless-shell",
    },
    profileMix: [ref(desktop)], fingerprint: "e07a91b3c44d5f26",
    workload: { id: "p0-fixture-v1", hash: "6c1d77e0a3f9b852", description: "navigate, interact, assert, screenshot", fixtureId: "verification-app", perExecutionSteps: 8 },
    topology: { browserProcesses: 1, contextsPerBrowser: 5, pagesPerContext: 1 },
    budgets: { maxPeakRssSumMiB: 6144, maxMeanCpuPercent: 600, stageDeadlineMs: 120000, actionTimeoutMs: 10000, maxSwapGrowthMiB: 256, admissionRssHeadroom: 0.9 },
    unsupportedTelemetry: [{ field: "per-context memory", reason: "not exposed by Chromium here" }],
    ...overrides,
  });

  it("does not validate a tier merely because it was requested", () => {
    assert.ok(CapacityResultSchema.safeParse(capacity({})).success);
    assert.equal(CapacityResultSchema.safeParse(capacity({ validatedSlots: 50, effectiveSlots: 50 })).success, false);
    assert.equal(CapacityResultSchema.safeParse(capacity({ effectiveSlots: 10 })).success, false);
    const requestedOnly = capacity({
      tiers: [{ status: "validated", slots: 10, measured: { ...tierMeasurement(10), peakContexts: 3 } }], validatedSlots: 10, effectiveSlots: 10,
    });
    assert.equal(CapacityResultSchema.safeParse(requestedOnly).success, false);
  });

  it("does not validate a tier without telemetry, over budget, or with failures", () => {
    const withTier = (measured: TierMeasurement) =>
      capacity({ tiers: [{ status: "validated", slots: 2, measured }], validatedSlots: 2, effectiveSlots: 2 });
    assert.ok(CapacityResultSchema.safeParse(withTier(tierMeasurement(2))).success);
    assert.equal(CapacityResultSchema.safeParse(withTier({ ...tierMeasurement(2), peakRssSumMiB: null })).success, false);
    assert.equal(CapacityResultSchema.safeParse(withTier({ ...tierMeasurement(2), peakRssSumMiB: 7000 })).success, false);
    assert.equal(CapacityResultSchema.safeParse(withTier({ ...tierMeasurement(2), failed: 1, passed: 1 })).success, false);
    assert.equal(CapacityResultSchema.safeParse(withTier({ ...tierMeasurement(2), swapUsedMiBAfter: 3000 })).success, false);
  });

  it("falls back to one slot with no validated tier", () => {
    const none = capacity({ tiers: [{ status: "untested", slots: 2, reason: "not run" }], validatedSlots: 1, effectiveSlots: 1 });
    assert.ok(CapacityResultSchema.safeParse(none).success);
    assert.equal(CapacityResultSchema.safeParse({ ...none, validatedSlots: 2, effectiveSlots: 2 }).success, false);
  });

  it("keeps planned and run counts consistent with the passed/failed/blocked/skipped breakdown", () => {
    const inconsistent = metricsSample();
    inconsistent.executions = { ...inconsistent.executions, planned: 4 };
    assert.equal(RunMetricsSchema.safeParse(inconsistent).success, false);

    const unsupportedCost = metricsSample();
    unsupportedCost.cost = { ...unsupportedCost.cost, recordedCostUsd: 1.2 };
    assert.equal(RunMetricsSchema.safeParse(unsupportedCost).success, false);

    const partial = metricsSample();
    partial.terminalState = "cancelled";
    assert.equal(RunMetricsSchema.safeParse(partial).success, false);
  });

  it("rejects duplicate route ids and complete mapping without a repository source", () => {
    const route = {
      id: "route-cart", pathPattern: "/cart", concreteUrls: ["http://localhost:5173/cart"], sources: ["repo", "crawl"],
      sourceFiles: ["src/routes/Cart.tsx"], dependencyFiles: ["src/components/Button.tsx"], mapping: { status: "complete" },
    };
    const map = {
      runId: "r", routes: [route], discoveryLimits: { maxPages: 50, maxDepth: 3, pagesVisited: 4, truncated: false },
      unsupportedRouterDetails: [],
    };
    assert.ok(RouteMapSchema.safeParse(map).success);
    assert.equal(RouteMapSchema.safeParse({ ...map, routes: [route, route] }).success, false);
    assert.equal(RouteMapSchema.safeParse({ ...map, routes: [{ ...route, sources: ["crawl"] }] }).success, false);
    assert.equal(RouteMapSchema.safeParse({ ...map, routes: [{ ...route, sourceFiles: ["../outside.ts"] }] }).success, false);
  });
});

describe("run contracts: bug notes and findings", () => {
  const note = {
    frontmatter: { id: "SN-1", severity: "critical", priority: "high", status: "open", area: "checkout", scenarioRefs: ["CH-DBLS-IU"] },
    body: {
      title: "Double submit creates two orders", agent: "chaos", location: "/cart", defectSignature: "duplicate-order-on-double-submit",
      expected: "One order", actual: "Two orders", setupSteps: ["Open /cart"], reproSteps: ["Double click Place order"],
      profiles: [ref(impatient)], faultEvidence: ["POST /api/orders #1 delayed 2049 ms"], fixture: null, screenshotPaths: [],
    },
  };

  it("maps severity to the qa-run-report priority", () => {
    assert.ok(BugNoteSchema.safeParse(note).success);
    assert.equal(BugNoteSchema.safeParse({ ...note, frontmatter: { ...note.frontmatter, priority: "low" } }).success, false);
    assert.ok(BugNoteSchema.safeParse({ ...note, frontmatter: { ...note.frontmatter, priority: "none" } }).success);
    assert.equal(BugNoteSchema.safeParse({ ...note, frontmatter: { ...note.frontmatter, id: "BUG-1" } }).success, false);
  });

  it("accepts the four findings statuses only", () => {
    const row = { scenarioKey: "FN-CART-DB", status: "PASS", observed: "ok", evidence: "/shot.png" };
    assert.ok(FindingRowSchema.safeParse(row).success);
    assert.equal(FindingRowSchema.safeParse({ ...row, status: "FLAKY" }).success, false);
  });
});

describe("run contracts: resources", () => {
  it("parses a journal and rejects a process without a start time", () => {
    const resources = {
      runId: "r", repoPath: "/repo", owner: { identity: "daemon-1", pid: 100, startedAt: "2026-11-28T10:00:00.000Z", heartbeatAt: "2026-11-28T10:00:05.000Z" },
      processes: [{ id: "p1", pid: 200, processGroupId: 200, startedAt: "2026-11-28T10:00:01.000Z", kind: "engine", command: "chromium" }],
      contexts: [], conditionControls: [], fixtureInstances: [], worktrees: [], ports: [],
    };
    assert.ok(RunResourcesSchema.safeParse(resources).success);
    const { startedAt: _startedAt, ...withoutStart } = resources.processes[0] as Record<string, unknown>;
    assert.equal(RunResourcesSchema.safeParse({ ...resources, processes: [withoutStart] }).success, false);
  });
});

describe("run contracts: visual and repro observation", () => {
  it("parses a visual issue and rejects an unknown kind", () => {
    const issue = { signature: "overflow:main:390", kind: "overflow", route: "route-cart", viewportWidth: 390, selector: "main", box: { x: 0, y: 0, width: 420, height: 100 }, detail: "scrollWidth 420 > 390" };
    assert.ok(VisualIssueSchema.safeParse(issue).success);
    assert.equal(VisualIssueSchema.safeParse({ ...issue, kind: "misaligned" }).success, false);
  });

  it("requires expected-behavior and defect-present to match their checks", () => {
    const observation = {
      result: "defect-present", defectSignature: "s", expectedObservation: "e", measuredActual: { count: 2 },
      expectationCheck: { matched: false, detail: "" }, defectCheck: { matched: true, detail: "" },
    };
    assert.ok(ReproObservationSchema.safeParse(observation).success);
    assert.equal(ReproObservationSchema.safeParse({ ...observation, defectCheck: { matched: false, detail: "" } }).success, false);
    assert.equal(ReproObservationSchema.safeParse({ ...observation, result: "error" }).success, false);
  });
});

describe("run contracts: P0 reconciliation", () => {
  it("requires shaped and offline profiles to disable the HTTP cache", () => {
    const cached = { ...slow, cachePolicy: { httpCache: "default", serviceWorkers: "block" } };
    assert.equal(BrowserProfileSchema.safeParse(cached).success, false);
    const offline = { ...desktop, network: { mode: "scheduled-offline", trigger: { kind: "after-step", stepIndex: 1 }, offlineDurationMs: 2000 } };
    assert.equal(BrowserProfileSchema.safeParse(offline).success, false);
    assert.ok(BrowserProfileSchema.safeParse({ ...offline, cachePolicy: { httpCache: "disabled", serviceWorkers: "block" } }).success);
  });

  it("always blocks service workers and allows one page per context only", () => {
    assert.equal(BrowserProfileSchema.safeParse({ ...desktop, cachePolicy: { httpCache: "default", serviceWorkers: "allow" } }).success, false);
    assert.equal(BrowserProfileSchema.safeParse({ ...desktop, pagesPerContext: 2 }).success, false);
  });

  it("keeps bandwidth shaping page-scoped and Chromium-only", () => {
    assert.equal(BrowserProfileSchema.safeParse({ ...slow, network: { ...slow.network, scope: "context" } }).success, false);
    assert.equal(BrowserProfileSchema.safeParse({ ...slow, engine: "webkit" }).success, false);
  });

  const unshaped = { ...firedDelay, id: "ce-popup", condition: "unshaped-page", requestMatch: null, measurements: [], origin: "unexpected-error", cleanup: "not-required", restoredAt: null };

  it("records an unshaped page as an unexpected-error condition event", () => {
    assert.ok(ConditionEventSchema.safeParse(unshaped).success);
    assert.equal(ConditionEventSchema.safeParse({ ...unshaped, origin: "expected-injection" }).success, false);
  });

  it("blocks an execution that opened an unshaped page and requires a reason", () => {
    const outcome = { executionKey: "FN-CART-SC", observed: "popup opened", firedConditionIds: [], unshapedPageEventIds: ["ce-popup"] };
    const response = (extra: object) => ({ command: "scenario run", ok: true, result: { outcomes: [{ ...outcome, ...extra }] } });
    assert.ok(RunnerResponseSchema.safeParse(response({ status: "BLOCKED", blockedReason: "unshaped popup during slow-connection" })).success);
    assert.equal(RunnerResponseSchema.safeParse(response({ status: "BLOCKED", blockedReason: null })).success, false);
    assert.equal(RunnerResponseSchema.safeParse(response({ status: "PASS", blockedReason: null })).success, false);
  });

  it("requires a {port} placeholder unless PORT-env support is proven", () => {
    const init = { command: "run init", name: "demo", appUrl: "http://localhost:5173", repoPath: "/r", scope: { kind: "all" }, mode: "fix", agents: ["functional"] };
    assert.equal(RunnerRequestSchema.safeParse({ ...init, startCommand: "npm run dev" }).success, false);
    assert.ok(RunnerRequestSchema.safeParse({ ...init, startCommand: "npm run dev", declaresPortEnv: true }).success);
    assert.ok(RunnerRequestSchema.safeParse({ ...init, startCommand: "vite --port {port} --strictPort" }).success);

    const config = clone(partialRun.config);
    config.startCommand = "npm run dev";
    assert.equal(RunConfigSchema.safeParse(config).success, false);
    config.portBinding = { kind: "env", variable: "PORT", startupCheckPassed: true } as never;
    assert.ok(RunConfigSchema.safeParse(config).success);
    config.portBinding = { kind: "env", variable: "PORT", startupCheckPassed: false } as never;
    assert.equal(RunConfigSchema.safeParse(config).success, false);
  });

  it("tracks per-entry dependency links on worktrees", () => {
    const base = {
      runId: "r", repoPath: "/repo", owner: { identity: "d", pid: 1, startedAt: "2026-11-28T10:00:00.000Z", heartbeatAt: "2026-11-28T10:00:05.000Z" },
      processes: [], contexts: [], conditionControls: [], fixtureInstances: [], ports: [],
    };
    const worktree = { path: "/repo/.sentra/worktrees/r/SN-1", bugId: "SN-1", kind: "fix", createdAt: "2026-11-28T10:00:00.000Z", retained: true };
    const links = [
      { name: "vite", target: "/repo/node_modules/vite", kind: "root-entry", createdAt: "2026-11-28T10:00:00.000Z" },
      { name: "@sentra/contracts", target: "../../packages/contracts", kind: "workspace-package", createdAt: "2026-11-28T10:00:00.000Z" },
    ];
    assert.ok(RunResourcesSchema.safeParse({ ...base, worktrees: [{ ...worktree, dependencyLinks: links }] }).success);
    assert.equal(RunResourcesSchema.safeParse({ ...base, worktrees: [worktree] }).success, false);
    assert.equal(RunResourcesSchema.safeParse({ ...base, worktrees: [{ ...worktree, dependencyLinks: [{ ...links[0], kind: "whole-directory" }] }] }).success, false);
  });

  it("requires a patch fingerprint on verification and a signature on visual issues", () => {
    const { patchFingerprint: _patchFingerprint, ...withoutFingerprint } = verifyPending;
    assert.equal(VerifyResultSchema.safeParse(withoutFingerprint).success, false);
    const issue = { kind: "overflow", route: "route-cart", viewportWidth: 390, selector: "main", box: { x: 0, y: 0, width: 420, height: 100 }, detail: "d" };
    assert.equal(VisualIssueSchema.safeParse(issue).success, false);
  });
});

describe("run contracts: P2 handoff amendments", () => {
  it("allows closing a run-less session", () => {
    assert.ok(RunnerRequestSchema.safeParse({ command: "session close", sessionId: "s1" }).success);
    assert.ok(RunnerRequestSchema.safeParse({ command: "session close", runId: "r", sessionId: "s1" }).success);
    assert.equal(RunnerRequestSchema.safeParse({ command: "session close", runId: "r" }).success, false);
  });

  it("distinguishes an armed condition from an applied one", () => {
    const armed = { axis: "user", requested: "double-click x2", applied: null, status: "armed" };
    assert.ok(ConditionSettingRecordSchema.safeParse(armed).success);
    assert.equal(ConditionSettingRecordSchema.safeParse({ ...armed, applied: "double-click x2" }).success, false);
    assert.ok(ConditionSettingRecordSchema.safeParse({ axis: "screen", requested: "a", applied: "a" }).success);
  });
});

describe("run contracts: P3 handoff amendments", () => {
  it("exports the planned phases per mode", () => {
    assert.deepEqual(plannedPhases({ mode: "report-only" }), ["preparing", "mapping", "testing", "triage", "reproducing", "reporting"]);
    assert.ok(plannedPhases({ mode: "fix" }).includes("verifying"));
  });

  it("parses lock, admission event and source manifest shapes", () => {
    const lock = {
      runId: "r", repoPath: "/repo", owner: { identity: "100@2026-11-28T10:00:00.000Z", pid: 100, startedAt: "2026-11-28T10:00:00.000Z" },
      acquiredAt: "2026-11-28T10:00:01.000Z", heartbeatAt: "2026-11-28T10:00:06.000Z",
    };
    assert.ok(LockRecordSchema.safeParse(lock).success);
    assert.equal(LockRecordSchema.safeParse({ ...lock, owner: { pid: 1 } }).success, false);
    assert.ok(AdmissionEventSchema.safeParse({ at: "2026-11-28T10:00:00.000Z", kind: "limit-set", from: null, to: 2, reason: "calibrated" }).success);
    assert.equal(AdmissionEventSchema.safeParse({ at: "2026-11-28T10:00:00.000Z", kind: "paused", from: 1, to: 1, reason: "x" }).success, false);
    assert.ok(SourceManifestSchema.safeParse({ "src/a.ts": "abc", "src/gone.ts": "missing" }).success);
  });

  it("parses a profiles document with an accepted and a rejected profile", () => {
    const document = {
      runId: "r", resolvedAt: "2026-11-28T10:00:00.000Z", engines: ["chromium"], fixture: { declared: false },
      profiles: [
        { profile: desktop, assessment: { status: "accepted" } },
        { profile: serviceFailure, assessment: { status: "rejected", code: "fixture-required", reason: "no declared fixture" } },
      ],
    };
    assert.ok(ProfilesDocumentSchema.safeParse(document).success);
    assert.equal(ProfilesDocumentSchema.safeParse({ ...document, profiles: [{ profile: desktop, assessment: { status: "rejected" } }] }).success, false);
  });

  it("accepts an optional replay target on scenario run", () => {
    const base = { command: "scenario run", runId: "r", executionKeys: ["FN-CART-DB"] };
    assert.ok(RunnerRequestSchema.safeParse(base).success);
    const target = { targetInstance: "worktree-after", baseUrl: "http://127.0.0.1:5302", instanceId: "inst-2" };
    assert.ok(RunnerRequestSchema.safeParse({ ...base, target }).success);
    assert.equal(RunnerRequestSchema.safeParse({ ...base, target: { ...target, baseUrl: "not a url" } }).success, false);
  });

  it("carries agent-supplied severity and area on a triage bug note", () => {
    const body = {
      title: "t", agent: "chaos", location: "/cart", defectSignature: "s", expected: "e", actual: "a", setupSteps: [],
      reproSteps: ["x"], profiles: [ref(impatient)], faultEvidence: [], fixture: null, screenshotPaths: [],
    };
    const request = { command: "triage record", runId: "r", result: triage };
    assert.ok(RunnerRequestSchema.safeParse({ ...request, bugNote: { ...body, severity: "high", area: "checkout" } }).success);
    assert.equal(RunnerRequestSchema.safeParse({ ...request, bugNote: body }).success, false);
  });
});

describe("run contracts: P4 handoff amendments", () => {
  it("accepts an optional target instance id on step entries", () => {
    assert.ok(StepLogEntrySchema.safeParse({ ...step, targetInstanceId: "inst-2" }).success);
    assert.ok(StepLogEntrySchema.safeParse(step).success);
  });

  it("requires the plan to carry the user behavior's explicit action", () => {
    const missing = clone(plan);
    const chaos = missing.executions.find((execution) => execution.executionKey === "CH-DBLS-IU");
    assert.ok(chaos);
    chaos.actions = [{ kind: "click", target: { by: "text", value: "Place order" }, instruction: "single click" }];
    assert.equal(ScenarioPlanSchema.safeParse(missing).success, false);
    chaos.actions = [{ kind: "repeat-click", target: { by: "text", value: "Place order" }, count: 3, intervalMs: 50, instruction: "wrong count" }];
    assert.equal(ScenarioPlanSchema.safeParse(missing).success, false);
  });

  it("enforces the scenario key format", () => {
    const keyOk = (key: string): boolean => {
      const candidate = clone(plan);
      const first = candidate.executions[0];
      const scenario = candidate.scenarios[0];
      assert.ok(first && scenario);
      const scenarioId = key.split("-").slice(0, 2).join("-");
      scenario.id = scenarioId;
      first.scenarioId = scenarioId;
      first.executionKey = key;
      candidate.executions = [first];
      candidate.scenarios = [scenario];
      return ScenarioPlanSchema.safeParse(candidate).success;
    };
    for (const key of ["FN-CART-DB", "FN-CPN-DB", "CH-DBLS-IU2", "VS-CATP-ML", "FN-CART-DESK-DB"]) {
      assert.ok(keyOk(key), key);
    }
    for (const key of ["FN-03-DB", "FN-2x-DB", "FN-01", "XX-CART-DB", "FN--DB", "FN-CART-", "FN-checkout-DB", "CH-DBLS-IU-2", "FN-CARTXL-DB"]) {
      assert.equal(keyOk(key), false, key);
    }
  });

  it("accepts discovered-route auto-check keys and keeps a bare PAGE segment invalid", () => {
    const scenarioOk = (id: string): boolean =>
      LogicalScenarioSchema.safeParse({ id, agent: "functional", flow: "page-1", title: "Auto-check /" }).success;
    for (const id of ["FN-PAGE-1", "FN-PAGE-12"]) {
      assert.ok(scenarioOk(id), id);
    }
    for (const id of ["FN-PAGE", "FN-PAGE-x", "FN-PAGE-", "PAGE-1"]) {
      assert.equal(scenarioOk(id), false, id);
    }

    const executionOk = (key: string, scenarioId: string): boolean => {
      const candidate = clone(plan);
      const first = candidate.executions[0];
      const scenario = candidate.scenarios[0];
      assert.ok(first && scenario);
      first.scenarioId = scenarioId;
      first.executionKey = key;
      candidate.executions = [first];
      candidate.scenarios = [{ ...scenario, id: scenarioId }];
      return ScenarioPlanSchema.safeParse(candidate).success;
    };
    for (const { key, scenarioId } of [
      { key: "FN-PAGE-1-DB", scenarioId: "FN-PAGE-1" },
      { key: "FN-PAGE-12-ML", scenarioId: "FN-PAGE-12" },
    ]) {
      assert.ok(executionOk(key, scenarioId), key);
    }
    for (const { key, scenarioId } of [
      { key: "FN-PAGE-x-DB", scenarioId: "FN-PAGE-x" },
      { key: "FN-PAGE", scenarioId: "FN-PAGE" },
    ]) {
      assert.equal(executionOk(key, scenarioId), false, key);
    }
  });

  it("allows plan compile with no hand-written tests", () => {
    assert.ok(RunnerRequestSchema.safeParse({ command: "plan compile", runId: "r", tests: [] }).success);
  });

  it("records author-declared omitted combinations without inferring a matrix", () => {
    const withOmission = clone(plan);
    withOmission.omittedCombinations = [{ logicalScenarioId: "FN-CART", engine: "webkit", profileId: "slow-connection", reason: "WebKit shaping unproven (P13)" }];
    assert.ok(ScenarioPlanSchema.safeParse(withOmission).success);
    withOmission.omittedCombinations = [{ logicalScenarioId: "FN-CART", engine: "chromium", profileId: "slow-connection", reason: "already planned" }];
    assert.equal(ScenarioPlanSchema.safeParse(withOmission).success, false);
    withOmission.omittedCombinations = [{ logicalScenarioId: "FN-MISS", engine: "webkit", profileId: "slow-connection", reason: "x" }];
    assert.equal(ScenarioPlanSchema.safeParse(withOmission).success, false);
  });

  it("accepts optional escalation and inRepro on step, and observed counts on condition events", () => {
    const request = {
      command: "step", runId: "r", sessionId: "s", attemptId: "a", purpose: "test", scenarioKey: "FN-CART-DB", targetInstance: "dev",
      action: { kind: "reload", instruction: "reload" }, modelLabel: null, inputTokens: null, outputTokens: null, costUsd: null,
    };
    assert.ok(RunnerRequestSchema.safeParse(request).success);
    assert.ok(RunnerRequestSchema.safeParse({ ...request, inRepro: true, escalation: { secondModelLabel: "m", secondClickPoint: null, expectationMetBy: "neither" } }).success);
    assert.ok(ConditionEventSchema.safeParse({ ...firedDelay, observedCounts: { clickCount: 2, requestCount: 2 } }).success);
  });
});

describe("run contracts: local vision model (P2)", () => {
  it("accepts a trimmed plain-English clickOn step with an optional expectation", () => {
    const parsed = HandStepSchema.parse({ clickOn: "  Place order  " });
    assert.deepEqual(parsed, { clickOn: "Place order" });
    assert.ok(HandStepSchema.safeParse({ clickOn: "Place order", expect: "Order placed" }).success);
    assert.ok(HandStepSchema.safeParse({ clickOn: "a".repeat(200) }).success);
    assert.ok(HandStepSchema.safeParse({ clickOn: `  ${"a".repeat(200)}  ` }).success);
  });

  it("rejects an empty, too long or extra-key clickOn step", () => {
    assert.equal(HandStepSchema.safeParse({ clickOn: "" }).success, false);
    assert.equal(HandStepSchema.safeParse({ clickOn: "   " }).success, false);
    assert.equal(HandStepSchema.safeParse({ clickOn: "a".repeat(201) }).success, false);
    assert.equal(HandStepSchema.safeParse({ clickOn: "Place order", id: "submit" }).success, false);
  });

  it("keeps the existing hand steps unchanged", () => {
    assert.ok(HandStepSchema.safeParse({ open: "/cart" }).success);
    assert.ok(HandStepSchema.safeParse({ click: "submit", expect: "Order placed" }).success);
    assert.ok(HandStepSchema.safeParse({ clickText: "Place order" }).success);
    assert.ok(HandStepSchema.safeParse({ type: "email", text: "a@b.c" }).success);
    assert.ok(HandStepSchema.safeParse({ press: "Enter" }).success);
    assert.ok(HandStepSchema.safeParse({ expect: "Order placed" }).success);
  });

  it("records a healing decision on a step log entry", () => {
    const healing = {
      outcome: "healed", trigger: "click-failed", originalTarget: "submit", instruction: "Output the center point of the position corresponding to the following instruction: Submit",
      clickPoint: { x: 720, y: 512 }, modelLabel: "UI-Venus-1.5-2B Q4_K_M", durationMs: 2400, note: null,
    };
    const parsed = StepLogEntrySchema.parse({ ...step, healing });
    assert.deepEqual(parsed.healing, healing);
    const foundNothing = StepLogEntrySchema.parse({
      ...step, healing: { ...healing, outcome: "not-found", trigger: "click-on", clickPoint: null, note: "model returned [-1,-1]" },
    });
    assert.equal(foundNothing.healing?.outcome, "not-found");
    assert.equal(foundNothing.healing?.clickPoint, null);
  });

  it("parses an old step log entry without healing", () => {
    assert.equal("healing" in step, false);
    const parsed = StepLogEntrySchema.parse(step);
    assert.equal(parsed.healing, undefined);
    assert.equal(StepLogEntrySchema.safeParse({ ...step, healing: { outcome: "healed" } }).success, false);
  });

  it("accepts only a loopback vision URL", () => {
    const init = {
      command: "run init", name: "demo", appUrl: "http://localhost:5173", repoPath: "/r", startCommand: "npm run dev -- --port {port}",
      scope: { kind: "all" }, mode: "fix", agents: ["functional"],
    };
    assert.ok(RunnerRequestSchema.safeParse({ ...init, visionUrl: "http://127.0.0.1:8080" }).success);
    assert.ok(RunnerRequestSchema.safeParse({ ...init, visionUrl: "http://localhost:8080/" }).success);
    assert.ok(RunnerRequestSchema.safeParse({ ...init, visionUrl: null }).success);
    assert.ok(RunnerRequestSchema.safeParse(init).success);

    for (const visionUrl of [
      "http://10.0.0.5:8080",
      "http://192.168.1.2:8080",
      "http://localhost.example.com:8080",
      "https://127.0.0.1:8080",
      "http://127.0.0.1",
      "http://127.0.0.1:8080/chat/completions",
    ]) {
      assert.equal(RunnerRequestSchema.safeParse({ ...init, visionUrl }).success, false, visionUrl);
      assert.equal(VisionUrlSchema.safeParse(visionUrl).success, false, visionUrl);
    }
    assert.equal(VisionUrlSchema.safeParse("ftp://127.0.0.1:8080").success, false);
  });

  it("defaults visionUrl to null in a run config written by an older run", () => {
    const config = clone(partialRun.config);
    assert.equal(config.visionUrl, undefined);
    const { visionUrl: _visionUrl, ...withoutVision } = config;
    assert.ok(RunConfigSchema.safeParse(withoutVision).success);
    assert.equal(RunConfigSchema.parse(withoutVision).visionUrl, null);
    assert.ok(RunConfigSchema.safeParse({ ...withoutVision, visionUrl: "http://127.0.0.1:8080" }).success);
    assert.equal(RunConfigSchema.safeParse({ ...withoutVision, visionUrl: "http://10.0.0.5:8080" }).success, false);
  });

  it("accepts a described action target for clickOn", () => {
    assert.ok(ActionTargetSchema.safeParse({ by: "described", value: "add to cart button" }).success);
    assert.equal(ActionTargetSchema.safeParse({ by: "described" }).success, false);
    assert.equal(ActionTargetSchema.safeParse({ by: "described", value: "" }).success, false);
  });

  it("carries why vision is unavailable and defaults it to null", () => {
    const config = clone(partialRun.config);
    const { visionUrl: _visionUrl, visionUnavailableReason: _reason, ...withoutVision } = config;
    assert.equal(RunConfigSchema.parse(withoutVision).visionUnavailableReason, null);
    for (const reason of ["off", "not-installed", "unsupported-platform", "server-failed"]) {
      assert.ok(RunConfigSchema.safeParse({ ...withoutVision, visionUnavailableReason: reason }).success, reason);
    }
    assert.equal(RunConfigSchema.safeParse({ ...withoutVision, visionUnavailableReason: "down" }).success, false);
  });

  it("defaults the healed count to 0 for old metrics", () => {
    const metrics = metricsSample();
    assert.equal("healed" in metrics.executions, false);
    const parsed = RunMetricsSchema.parse(metrics);
    assert.equal(parsed.executions.healed, 0);
    assert.equal(parsed.breakdown[0]?.healed, 0);

    const healed = { ...metrics, executions: { ...metrics.executions, healed: 2 }, breakdown: metrics.breakdown.map((row) => ({ ...row, healed: 2 })) };
    assert.equal(RunMetricsSchema.parse(healed).executions.healed, 2);
    assert.equal(RunMetricsSchema.safeParse({ ...metrics, executions: { ...metrics.executions, healed: -1 } }).success, false);
  });
});

describe("run contracts: public target mode", () => {
  const publicConfig = (overrides: Partial<RunConfig> = {}): RunConfig => ({
    ...clone(partialRun.config),
    targetMode: "public",
    appUrl: "https://example.com",
    startCommand: "",
    portBinding: { kind: "external" },
    mode: "report-only",
    requestedBrowserSlots: 2,
    ...overrides,
  });

  it("defaults an old run config to local mode with writes off", () => {
    const { targetMode: _targetMode, allowWrites: _allowWrites, ...legacy } = clone(partialRun.config);
    const parsed = RunConfigSchema.parse(legacy);
    assert.equal(parsed.targetMode, "local");
    assert.equal(parsed.allowWrites, false);
  });

  it("accepts a public config only with report-only, external binding, no start command and a bounded slot count", () => {
    assert.equal(RunConfigSchema.parse(publicConfig()).targetMode, "public");
    assert.equal(RunConfigSchema.parse(publicConfig()).allowWrites, false);
    assert.ok(RunConfigSchema.safeParse(publicConfig({ requestedBrowserSlots: 1 })).success);
    assert.ok(RunConfigSchema.safeParse(publicConfig({ requestedBrowserSlots: 4 })).success);
    assert.equal(RunConfigSchema.safeParse(publicConfig({ requestedBrowserSlots: 5 })).success, false);
    assert.equal(RunConfigSchema.safeParse(publicConfig({ mode: "fix" })).success, false);
    assert.equal(RunConfigSchema.safeParse(publicConfig({ portBinding: { kind: "placeholder" } })).success, false);
    assert.equal(
      RunConfigSchema.safeParse(publicConfig({ startCommand: "npm run dev -- --port {port}" })).success,
      false,
    );
  });

  it("caps a write-enabled public config at two slots and names the cap that applies", () => {
    assert.equal(RunConfigSchema.parse(publicConfig({ allowWrites: true, requestedBrowserSlots: 2 })).requestedBrowserSlots, 2);
    const fourWrites = RunConfigSchema.safeParse(publicConfig({ allowWrites: true, requestedBrowserSlots: 4 }));
    assert.equal(fourWrites.success, false);
    assert.match(fourWrites.error?.issues.map((issue) => issue.message).join(" ") ?? "", /at most 2 browser slots \(writes enabled\)/);
    const fiveReadOnly = RunConfigSchema.safeParse(publicConfig({ requestedBrowserSlots: 5 }));
    assert.equal(fiveReadOnly.success, false);
    assert.match(fiveReadOnly.error?.issues.map((issue) => issue.message).join(" ") ?? "", /at most 4 browser slots \(read-only\)/);
  });

  it("rejects a local config with an external binding or without a start command", () => {
    assert.equal(RunConfigSchema.safeParse({ ...clone(partialRun.config), portBinding: { kind: "external" } }).success, false);
    assert.equal(RunConfigSchema.safeParse({ ...clone(partialRun.config), startCommand: "" }).success, false);
  });

  it("classifies a target URL as local or public", () => {
    for (const url of [
      "http://localhost:5173",
      "http://127.0.0.1:3000",
      "http://10.0.0.5:8080",
      "http://192.168.1.2",
      "http://172.16.0.1",
    ]) {
      assert.equal(targetModeForUrl(url), "local", url);
    }
    assert.equal(targetModeForUrl("https://example.com"), "public");
  });

  it("allows a public host only in public target mode", () => {
    assert.equal(allowsTargetHost({ hostname: "example.com", targetMode: "local" }), false);
    assert.equal(allowsTargetHost({ hostname: "example.com", targetMode: "public" }), true);
    assert.equal(allowsTargetHost({ hostname: "localhost", targetMode: "local" }), true);
    assert.equal(allowsTargetHost({ hostname: "127.0.0.1" }), true);
    assert.equal(allowsTargetHost({ hostname: "example.com" }), false);
  });

  it("flags a bot wall by status or challenge title only", () => {
    assert.equal(isBotProtection({ status: 403, title: "" }), true);
    assert.equal(isBotProtection({ status: 429, title: "" }), true);
    assert.equal(isBotProtection({ status: 200, title: "Just a moment..." }), true);
    assert.equal(isBotProtection({ status: 200, title: "  just a moment…  " }), true);
    assert.equal(isBotProtection({ status: 200, title: "Checking your browser..." }), true);
    assert.equal(isBotProtection({ status: 200, title: "Verify you are human" }), true);
    assert.equal(isBotProtection({ status: 200, title: "attention required! | cloudflare" }), true);
    assert.equal(isBotProtection({ status: 200, title: "Demo shop" }), false);
  });
});

describe("run contracts: local dashboard run endpoint", () => {
  it("accepts an http or https URL with the ownership answer", () => {
    assert.ok(LocalStartRunRequestSchema.safeParse({ url: "https://example.com", ownershipConfirmed: true }).success);
    assert.ok(LocalStartRunRequestSchema.safeParse({ url: "http://localhost:3000/cart", ownershipConfirmed: false }).success);
  });

  it("rejects a non-http URL and one with embedded credentials", () => {
    assert.equal(LocalStartRunRequestSchema.safeParse({ url: "ftp://example.com", ownershipConfirmed: true }).success, false);
    assert.equal(
      LocalStartRunRequestSchema.safeParse({ url: "https://user:secret@example.com", ownershipConfirmed: true }).success,
      false,
    );
  });

  it("rejects a request without the ownership answer", () => {
    assert.equal(LocalStartRunRequestSchema.safeParse({ url: "https://example.com" }).success, false);
  });

  it("announces the capability as the literal true", () => {
    assert.deepEqual(LocalRunCapabilitySchema.parse({ canStartRuns: true }), { canStartRuns: true });
    assert.equal(LocalRunCapabilitySchema.safeParse({ canStartRuns: false }).success, false);
  });
});
