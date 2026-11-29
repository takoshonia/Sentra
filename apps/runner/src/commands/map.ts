import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ProfilesDocumentSchema, RouteMapSchema, RunRecordSchema, ScenarioPlanSchema } from "@sentra/contracts";
import type { Route, RouteMap } from "@sentra/contracts";
import type { StepExecutor } from "../browser/execute-step";
import type { SessionManager } from "../browser/session-manager";
import { canonicalCrawlUrl, crawlApp, crawlLimitsFor, crawlLimitsWith, crawlWorkersFor } from "../map/crawl";
import type { CrawlLimits, CrawlResult } from "../map/crawl";
import { discoverRepoRoutes } from "../map/repo-routes";
import { validateScenarioPlan } from "../map/scenario-plan";
import { writeJsonAtomic } from "../run/run-folder";
import type { RunManager } from "../run/run-manager";
import { readStepLog } from "../run/step-log";
import type { CommandHandler } from "./registry";

export interface MapHandlerDeps { runs: RunManager; sessions: SessionManager; executor: StepExecutor }
interface RouteMatchParams { pattern: string; pathname: string }
interface MatchingRoutesParams { routes: Route[]; url: string }
interface MergeMapParams { repository: RouteMap; crawl: CrawlResult; limits: CrawlLimits }

/** Rank only consumed optional segments; an absent optional segment adds no specificity. */
function routeMatchScore({ pattern, pathname }: RouteMatchParams): number | null {
  const segments = pattern.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const parts = pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const match = (segmentIndex: number, partIndex: number): number | null => {
    const segment = segments[segmentIndex];
    if (segment === undefined) return partIndex === parts.length ? 0 : null;
    if (segment === "*") return segmentIndex === segments.length - 1 ? -100 : null;
    const optional = segment.endsWith("?");
    const name = optional ? segment.slice(0, -1) : segment;
    const part = parts[partIndex];
    const scores: number[] = [];
    if (optional) {
      const skipped = match(segmentIndex + 1, partIndex);
      if (skipped !== null) scores.push(skipped);
    }
    if (part !== undefined && (name.startsWith(":") || name.toLowerCase() === part.toLowerCase())) {
      const consumed = match(segmentIndex + 1, partIndex + 1);
      if (consumed !== null) scores.push(consumed + (name.startsWith(":") ? 3 : 10));
    }
    return scores.length > 0 ? Math.max(...scores) : null;
  };
  return match(0, 0);
}

/** Equal-ranked matches remain ambiguous; actual coverage never credits all alternatives. */
function matchingRoutes({ routes, url }: MatchingRoutesParams): Route[] {
  const pathname = new URL(url).pathname;
  const matches = routes.flatMap((route) => {
    const score = routeMatchScore({ pattern: route.pathPattern, pathname });
    return score === null ? [] : [{ route, score }];
  });
  const maximum = Math.max(...matches.map((match) => match.score));
  return matches.filter((match) => match.score === maximum).map((match) => match.route);
}

export function mergeRouteMaps({ repository, crawl, limits }: MergeMapParams): RouteMap {
  const routes: Route[] = repository.routes.map((route) => ({ ...route, concreteUrls: [...route.concreteUrls], sources: [...route.sources] }));
  const gaps = new Set(repository.unsupportedRouterDetails.filter((gap) => !gap.startsWith("Untested dynamic pattern until a concrete URL is crawled:")));
  for (const page of crawl.pages) {
    const matches = matchingRoutes({ routes, url: page.url });
    if (matches.length > 1) gaps.add(`Ambiguous route match for ${page.url}: ${matches.map((route) => route.id).join(", ")}`);
    if (matches.length === 0) {
      const pathPattern = new URL(page.url).pathname;
      const route: Route = {
        id: `route-${createHash("sha256").update(pathPattern).digest("hex").slice(0, 16)}`,
        pathPattern, concreteUrls: [page.url], sources: ["crawl"], sourceFiles: [], dependencyFiles: [],
        mapping: { status: "unknown", reason: "Crawl-only route; repository source mapping unavailable" },
      };
      routes.push(route);
      gaps.add(`${pathPattern}: ${route.mapping.status === "unknown" ? route.mapping.reason : ""}`);
    } else {
      for (const route of matches) {
        if (!route.concreteUrls.includes(page.url)) route.concreteUrls.push(page.url);
        if (!route.sources.includes("crawl")) route.sources.push("crawl");
      }
    }
  }
  for (const route of routes) {
    route.concreteUrls.sort();
    if (/[:*?]/.test(route.pathPattern) && route.concreteUrls.length === 0) gaps.add(`Untested dynamic pattern with no concrete URL: ${route.pathPattern}`);
    if (!route.sources.includes("crawl")) gaps.add(`Route not successfully loaded by crawl: ${route.pathPattern}`);
  }
  for (const gap of crawl.gaps) gaps.add(gap);
  return RouteMapSchema.parse({
    runId: repository.runId, routes: routes.sort((left, right) => left.pathPattern.localeCompare(right.pathPattern)),
    discoveryLimits: { maxPages: limits.maxPages, maxDepth: limits.maxDepth, pagesVisited: crawl.pagesVisited, truncated: crawl.truncated },
    unsupportedRouterDetails: [...gaps].sort(),
  });
}

/** Active-run mapping only; P4 owns all page loads, screenshots and step log writes. */
export function createMapHandler({ runs, sessions, executor }: MapHandlerDeps): CommandHandler<"map"> {
  let mapping = false;
  return async (request) => {
    const admission = runs.admitWork({ runId: request.runId });
    if (!admission.ok) return admission;
    const run = runs.activeRunView({ runId: request.runId });
    if (run === null) return { ok: false, error: { code: "run-not-available", message: `Run ${request.runId} is not active` } };
    if (mapping) return { ok: false, error: { code: "map-in-progress", message: "A map command is already running" } };
    mapping = true;
    try {
      const frozen = ProfilesDocumentSchema.parse(JSON.parse(await readFile(run.paths.profilesJson, "utf8")));
      if (frozen.runId !== request.runId) throw new Error("Frozen profiles belong to a different run");
      const profiles = frozen.profiles.filter((entry) => entry.profile.id === "desktop-baseline" && entry.assessment.status === "accepted" && entry.profile.support.status === "supported" && entry.profile.network.mode === "normal" && entry.profile.apiRules.length === 0 && entry.profile.user.kind === "normal" && entry.profile.cpuSlowdownRate === null);
      if (profiles.length !== 1) throw new Error("Mapping requires exactly one accepted frozen desktop-baseline profile with normal transport/actions and no API/CPU injection");
      const profile = profiles[0]?.profile;
      if (profile === undefined) throw new Error("Desktop baseline profile is missing");
      if (!run.config.profiles.some((reference) => reference.id === profile.id && reference.revision === profile.revision && reference.resolvedHash === profile.resolvedHash) || !run.config.engines.includes(profile.engine)) throw new Error("Map profile is outside the frozen run configuration");
      const repository = await discoverRepoRoutes({ repoPath: run.config.repoPath, runId: request.runId, appUrl: run.config.appUrl });
      const limits = crawlLimitsWith({ limits: crawlLimitsFor(run.config.targetMode), maxPages: run.config.maxPages });
      const workers = crawlWorkersFor({ targetMode: run.config.targetMode, effectiveSlots: run.scheduler.stats().effectiveSlots });
      const crawl = await runs.withReadOnlyCrawlSlots({ runId: request.runId, slots: workers, task: () => crawlApp({ run, sessions, executor, profile, workers }) });
      const routeMap = mergeRouteMaps({ repository, crawl, limits });
      writeJsonAtomic({ path: run.paths.routesJson, value: routeMap });
      return { ok: true, result: { routeMap } };
    } catch (error) {
      return { ok: false, error: { code: "map-failed", message: error instanceof Error ? error.message : String(error) } };
    } finally { mapping = false; }
  };
}

/** Initial-test successful loads only. Planned coverage is independent of these visits. */
export function createScenarioVisitedHandler(runs: RunManager): CommandHandler<"scenario visited"> {
  return async (request) => {
    const location = runs.locateRun({ runId: request.runId });
    if (location === null) return { ok: false, error: { code: "unknown-run", message: `Unknown run ${request.runId}` } };
    try {
      const [rawRoutes, rawPlan, rawRun, steps] = await Promise.all([
        readFile(location.paths.routesJson, "utf8"), readFile(location.paths.planJson, "utf8"),
        readFile(location.paths.runJson, "utf8"), readStepLog({ path: location.paths.stepsJsonl }),
      ]);
      const routeMap = RouteMapSchema.parse(JSON.parse(rawRoutes));
      const plan = ScenarioPlanSchema.parse(JSON.parse(rawPlan));
      const record = RunRecordSchema.parse(JSON.parse(rawRun));
      if ([routeMap.runId, plan.runId, record.config.runId].some((runId) => runId !== request.runId)) throw new Error("Coverage artifacts do not identify the requested run");
      const validation = validateScenarioPlan({ input: plan, routeMap, config: record.config });
      if (!validation.valid) throw new Error(`Coverage plan is invalid: ${validation.issues.join("; ")}`);
      const selectedFlows = new Set(plan.scope.kind === "all" ? plan.flows.map((flow) => flow.name.toLowerCase()) : plan.scope.flowNames.map((name) => name.toLowerCase()));
      const executions = new Map(plan.executions.filter((execution) => selectedFlows.has(execution.flow.toLowerCase())).map((execution) => [execution.executionKey, execution]));
      const discoveredIds = new Set(routeMap.routes.map((route) => route.id));
      const plannedRouteIds = [...new Set([...executions.values()].flatMap((execution) => execution.routeIds))];
      if (plannedRouteIds.some((id) => !discoveredIds.has(id))) throw new Error("Plan references unknown route ids");
      const origin = new URL(record.config.appUrl).origin;
      const byScenario = new Map<string, Set<string>>();
      const previousUrls = new Map<string, string>();
      const firstAttempts = new Map<string, string>();
      for (const entry of steps) {
        if (entry.runId !== request.runId || entry.purpose !== "test" || entry.targetInstance !== "dev" || entry.inRepro || entry.executionKey === null || entry.scenarioKey !== entry.executionKey) continue;
        const execution = executions.get(entry.executionKey);
        if (execution === undefined || execution.support.status !== "supported" || entry.scenarioId !== execution.scenarioId) continue;
        if (!firstAttempts.has(entry.executionKey)) firstAttempts.set(entry.executionKey, entry.attemptId);
        if (firstAttempts.get(entry.executionKey) !== entry.attemptId) continue;
        if (entry.engine !== execution.engine || entry.profile.id !== execution.profile.id || entry.profile.revision !== execution.profile.revision || entry.profile.resolvedHash !== execution.profile.resolvedHash) continue;
        const previous = previousUrls.get(entry.sessionId);
        if (entry.currentUrl !== null) previousUrls.set(entry.sessionId, entry.currentUrl);
        if (!entry.navigationSucceeded || entry.currentUrl === null || entry.errorText !== null) continue;
        // P4 marks on-page snapshot/check steps as navigationSucceeded too: do not count them as loads.
        const navigationAction = ["open", "back", "reload"].includes(entry.actionKind);
        const changedAfterAction = ["click", "double-click", "repeat-click", "press"].includes(entry.actionKind) && previous !== undefined && previous !== entry.currentUrl;
        if (!navigationAction && !changedAfterAction) continue;
        const url = canonicalCrawlUrl({ href: entry.currentUrl, baseUrl: record.config.appUrl, origin });
        if (url === null) continue;
        const ids = byScenario.get(execution.scenarioId) ?? new Set<string>();
        const matches = matchingRoutes({ routes: routeMap.routes, url });
        if (matches.length === 1 && matches[0] !== undefined) ids.add(matches[0].id);
        byScenario.set(execution.scenarioId, ids);
      }
      return { ok: true, result: { totalRoutes: routeMap.routes.length, plannedRouteIds: plannedRouteIds.sort(), visitedRouteIds: [...new Set([...byScenario.values()].flatMap((ids) => [...ids]))].sort() } };
    } catch (error) {
      return { ok: false, error: { code: "invalid-coverage-artifact", message: error instanceof Error ? error.message : String(error) } };
    }
  };
}
