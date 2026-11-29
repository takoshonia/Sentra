import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PlanPreviewSchema } from "@sentra/contracts";
import type { BrowserProfile, PlanExecution, RouteMap, ScenarioPlan } from "@sentra/contracts";
import { getBuiltInProfile } from "../browser/profiles";
import { runPathsFor } from "../run/run-folder";
import type { RunPaths } from "../run/run-folder";
import {
  PLAN_PREVIEW_TTL_MS,
  applyPlanDecision,
  buildPlanPreview,
  createPlanDecideHandler,
  createPlanPreviewHandler,
  decidedPreview,
  describePlanPreview,
} from "./plan-preview";
import type { PlanPreviewRunAccess } from "./plan-preview";

const RUN_ID = "2026-11-29-preview";
const ORIGIN = "https://example.com";
const NOW = new Date("2026-11-29T10:00:00.000Z");

function profileOf({ id }: { id: "desktop-baseline" | "mobile-layout" }): BrowserProfile {
  const profile = getBuiltInProfile(id);
  if (profile === undefined) {
    throw new Error(`built-in profile ${id} is missing`);
  }
  return profile;
}

function autoCheckExecution({ key, scenarioId, flow, page, profileId }: {
  key: string;
  scenarioId: string;
  flow: string;
  page: string;
  profileId: "desktop-baseline" | "mobile-layout";
}): PlanExecution {
  return {
    executionKey: key,
    scenarioId,
    engine: "chromium",
    profile: profileOf({ id: profileId }),
    agent: "functional",
    flow,
    setup: [],
    actions: [{ kind: "open", path: `${ORIGIN}${page}`, instruction: `Open ${page}` }],
    checks: [],
    timings: { actionTimeoutMs: 10_000, executionTimeoutMs: 60_000 },
    triggers: [],
    expectedResult: {},
    routeIds: [page === "/" ? "route-home" : "route-about"],
    fixture: { required: false },
    support: { status: "supported" },
    autoCheck: { url: `${ORIGIN}${page}` },
  };
}

/** Two discovered pages checked as desktop and mobile, plus one hand-written execution. */
function samplePlan({ withHandWritten = true }: { withHandWritten?: boolean } = {}): ScenarioPlan {
  return {
    runId: RUN_ID,
    flows: [
      { name: "page-1", routeIds: ["route-home"] },
      { name: "page-2", routeIds: ["route-about"] },
      ...(withHandWritten ? [{ name: "home", routeIds: ["route-home"] }] : []),
    ],
    scope: { kind: "all" },
    scenarios: [
      { id: "FN-PAGE-1", agent: "functional", flow: "page-1", title: "Auto-check /" },
      { id: "FN-PAGE-2", agent: "functional", flow: "page-2", title: "Auto-check /about" },
      ...(withHandWritten ? [{ id: "FN-HOME", agent: "functional" as const, flow: "home", title: "FN-HOME" }] : []),
    ],
    executions: [
      autoCheckExecution({ key: "FN-PAGE-1-DB", scenarioId: "FN-PAGE-1", flow: "page-1", page: "/", profileId: "desktop-baseline" }),
      autoCheckExecution({ key: "FN-PAGE-1-ML", scenarioId: "FN-PAGE-1", flow: "page-1", page: "/", profileId: "mobile-layout" }),
      autoCheckExecution({ key: "FN-PAGE-2-DB", scenarioId: "FN-PAGE-2", flow: "page-2", page: "/about", profileId: "desktop-baseline" }),
      autoCheckExecution({ key: "FN-PAGE-2-ML", scenarioId: "FN-PAGE-2", flow: "page-2", page: "/about", profileId: "mobile-layout" }),
      ...(withHandWritten
        ? [{
            executionKey: "FN-HOME-DB",
            scenarioId: "FN-HOME",
            engine: "chromium" as const,
            profile: profileOf({ id: "desktop-baseline" }),
            agent: "functional" as const,
            flow: "home",
            setup: [],
            actions: [{ kind: "click" as const, target: { by: "text" as const, value: "Cart" }, instruction: "Click Cart" }],
            checks: [],
            timings: { actionTimeoutMs: 3_000, executionTimeoutMs: 60_000 },
            triggers: [],
            expectedResult: {},
            routeIds: ["route-home"],
            fixture: { required: false as const },
            support: { status: "supported" as const },
          }]
        : []),
    ],
  };
}

function sampleRouteMap(): RouteMap {
  return {
    runId: RUN_ID,
    routes: [
      {
        id: "route-home",
        pathPattern: "/",
        concreteUrls: [`${ORIGIN}/`],
        sources: ["crawl"],
        sourceFiles: [],
        dependencyFiles: [],
        mapping: { status: "unknown", reason: "crawl only" },
      },
      {
        id: "route-about",
        pathPattern: "/about",
        concreteUrls: [`${ORIGIN}/about`],
        sources: ["crawl"],
        sourceFiles: [],
        dependencyFiles: [],
        mapping: { status: "unknown", reason: "crawl only" },
      },
    ],
    discoveryLimits: { maxPages: 20, maxDepth: 2, pagesVisited: 2, truncated: false },
    unsupportedRouterDetails: [],
  };
}

describe("buildPlanPreview", () => {
  it("groups the auto-check executions by page and names their profiles", () => {
    const preview = buildPlanPreview({ runId: RUN_ID, plan: samplePlan(), now: NOW, ttlMs: PLAN_PREVIEW_TTL_MS });
    assert.deepEqual(preview.pages, [
      { page: "/", url: `${ORIGIN}/`, executionKeys: ["FN-PAGE-1-DB", "FN-PAGE-1-ML"] },
      { page: "/about", url: `${ORIGIN}/about`, executionKeys: ["FN-PAGE-2-DB", "FN-PAGE-2-ML"] },
    ]);
    assert.deepEqual(preview.profileIds, ["desktop-baseline", "mobile-layout"]);
    assert.equal(preview.checks, 4);
    assert.equal(preview.state, "waiting");
    assert.equal(preview.approvedExecutionKeys, null);
    assert.equal(preview.decidedAt, null);
    assert.equal(preview.createdAt, NOW.toISOString());
    assert.equal(preview.expiresAt, new Date(NOW.getTime() + PLAN_PREVIEW_TTL_MS).toISOString());
    assert.ok(PlanPreviewSchema.safeParse(preview).success);
  });

  it("keeps a hand-written plan out of the page list", () => {
    const preview = buildPlanPreview({ runId: RUN_ID, plan: samplePlan({ withHandWritten: true }), now: NOW, ttlMs: PLAN_PREVIEW_TTL_MS });
    const keys = preview.pages.flatMap((page) => page.executionKeys);
    assert.equal(keys.includes("FN-HOME-DB"), false);
  });
});

describe("applyPlanDecision", () => {
  it("keeps every execution when no filter is given, hand-written ones included", () => {
    const decision = applyPlanDecision({ plan: samplePlan(), decision: "approve" });
    assert.ok(decision.ok);
    assert.deepEqual(decision.keptExecutionKeys, ["FN-PAGE-1-DB", "FN-PAGE-1-ML", "FN-PAGE-2-DB", "FN-PAGE-2-ML", "FN-HOME-DB"]);
    assert.equal(decision.plan.executions.length, 5);
  });

  it("filters auto-checks by page and always keeps hand-written executions", () => {
    const byPage = applyPlanDecision({ plan: samplePlan(), decision: "approve", pages: ["/about"] });
    assert.ok(byPage.ok);
    assert.deepEqual(byPage.keptExecutionKeys, ["FN-PAGE-2-DB", "FN-PAGE-2-ML", "FN-HOME-DB"]);

    const byProfile = applyPlanDecision({ plan: samplePlan(), decision: "approve", profileIds: ["mobile-layout"] });
    assert.ok(byProfile.ok);
    assert.deepEqual(byProfile.keptExecutionKeys, ["FN-PAGE-1-ML", "FN-PAGE-2-ML", "FN-HOME-DB"]);

    const both = applyPlanDecision({ plan: samplePlan(), decision: "approve", pages: ["/"], profileIds: ["desktop-baseline"] });
    assert.ok(both.ok);
    assert.deepEqual(both.keptExecutionKeys, ["FN-PAGE-1-DB", "FN-HOME-DB"]);
  });

  it("refuses an approval that would keep no execution", () => {
    const empty = applyPlanDecision({ plan: samplePlan({ withHandWritten: false }), decision: "approve", pages: ["/nowhere"] });
    assert.equal(empty.ok, false);
    assert.equal(empty.ok ? null : empty.code, "plan-decision-empty");
  });

  it("keeps the plan untouched on a cancellation", () => {
    const plan = samplePlan();
    const decision = applyPlanDecision({ plan, decision: "cancel" });
    assert.ok(decision.ok);
    assert.deepEqual(decision.keptExecutionKeys, []);
    assert.equal(decision.plan, plan);
  });
});

describe("decidedPreview", () => {
  const waiting = buildPlanPreview({ runId: RUN_ID, plan: samplePlan(), now: NOW, ttlMs: PLAN_PREVIEW_TTL_MS });

  it("records an approval with its keys and a decision time", () => {
    const decided = decidedPreview({ preview: waiting, decision: "approve", keptExecutionKeys: ["FN-PAGE-1-DB"], now: NOW });
    assert.equal(decided.state, "approved");
    assert.deepEqual(decided.approvedExecutionKeys, ["FN-PAGE-1-DB"]);
    assert.equal(decided.decidedAt, NOW.toISOString());
  });

  it("records a cancellation without approved keys", () => {
    const decided = decidedPreview({ preview: waiting, decision: "cancel", keptExecutionKeys: [], now: NOW });
    assert.equal(decided.state, "cancelled");
    assert.equal(decided.approvedExecutionKeys, null);
    assert.equal(decided.decidedAt, NOW.toISOString());
  });
});

describe("describePlanPreview", () => {
  it("prints one line with the pages, the checks and the screens", () => {
    const preview = buildPlanPreview({ runId: RUN_ID, plan: samplePlan(), now: NOW, ttlMs: PLAN_PREVIEW_TTL_MS });
    assert.equal(describePlanPreview({ preview }), "Found 2 pages · 4 checks (Desktop + Mobile)");
    const oneScreen = { ...preview, profileIds: ["mobile-layout"], checks: 2 };
    assert.equal(describePlanPreview({ preview: oneScreen }), "Found 2 pages · 2 checks (Mobile)");
    const none = { ...preview, profileIds: [], checks: 0, pages: [] };
    assert.equal(describePlanPreview({ preview: none }), "Found 0 pages · 0 checks");
  });
});

interface PreviewFixture {
  repoPath: string;
  paths: RunPaths;
  access: PlanPreviewRunAccess;
  cleanup: () => void;
}

function previewFixture({ plan = samplePlan() }: { plan?: ScenarioPlan } = {}): PreviewFixture {
  const repoPath = mkdtempSync(join(tmpdir(), "sentra-preview-"));
  const paths = runPathsFor({ repoPath, runId: RUN_ID });
  mkdirSync(paths.runFolder, { recursive: true });
  writeFileSync(paths.planJson, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  writeFileSync(paths.routesJson, `${JSON.stringify(sampleRouteMap(), null, 2)}\n`, "utf8");
  return { repoPath, paths, access: { locateRun: () => ({ paths }) }, cleanup: () => rmSync(repoPath, { recursive: true, force: true }) };
}

function readPreviewFile({ paths }: { paths: RunPaths }) {
  return PlanPreviewSchema.parse(JSON.parse(readFileSync(paths.planPreviewJson, "utf8")));
}

describe("plan preview handler", () => {
  it("writes the preview once and returns it unchanged afterwards", async () => {
    const fixture = previewFixture();
    try {
      const first = await createPlanPreviewHandler(fixture.access, () => NOW)({ command: "plan preview", runId: RUN_ID });
      assert.ok(first.ok);
      const later = await createPlanPreviewHandler(fixture.access, () => new Date(NOW.getTime() + 1_000))({ command: "plan preview", runId: RUN_ID });
      assert.ok(later.ok);
      assert.deepEqual(later.ok ? later.result.preview : null, first.ok ? first.result.preview : undefined);
      assert.deepEqual(readPreviewFile({ paths: fixture.paths }), first.ok ? first.result.preview : null);
    } finally {
      fixture.cleanup();
    }
  });

  it("reports an unknown run instead of writing anything", async () => {
    const handler = createPlanPreviewHandler({ locateRun: () => null }, () => NOW);
    const outcome = await handler({ command: "plan preview", runId: RUN_ID });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok ? null : outcome.error.code, "unknown-run");
  });
});

describe("plan decide handler", () => {
  it("filters plan.json, re-renders plan.md and records the approval", async () => {
    const fixture = previewFixture();
    try {
      const decide = createPlanDecideHandler(fixture.access, () => NOW);
      await createPlanPreviewHandler(fixture.access, () => NOW)({ command: "plan preview", runId: RUN_ID });
      const outcome = await decide({ command: "plan decide", runId: RUN_ID, decision: "approve", pages: ["/about"] });
      assert.ok(outcome.ok);
      assert.deepEqual(outcome.ok ? outcome.result.keptExecutionKeys : null, ["FN-PAGE-2-DB", "FN-PAGE-2-ML", "FN-HOME-DB"]);
      const plan = JSON.parse(readFileSync(fixture.paths.planJson, "utf8")) as ScenarioPlan;
      assert.deepEqual(plan.executions.map((execution) => execution.executionKey), ["FN-PAGE-2-DB", "FN-PAGE-2-ML", "FN-HOME-DB"]);
      assert.match(readFileSync(fixture.paths.planMd, "utf8"), /FN-PAGE-2-DB/);
      const preview = readPreviewFile({ paths: fixture.paths });
      assert.equal(preview.state, "approved");
      assert.deepEqual(preview.approvedExecutionKeys, ["FN-PAGE-2-DB", "FN-PAGE-2-ML", "FN-HOME-DB"]);
      assert.equal(preview.decidedAt, NOW.toISOString());

      // A second decision is idempotent: it returns the recorded keys and never widens the plan.
      const again = await decide({ command: "plan decide", runId: RUN_ID, decision: "approve" });
      assert.ok(again.ok);
      assert.deepEqual(again.ok ? again.result.keptExecutionKeys : null, ["FN-PAGE-2-DB", "FN-PAGE-2-ML", "FN-HOME-DB"]);
      const unchanged = JSON.parse(readFileSync(fixture.paths.planJson, "utf8")) as ScenarioPlan;
      assert.equal(unchanged.executions.length, 3);
      assert.equal(readPreviewFile({ paths: fixture.paths }).decidedAt, NOW.toISOString());
    } finally {
      fixture.cleanup();
    }
  });

  it("cancels without touching plan.json", async () => {
    const fixture = previewFixture();
    try {
      const before = readFileSync(fixture.paths.planJson, "utf8");
      await createPlanPreviewHandler(fixture.access, () => NOW)({ command: "plan preview", runId: RUN_ID });
      const outcome = await createPlanDecideHandler(fixture.access, () => NOW)({ command: "plan decide", runId: RUN_ID, decision: "cancel" });
      assert.ok(outcome.ok);
      assert.deepEqual(outcome.ok ? outcome.result.keptExecutionKeys : null, []);
      assert.equal(readFileSync(fixture.paths.planJson, "utf8"), before);
      assert.equal(readPreviewFile({ paths: fixture.paths }).state, "cancelled");
    } finally {
      fixture.cleanup();
    }
  });

  it("refuses an empty approval and leaves the plan alone", async () => {
    const fixture = previewFixture({ plan: samplePlan({ withHandWritten: false }) });
    try {
      const before = readFileSync(fixture.paths.planJson, "utf8");
      await createPlanPreviewHandler(fixture.access, () => NOW)({ command: "plan preview", runId: RUN_ID });
      const outcome = await createPlanDecideHandler(fixture.access, () => NOW)({
        command: "plan decide",
        runId: RUN_ID,
        decision: "approve",
        pages: ["/nowhere"],
      });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.ok ? null : outcome.error.code, "plan-decision-empty");
      assert.equal(readFileSync(fixture.paths.planJson, "utf8"), before);
      assert.equal(readPreviewFile({ paths: fixture.paths }).state, "waiting");
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps a cancellation when the automatic approval arrives afterwards", async () => {
    const fixture = previewFixture();
    try {
      const decide = createPlanDecideHandler(fixture.access, () => NOW);
      await createPlanPreviewHandler(fixture.access, () => NOW)({ command: "plan preview", runId: RUN_ID });
      await decide({ command: "plan decide", runId: RUN_ID, decision: "cancel" });
      const late = await decide({ command: "plan decide", runId: RUN_ID, decision: "approve" });
      assert.ok(late.ok);
      assert.deepEqual(late.ok ? late.result.keptExecutionKeys : null, []);
      assert.equal(late.ok ? late.result.preview.state : null, "cancelled");
    } finally {
      fixture.cleanup();
    }
  });
});
