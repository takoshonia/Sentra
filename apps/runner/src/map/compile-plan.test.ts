import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RunConfigSchema, ScenarioPlanSchema } from "@sentra/contracts";
import type { HandTestFile, ProfilesDocument, RouteMap, RunConfig, ScenarioAction } from "@sentra/contracts";
import { getBuiltInProfile, listBuiltInProfiles } from "../browser/profiles";
import { compilePlan } from "./compile-plan";

const RUN_ID = "run-1";
const APP_URL = "http://127.0.0.1:5173";
const PUBLIC_APP_URL = "https://example.com";

function profilesDocument(): ProfilesDocument {
  return {
    runId: RUN_ID,
    resolvedAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
    engines: ["chromium"],
    fixture: { declared: false },
    profiles: listBuiltInProfiles().map((profile) => ({ profile, assessment: { status: "accepted" } })),
  };
}

function runConfig(overrides: RunConfigOverrides = {}): RunConfig {
  const desktop = getBuiltInProfile("desktop-baseline");
  assert.ok(desktop !== undefined);
  return RunConfigSchema.parse({
    runId: RUN_ID,
    name: "demo",
    appUrl: APP_URL,
    repoPath: "/repo",
    startCommand: "npm run dev",
    portBinding: { kind: "env", variable: "PORT", startupCheckPassed: true },
    engines: ["chromium"],
    profiles: [{ id: desktop.id, revision: desktop.revision, resolvedHash: desktop.resolvedHash }],
    requestedBrowserSlots: 1,
    capacityArtifact: { path: ".sentra/runs/run-1/capacity.json" },
    fixture: { declared: false },
    browserLocalState: { supported: true },
    scope: { kind: "all" },
    mode: "report-only",
    agents: ["functional"],
    commitSha: "abc123",
    gitStatus: "",
    sourceFingerprint: { hash: "h", includesTracked: true, includesUntracked: true, exclusions: [".git", ".sentra"] },
    startedAt: "2026-01-01T00:00:00.000Z",
    executionDeadlineAt: "2026-01-01T00:30:00.000Z",
    limits: {
      executionBudgetMs: 1_800_000,
      cleanupGraceMs: 120_000,
      actionTimeoutMs: 10_000,
      startupTimeoutMs: 60_000,
      reproTimeoutMs: 60_000,
      fixAgentTimeoutMs: 300_000,
      maxModelTestingRoles: 3,
      maxFixAuthors: 2,
    },
    ...overrides,
  });
}

interface RunConfigOverrides {
  targetMode?: RunConfig["targetMode"];
  appUrl?: string;
  startCommand?: string;
  portBinding?: RunConfig["portBinding"];
  mode?: RunConfig["mode"];
  requestedBrowserSlots?: number;
  autoCheckProfiles?: RunConfig["autoCheckProfiles"];
}

/** A live-site run: report-only, no start command, external binding, at most two slots. */
function publicRunConfig(): RunConfig {
  return runConfig({
    targetMode: "public",
    appUrl: PUBLIC_APP_URL,
    startCommand: "",
    portBinding: { kind: "external" },
    requestedBrowserSlots: 2,
  });
}

function routeMap(): RouteMap {
  return {
    runId: RUN_ID,
    routes: [
      {
        id: "route-home",
        pathPattern: "/",
        concreteUrls: [`${APP_URL}/`],
        sources: ["repo"],
        sourceFiles: ["src/App.tsx"],
        dependencyFiles: [],
        mapping: { status: "complete" },
      },
    ],
    discoveryLimits: { maxPages: 50, maxDepth: 3, pagesVisited: 1, truncated: false },
    unsupportedRouterDetails: [],
  };
}

/** One route per path, in order, with a concrete URL and no dynamic pattern. */
function routeMapFor({ paths }: { paths: string[] }): RouteMap {
  return {
    runId: RUN_ID,
    routes: paths.map((path, index) => ({
      id: `route-${index + 1}`,
      pathPattern: path,
      concreteUrls: [`${APP_URL}${path}`],
      sources: ["crawl"],
      sourceFiles: [],
      dependencyFiles: [],
      mapping: { status: "complete" as const },
    })),
    discoveryLimits: { maxPages: 50, maxDepth: 3, pagesVisited: paths.length, truncated: false },
    unsupportedRouterDetails: [],
  };
}

function handTest({ steps, profiles = ["desktop-baseline"] }: { steps: HandTestFile["steps"]; profiles?: HandTestFile["profiles"] }): HandTestFile {
  return { name: "FN-CART", profiles, steps };
}

/** Actions of the single planned execution, minus the open step. */
function compiledActions({ steps }: { steps: HandTestFile["steps"] }): ScenarioAction[] {
  const compiled = compilePlan({ tests: [handTest({ steps })], routeMap: routeMap(), config: runConfig(), profiles: profilesDocument() });
  assert.ok(compiled.ok, compiled.ok ? "" : compiled.message);
  assert.ok(ScenarioPlanSchema.safeParse(compiled.plan).success);
  const execution = compiled.plan.executions[0];
  assert.ok(execution !== undefined);
  return execution.actions;
}

describe("plain-English clickOn compilation", () => {
  it("compiles clickOn into a described click with its expectation", () => {
    const actions = compiledActions({ steps: [{ open: "/" }, { clickOn: "Place order", expect: "Order placed" }] });
    assert.deepEqual(actions[1], {
      kind: "click",
      target: { by: "described", value: "Place order" },
      instruction: "Click on Place order",
      expectation: { kind: "text-visible", text: "Order placed" },
    });
  });

  it("compiles clickOn without an expectation to a click with no expectation", () => {
    const actions = compiledActions({ steps: [{ open: "/" }, { clickOn: "Place order" }] });
    assert.deepEqual(actions[1], { kind: "click", target: { by: "described", value: "Place order" }, instruction: "Click on Place order" });
  });
});

describe("existing hand steps are unchanged", () => {
  it("keeps testid, text, type, press and expect steps as they were", () => {
    const actions = compiledActions({
      steps: [
        { open: "/" },
        { click: "add-to-cart", expect: "Added" },
        { clickText: "Checkout" },
        { type: "email", text: "a@b.c" },
        { press: "Enter", expect: "Thanks" },
        { expect: "Order placed" },
      ],
    });
    assert.deepEqual(actions, [
      { kind: "open", path: "/", instruction: "Open /" },
      { kind: "click", target: { by: "selector", value: '[data-testid="add-to-cart"]' }, instruction: "Click add-to-cart", expectation: { kind: "text-visible", text: "Added" } },
      { kind: "click", target: { by: "text", value: "Checkout" }, instruction: 'Click text "Checkout"' },
      { kind: "type", target: { by: "selector", value: '[data-testid="email"]' }, text: "a@b.c", instruction: "Type into email" },
      { kind: "press", key: "Enter", instruction: "Press Enter", expectation: { kind: "text-visible", text: "Thanks" } },
      { kind: "check", instruction: "Text visible: Order placed", expectation: { kind: "text-visible", text: "Order placed" } },
    ]);
  });
});

describe("API-fault profiles and the target", () => {
  const steps: HandTestFile["steps"] = [{ open: "/" }, { clickOn: "Place order", expect: "Order placed" }];

  it("rejects an API-rule profile on a local run that declares no fixture", () => {
    const compiled = compilePlan({
      tests: [handTest({ steps, profiles: ["service-failure"] })],
      routeMap: routeMap(),
      config: runConfig(),
      profiles: profilesDocument(),
    });
    assert.ok(!compiled.ok);
    assert.equal(compiled.code, "profile-not-compilable");
    assert.match(compiled.message, /declares none/);
  });

  it("compiles an API-rule profile on a public target without a fixture", () => {
    const compiled = compilePlan({
      tests: [handTest({ steps, profiles: ["service-failure"] })],
      routeMap: routeMap(),
      config: publicRunConfig(),
      profiles: profilesDocument(),
    });
    assert.ok(compiled.ok, compiled.ok ? "" : compiled.message);
    const execution = compiled.plan.executions[0];
    assert.ok(execution !== undefined);
    assert.deepEqual(execution.fixture, { required: false });
  });

  it("still rejects an API-rule profile on a public target when the user profile needs an unexpressible action", () => {
    const compiled = compilePlan({
      tests: [handTest({ steps, profiles: ["impatient-user"] })],
      routeMap: routeMap(),
      config: publicRunConfig(),
      profiles: profilesDocument(),
    });
    assert.ok(!compiled.ok);
    assert.equal(compiled.code, "profile-not-compilable");
  });
});

function autoProfilesDocument({ rejected = [] }: { rejected?: string[] } = {}): ProfilesDocument {
  const document = profilesDocument();
  return {
    ...document,
    profiles: document.profiles.map((entry) =>
      rejected.includes(entry.profile.id)
        ? { profile: entry.profile, assessment: { status: "rejected" as const, code: "profile-invalid" as const, reason: "test" } }
        : entry,
    ),
  };
}

describe("auto-checks when no hand test applies", () => {
  it("checks every discovered route on desktop and mobile when there are no tests", () => {
    const compiled = compilePlan({
      tests: [],
      routeMap: routeMapFor({ paths: ["/", "/cart"] }),
      config: runConfig(),
      profiles: profilesDocument(),
    });
    assert.ok(compiled.ok, compiled.ok ? "" : compiled.message);
    assert.ok(ScenarioPlanSchema.safeParse(compiled.plan).success);
    assert.deepEqual(
      compiled.plan.executions.map((execution) => execution.executionKey),
      ["FN-PAGE-1-DB", "FN-PAGE-1-ML", "FN-PAGE-2-DB", "FN-PAGE-2-ML"],
    );
    assert.deepEqual(
      compiled.plan.scenarios.map((scenario) => scenario.id),
      ["FN-PAGE-1", "FN-PAGE-2"],
    );
    assert.deepEqual(
      compiled.plan.flows.map((flow) => flow.name),
      ["page-1", "page-2"],
    );
    assert.deepEqual(compiled.plan.scenarios[0], { id: "FN-PAGE-1", agent: "functional", flow: "page-1", title: "Auto-check /" });
    assert.deepEqual(compiled.plan.scenarios[1], { id: "FN-PAGE-2", agent: "functional", flow: "page-2", title: "Auto-check /cart" });
    const first = compiled.plan.executions[0];
    assert.ok(first !== undefined);
    assert.equal(first.scenarioId, "FN-PAGE-1");
    assert.equal(first.agent, "functional");
    assert.deepEqual(first.actions, [{ kind: "open", path: `${APP_URL}/`, instruction: "Open /" }]);
    assert.deepEqual(first.checks, []);
    assert.deepEqual(first.triggers, []);
    assert.deepEqual(first.expectedResult, {});
    assert.deepEqual(first.routeIds, ["route-1"]);
    assert.deepEqual(first.fixture, { required: false });
    assert.deepEqual(first.support, { status: "supported" });
    assert.deepEqual(first.timings, { actionTimeoutMs: 10_000, executionTimeoutMs: 60_000 });
    assert.deepEqual(first.autoCheck, { url: `${APP_URL}/` });
  });

  it("generates auto-checks when no test's open steps resolve", () => {
    const compiled = compilePlan({
      tests: [handTest({ steps: [{ open: "/missing" }] })],
      routeMap: routeMapFor({ paths: ["/"] }),
      config: runConfig(),
      profiles: profilesDocument(),
    });
    assert.ok(compiled.ok, compiled.ok ? "" : compiled.message);
    assert.deepEqual(
      compiled.plan.executions.map((execution) => execution.executionKey),
      ["FN-PAGE-1-DB", "FN-PAGE-1-ML"],
    );
  });

  it("keeps an applicable hand test exactly as before", () => {
    const compiled = compilePlan({
      tests: [handTest({ steps: [{ open: "/" }, { clickText: "Checkout" }] })],
      routeMap: routeMapFor({ paths: ["/"] }),
      config: runConfig(),
      profiles: profilesDocument(),
    });
    assert.ok(compiled.ok, compiled.ok ? "" : compiled.message);
    assert.deepEqual(
      compiled.plan.executions.map((execution) => execution.executionKey),
      ["FN-CART-DB"],
    );
    assert.equal(compiled.plan.executions[0]?.autoCheck, undefined);
    assert.deepEqual(compiled.plan.scenarios.map((scenario) => scenario.id), ["FN-CART"]);
  });

  it("checks only the customer types the run allows", () => {
    const mobileOnly = compilePlan({
      tests: [],
      routeMap: routeMapFor({ paths: ["/", "/cart"] }),
      config: runConfig({ autoCheckProfiles: ["mobile-layout"] }),
      profiles: profilesDocument(),
    });
    assert.ok(mobileOnly.ok, mobileOnly.ok ? "" : mobileOnly.message);
    assert.deepEqual(
      mobileOnly.plan.executions.map((execution) => execution.executionKey),
      ["FN-PAGE-1-ML", "FN-PAGE-2-ML"],
    );

    const desktopOnly = compilePlan({
      tests: [],
      routeMap: routeMapFor({ paths: ["/"] }),
      config: runConfig({ autoCheckProfiles: ["desktop-baseline"] }),
      profiles: profilesDocument(),
    });
    assert.ok(desktopOnly.ok, desktopOnly.ok ? "" : desktopOnly.message);
    assert.deepEqual(
      desktopOnly.plan.executions.map((execution) => execution.executionKey),
      ["FN-PAGE-1-DB"],
    );
  });

  it("stops at 20 routes in route-map order", () => {
    const paths = Array.from({ length: 25 }, (_, index) => `/p${index + 1}`);
    const compiled = compilePlan({
      tests: [],
      routeMap: routeMapFor({ paths }),
      config: runConfig(),
      profiles: profilesDocument(),
    });
    assert.ok(compiled.ok, compiled.ok ? "" : compiled.message);
    assert.equal(compiled.plan.scenarios.length, 20);
    assert.equal(compiled.plan.scenarios[19]?.id, "FN-PAGE-20");
    assert.equal(compiled.plan.executions.length, 40);
    assert.deepEqual(compiled.plan.executions[0]?.actions, [{ kind: "open", path: `${APP_URL}/p1`, instruction: "Open /p1" }]);
    assert.ok(!compiled.plan.scenarios.some((scenario) => scenario.id === "FN-PAGE-21"));
  });

  it("uses only desktop-baseline and mobile-layout, skipping a rejected profile", () => {
    const allAccepted = compilePlan({
      tests: [],
      routeMap: routeMapFor({ paths: ["/"] }),
      config: runConfig(),
      profiles: autoProfilesDocument(),
    });
    assert.ok(allAccepted.ok, allAccepted.ok ? "" : allAccepted.message);
    assert.deepEqual(
      allAccepted.plan.executions.map((execution) => execution.profile.id),
      ["desktop-baseline", "mobile-layout"],
    );

    const mobileRejected = compilePlan({
      tests: [],
      routeMap: routeMapFor({ paths: ["/"] }),
      config: runConfig(),
      profiles: autoProfilesDocument({ rejected: ["mobile-layout"] }),
    });
    assert.ok(mobileRejected.ok, mobileRejected.ok ? "" : mobileRejected.message);
    assert.deepEqual(
      mobileRejected.plan.executions.map((execution) => execution.executionKey),
      ["FN-PAGE-1-DB"],
    );
  });

  it("returns a valid plan with no executions when nothing was discovered", () => {
    const compiled = compilePlan({
      tests: [],
      routeMap: routeMapFor({ paths: [] }),
      config: runConfig(),
      profiles: profilesDocument(),
    });
    assert.ok(compiled.ok, compiled.ok ? "" : compiled.message);
    assert.deepEqual(compiled.plan.executions, []);
    assert.deepEqual(compiled.plan.flows, []);
    assert.deepEqual(compiled.plan.scenarios, []);
    assert.ok(ScenarioPlanSchema.safeParse(compiled.plan).success);
  });
});
