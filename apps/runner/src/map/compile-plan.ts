import type {
  BuiltInProfileId,
  ConditionTrigger,
  ExecutionSupport,
  ExpectedResult,
  FixtureRequirement,
  HandStep,
  HandTestFile,
  LogicalScenario,
  PlanExecution,
  PlanFlow,
  ProfileAssessment,
  ProfilesDocument,
  Route,
  RouteMap,
  RunConfig,
  ScenarioAction,
  ScenarioPlan,
} from "@sentra/contracts";
import { stableStringify } from "../browser/profiles";

/** Hand-written tests -> `plan.json`. Pure: no I/O, no model; the caller validates the result with `validateScenarioPlan`. */

export const PROFILE_KEY_SUFFIX: Record<BuiltInProfileId, string> = {
  "desktop-baseline": "DB",
  "mobile-layout": "ML",
  "slow-connection": "SC",
  "service-failure": "SF",
  "impatient-user": "IU",
};

/** Hand-written tests fail fast; a test overrides this with `timeoutMs`. Model-authored plans keep their own timings. */
const HAND_TEST_ACTION_TIMEOUT_MS = 3000;
const NORMAL_EXECUTION_TIMEOUT_MS = 60_000;
const ADVERSE_EXECUTION_TIMEOUT_MS = 90_000;

/** Auto-checks are read-only opens of discovered routes: one per route, at most this many. */
const AUTO_CHECK_ROUTE_CAP = 20;
/** Default auto-check customer types: the two screens a live or local app is checked as. */
const AUTO_CHECK_PROFILE_IDS: readonly BuiltInProfileId[] = ["desktop-baseline", "mobile-layout"];
const AUTO_CHECK_ACTION_TIMEOUT_MS = 10_000;
const AUTO_CHECK_EXECUTION_TIMEOUT_MS = 60_000;

export interface CompilePlanParams {
  tests: HandTestFile[];
  routeMap: RouteMap;
  config: RunConfig;
  profiles: ProfilesDocument;
}

export type CompilePlanResult = { ok: true; plan: ScenarioPlan } | { ok: false; code: string; message: string };

type CompileOutcome<Value> = { ok: true; value: Value } | { ok: false; code: string; message: string };

function failed({ code, message }: { code: string; message: string }): { ok: false; code: string; message: string } {
  return { ok: false, code, message };
}

function pathnameOf({ path }: { path: string }): string {
  return path.split(/[?#]/)[0] ?? path;
}

/** Route ids whose pattern or concrete URL matches the path. Dynamic patterns are matched only by their concrete URLs. */
function routeIdFor({ path, routeMap }: { path: string; routeMap: RouteMap }): string | null {
  const wanted = pathnameOf({ path });
  const route = routeMap.routes.find(
    (candidate) => candidate.pathPattern === wanted || candidate.concreteUrls.some((url) => new URL(url).pathname === wanted),
  );
  return route?.id ?? null;
}

function flowNameFor({ path }: { path: string }): string {
  const name = pathnameOf({ path })
    .replace(/^\/+|\/+$/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return name === "" ? "home" : name.toLowerCase();
}

function selectorFor({ testId }: { testId: string }): string {
  return `[data-testid="${testId.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
}

function expectationFor({ text }: { text: string | undefined }): Pick<Extract<ScenarioAction, { kind: "open" }>, "expectation"> {
  return text === undefined ? {} : { expectation: { kind: "text-visible", text } };
}

/** Steps without `expect` carry no expectation (the schema allows it; the step log records `expectationMet: null`). */
function actionFor({ step }: { step: HandStep }): ScenarioAction {
  if ("open" in step) {
    return { kind: "open", path: step.open, instruction: `Open ${step.open}` };
  }
  if ("click" in step) {
    return { kind: "click", target: { by: "selector", value: selectorFor({ testId: step.click }) }, instruction: `Click ${step.click}`, ...expectationFor({ text: step.expect }) };
  }
  if ("clickText" in step) {
    return { kind: "click", target: { by: "text", value: step.clickText }, instruction: `Click text "${step.clickText}"`, ...expectationFor({ text: step.expect }) };
  }
  if ("type" in step) {
    return { kind: "type", target: { by: "selector", value: selectorFor({ testId: step.type }) }, text: step.text, instruction: `Type into ${step.type}`, ...expectationFor({ text: step.expect }) };
  }
  if ("press" in step) {
    return { kind: "press", key: step.press, instruction: `Press ${step.press}`, ...expectationFor({ text: step.expect }) };
  }
  if ("clickOn" in step) {
    return { kind: "click", target: { by: "described", value: step.clickOn }, instruction: `Click on ${step.clickOn}`, ...expectationFor({ text: step.expect }) };
  }
  return { kind: "check", instruction: `Text visible: ${step.expect}`, expectation: { kind: "text-visible", text: step.expect } };
}

function expectedTextsOf({ steps }: { steps: HandStep[] }): string[] {
  return [...new Set(steps.flatMap((step) => ("expect" in step && step.expect !== undefined ? [step.expect] : [])))];
}

function agentFor({ name }: { name: string }): "functional" | "chaos" | null {
  return name.startsWith("FN-") ? "functional" : name.startsWith("CH-") ? "chaos" : null;
}

function requiredTriggersOf({ profile }: { profile: PlanExecution["profile"] }): ConditionTrigger[] {
  const triggers = [
    ...(profile.network.mode === "scheduled-offline" ? [profile.network.trigger] : []),
    ...profile.apiRules.map((rule) => rule.trigger),
    ...(profile.user.kind !== "normal" ? [profile.user.trigger] : []),
  ];
  const unique = new Map(triggers.map((trigger) => [stableStringify(trigger), trigger]));
  return [...unique.values()];
}

interface CompileExecutionParams {
  test: HandTestFile;
  profileId: BuiltInProfileId;
  flow: string;
  routeIds: string[];
  agent: "functional" | "chaos";
  config: RunConfig;
  profiles: ProfilesDocument;
}

function compileExecution({ test, profileId, flow, routeIds, agent, config, profiles }: CompileExecutionParams): CompileOutcome<PlanExecution> {
  const where = `${test.name} on ${profileId}`;
  const entry = profiles.profiles.find((candidate) => candidate.profile.id === profileId);
  if (entry === undefined) {
    return failed({ code: "profile-not-frozen", message: `${where}: profile ${profileId} is not in this run's profiles.json` });
  }
  const { profile } = entry;
  if (profile.user.kind !== "normal") {
    return failed({
      code: "profile-not-compilable",
      message: `${where}: the ${profileId} profile needs an explicit ${profile.user.kind === "repeat-action" ? profile.user.action : profile.user.kind === "refresh-while-pending" ? "reload" : "back"} action, which hand test steps cannot express`,
    });
  }
  let fixture: FixtureRequirement = { required: false };
  if (profile.apiRules.length > 0) {
    if (config.targetMode === "public") {
      // The rules fake responses inside our own browser context, so a live site needs no disposable fixture.
      fixture = { required: false };
    } else if (!config.fixture.declared) {
      return failed({ code: "profile-not-compilable", message: `${where}: the ${profileId} profile injects API faults, which need a declared disposable fixture; this run declares none` });
    } else {
      fixture = { required: true, fixtureId: config.fixture.fixtureId, stateSeed: config.fixture.stateSeed };
    }
  }
  const adverse = profile.network.mode !== "normal" || profile.apiRules.length > 0;
  const texts = expectedTextsOf({ steps: test.steps });
  const expectedResult: ExpectedResult = adverse && texts.length > 0 ? { recovery: `Expected text visible: ${texts.map((text) => `"${text}"`).join(", ")}` } : {};
  const assessment: ProfileAssessment = entry.assessment;
  let support: ExecutionSupport = { status: "supported" };
  if (assessment.status === "rejected") {
    support = { status: "blocked", reason: `${assessment.code}: ${assessment.reason}` };
  } else if (adverse && texts.length === 0) {
    support = { status: "blocked", reason: `${profileId} needs an expected result and ${test.name} declares no expect text` };
  }
  const actions = test.steps.map((step) => actionFor({ step }));
  return {
    ok: true,
    value: {
      executionKey: `${test.name}-${PROFILE_KEY_SUFFIX[profileId]}`,
      scenarioId: test.name,
      engine: profile.engine,
      profile,
      agent,
      flow,
      setup: [],
      actions,
      checks: [],
      timings: { actionTimeoutMs: test.timeoutMs ?? HAND_TEST_ACTION_TIMEOUT_MS, executionTimeoutMs: adverse ? ADVERSE_EXECUTION_TIMEOUT_MS : NORMAL_EXECUTION_TIMEOUT_MS },
      triggers: requiredTriggersOf({ profile }),
      expectedResult,
      routeIds,
      fixture,
      support,
    },
  };
}

/**
 * Expands hand tests into a plan: one logical scenario per test, one execution per listed profile (key = test name + profile
 * suffix), one flow per distinct first-open path. Whatever cannot be compiled honestly is rejected by name, never invented.
 */
function compileHandTests({ tests, routeMap, config, profiles }: CompilePlanParams): CompilePlanResult {
  const flows = new Map<string, PlanFlow>();
  const flowByPath = new Map<string, string>();
  const scenarios: ScenarioPlan["scenarios"] = [];
  const executions: PlanExecution[] = [];
  const seenNames = new Set<string>();
  for (const test of tests) {
    if (seenNames.has(test.name)) {
      return failed({ code: "invalid-request", message: `duplicate test name ${test.name}` });
    }
    seenNames.add(test.name);
    const agent = agentFor({ name: test.name });
    if (agent === null) {
      return failed({ code: "invalid-request", message: `${test.name}: hand tests are functional (FN-) or chaos (CH-); visual checks are not hand-written` });
    }
    const first = test.steps[0];
    if (first === undefined || !("open" in first)) {
      return failed({ code: "invalid-request", message: `${test.name}: the first step must be an open step` });
    }
    const routeIds: string[] = [];
    for (const step of test.steps) {
      if (!("open" in step)) {
        continue;
      }
      const routeId = routeIdFor({ path: step.open, routeMap });
      if (routeId === null) {
        return failed({ code: "invalid-request", message: `${test.name}: open path ${step.open} is not a route in routes.json` });
      }
      if (!routeIds.includes(routeId)) {
        routeIds.push(routeId);
      }
    }
    const firstPath = pathnameOf({ path: first.open });
    let flowName = flowByPath.get(firstPath);
    if (flowName === undefined) {
      const base = flowNameFor({ path: firstPath });
      flowName = base;
      for (let suffix = 2; flows.has(flowName); suffix += 1) {
        flowName = `${base}-${suffix}`;
      }
      flowByPath.set(firstPath, flowName);
    }
    const flow = flows.get(flowName) ?? { name: flowName, routeIds: [] };
    flows.set(flowName, { name: flowName, routeIds: [...new Set([...flow.routeIds, ...routeIds])] });
    scenarios.push({ id: test.name, agent, flow: flowName, title: test.name });
    for (const profileId of test.profiles) {
      const compiled = compileExecution({ test, profileId, flow: flowName, routeIds, agent, config, profiles });
      if (!compiled.ok) {
        return compiled;
      }
      executions.push(compiled.value);
    }
  }
  return { ok: true, plan: { runId: config.runId, flows: [...flows.values()], scope: config.scope, scenarios, executions } };
}

/** A discovered route that can be opened directly: the first concrete URL and its path. */
interface AutoCheckRoute {
  route: Route;
  url: string;
  pathname: string;
}

/** One route per discovered route with a concrete URL, in route-map order, capped. */
function autoCheckRoutesFor({ routeMap }: { routeMap: RouteMap }): AutoCheckRoute[] {
  const routes = routeMap.routes.flatMap((route) => {
    const url = route.concreteUrls[0];
    return url === undefined ? [] : [{ route, url, pathname: new URL(url).pathname }];
  });
  return routes.slice(0, AUTO_CHECK_ROUTE_CAP);
}

interface CompileAutoChecksParams {
  routeMap: RouteMap;
  config: RunConfig;
  profiles: ProfilesDocument;
}

/**
 * The fallback plan when there is nothing hand-written to run: one read-only open of each discovered route, as the
 * desktop and mobile customer types. A rejected or missing profile simply adds no execution.
 */
function compileAutoChecks({ routeMap, config, profiles }: CompileAutoChecksParams): CompilePlanResult {
  const flows: PlanFlow[] = [];
  const scenarios: LogicalScenario[] = [];
  const executions: PlanExecution[] = [];
  const allowedProfiles = config.autoCheckProfiles ?? AUTO_CHECK_PROFILE_IDS;
  const entries = allowedProfiles.flatMap((profileId) => {
    const entry = profiles.profiles.find((candidate) => candidate.profile.id === profileId);
    return entry === undefined || entry.assessment.status === "rejected" ? [] : [{ profileId, profile: entry.profile }];
  });
  autoCheckRoutesFor({ routeMap }).forEach(({ route, url, pathname }, index) => {
    const scenarioId = `FN-PAGE-${index + 1}`;
    const flowName = `page-${index + 1}`;
    flows.push({ name: flowName, routeIds: [route.id] });
    scenarios.push({ id: scenarioId, agent: "functional", flow: flowName, title: `Auto-check ${pathname}` });
    for (const { profileId, profile } of entries) {
      executions.push({
        executionKey: `${scenarioId}-${PROFILE_KEY_SUFFIX[profileId]}`,
        scenarioId,
        engine: profile.engine,
        profile,
        agent: "functional",
        flow: flowName,
        setup: [],
        actions: [{ kind: "open", path: url, instruction: `Open ${pathname}` }],
        checks: [],
        timings: { actionTimeoutMs: AUTO_CHECK_ACTION_TIMEOUT_MS, executionTimeoutMs: AUTO_CHECK_EXECUTION_TIMEOUT_MS },
        triggers: [],
        expectedResult: {},
        routeIds: [route.id],
        fixture: { required: false },
        support: { status: "supported" },
        autoCheck: { url },
      });
    }
  });
  return { ok: true, plan: { runId: config.runId, flows, scope: config.scope, scenarios, executions } };
}

/** A hand test applies when its first step opens and every `open` step names a discovered route. */
function isApplicable({ test, routeMap }: { test: HandTestFile; routeMap: RouteMap }): boolean {
  const first = test.steps[0];
  if (first === undefined || !("open" in first)) {
    return false;
  }
  return test.steps.every((step) => !("open" in step) || routeIdFor({ path: step.open, routeMap }) !== null);
}

/**
 * Hand tests -> `plan.json`. With at least one applicable test the compiled plan is exactly the hand-written one,
 * including its errors for a partially applicable set. With none, discovered routes become read-only auto-checks.
 */
export function compilePlan(params: CompilePlanParams): CompilePlanResult {
  const applicable = params.tests.some((test) => isApplicable({ test, routeMap: params.routeMap }));
  return applicable ? compileHandTests(params) : compileAutoChecks(params);
}
