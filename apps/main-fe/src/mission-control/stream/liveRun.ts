import type { ActionTarget, Expectation, FindingRow, PlannedExecution, RunDetail, RunListItem, StepLogEntry } from "@sentra/contracts";
import { IS_HOSTED_RUN_PAGE } from "../../api/client";
import type { Agent, Finding, Platform, Severity } from "../types";
import type { Frame, RunEvent } from "./events";
import type { IssueView } from "../issues/types";
import { DEFAULT_BOOT_SLOTS } from "./runState";
import type { AgentRuntime, BootState, FindingRuntime, MappingStageState, MappingTileView, RunCheckSummary, RunMeta, RunState } from "./runState";
import { buildIssueViews } from "../issues/fromLiveRun";
import { stepScreenshotUrls } from "./screenshot";

/*
  Pure adapter: API data (run list item, run detail, step log entries) -> the state the views consume.
  Nothing here fetches, subscribes or reads the clock.
*/

/** The views show clock(t) = t * 7 seconds (sim.ts), so live time is divided by the same factor. */
const RUN_SECONDS_PER_DEMO_SECOND = 7;
const LOG_LIMIT = 60;
const TESTING_PHASES: ReadonlySet<string> = new Set(["preparing", "mapping", "testing"]);
/** Keeps a running execution's `start` strictly before `time`, so its elapsed clock never divides by zero. */
const MIN_RUNNING_LOCAL = 0.05;
const MIN_DONE_DURATION = 0.05;
/** Map tiles the stage shows at once; the crawl keeps counting beyond it. */
const MAX_MAP_TILES = 20;
/** A run with no end marker and no step for this long is reported as stopped without finishing. */
const STALL_MS = 2 * 60 * 1000;
const ROLE_NAMES: Record<LiveRole, string> = { functional: "Functional", chaos: "Chaos user", visual: "Visual" };
const ROLE_DESCRIPTIONS: Record<LiveRole, string> = {
  functional: "Hand-written functional checks",
  chaos: "Checks under adverse conditions",
  visual: "Layout checks",
};

type LiveRole = "functional" | "chaos" | "visual";

export interface LiveRunInput {
  item: RunListItem;
  detail: RunDetail | null;
  /** Step log entries in `seq` order. */
  steps: StepLogEntry[];
  /** Epoch ms the view is positioned at. Entries and stages after it are not shown yet. */
  untilMs: number;
}

export interface LiveRunSnapshot {
  state: RunState;
  agents: Agent[];
  findings: Finding[];
}

interface ExecutionTrace {
  key: string;
  role: LiveRole;
  /** Entries up to the view position. */
  steps: StepLogEntry[];
}

/** Steps that passed only after the vision model found their target. */
function healedCount(steps: StepLogEntry[]): number {
  return steps.filter((entry) => entry.healing?.outcome === "healed").length;
}

function roleOf({ key, entry }: { key: string; entry: StepLogEntry }): LiveRole {
  if (entry.agent === "functional" || entry.agent === "chaos" || entry.agent === "visual") return entry.agent;
  if (key.startsWith("CH-")) return "chaos";
  if (key.startsWith("VS-")) return "visual";
  return "functional";
}

function timeOf(entry: StepLogEntry): number {
  return Date.parse(entry.timestamp);
}

function describeTarget(target: ActionTarget | undefined): string | null {
  if (!target) return null;
  if (target.by === "point") return `(${target.x}, ${target.y})`;
  return target.by === "text" ? `"${target.value}"` : target.value;
}

function describeExpectation(expectation: Expectation): string {
  switch (expectation.kind) {
    case "text-visible":
      return `"${expectation.text}" visible`;
    case "url-contains":
      return `url contains "${expectation.text}"`;
    case "selector-present":
      return `${expectation.selector} present`;
  }
}

/** One log line: the step's own instruction (or its action and target), then whether the expectation held. */
function actionLabel(entry: StepLogEntry): string {
  const prefix = entry.purpose === "test" ? "" : `[${entry.purpose}] `;
  const instruction = entry.instruction.trim();
  const target = describeTarget(entry.target);
  const head = instruction !== "" ? instruction : `${entry.actionKind}${target === null ? "" : ` ${target}`}`;
  let verdict = "";
  if (entry.expectation) {
    const text = describeExpectation(entry.expectation);
    verdict = entry.expectationMet === true ? ` ✓ ${text}` : entry.expectationMet === false ? ` ✗ expected ${text}` : ` · ${text}`;
  }
  const error = entry.errorText ? ` ! ${entry.errorText}` : "";
  return `${prefix}${head}${verdict}${error}`;
}

function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

interface MappingAtParams {
  runId: string;
  steps: StepLogEntry[];
  /** Map page loads after this epoch ms are not shown yet. */
  untilMs: number;
}

interface MappingAt {
  tiles: MappingTileView[];
  /** Distinct pages found, uncapped. */
  pagesFound: number;
  host: string | null;
}

/** One tile per distinct page the map crawl loaded, with the crawl's own screenshot. Never invents executions. */
function mappingAt({ runId, steps, untilMs }: MappingAtParams): MappingAt {
  const seen = new Set<string>();
  const tiles: MappingTileView[] = [];
  let pagesFound = 0;
  let host: string | null = null;
  for (const entry of steps) {
    if (entry.purpose !== "map" || entry.scenarioKey !== null) continue;
    if (timeOf(entry) > untilMs || !entry.navigationSucceeded || entry.currentUrl === null) continue;
    const url = entry.currentUrl;
    host ??= hostOf(url);
    if (seen.has(url)) continue;
    seen.add(url);
    pagesFound += 1;
    if (tiles.length >= MAX_MAP_TILES) continue;
    tiles.push({
      id: `${entry.attemptId}:${entry.stepIndex}`,
      url,
      path: displayUrl(url),
      screenshotUrl: screenshotUrl({ runId, entry }),
    });
  }
  return { tiles, pagesFound, host };
}

/** The stage's stand-in phase at the view position: boot (no step yet), map crawl, or testing. */
type PhaseAt = "preparing" | "mapping" | "testing";

interface PhaseAtParams {
  steps: StepLogEntry[];
  untilMs: number;
  /** The run's current phase. A replay of a finished run has no per-phase timing, so steps decide. */
  phase: RunListItem["phase"];
}

function phaseAt({ steps, untilMs, phase }: PhaseAtParams): PhaseAt {
  const seen = (entry: StepLogEntry) => timeOf(entry) <= untilMs;
  if (!steps.some(seen)) return "preparing";
  if (steps.some((entry) => entry.purpose === "test" && seen(entry))) return "testing";
  // A live run past mapping with no test step at all is testing, not crawling; a replay of a finished run still maps by time.
  if (!steps.some((entry) => entry.purpose === "test") && phase !== "preparing" && phase !== "mapping") return "testing";
  if (phase === "mapping" || steps.some((entry) => entry.purpose === "map" && seen(entry))) return "mapping";
  return "preparing";
}

function engineLabel(engine: StepLogEntry["engine"]): string {
  return engine === "chromium" ? "Chromium" : engine === "webkit" ? "WebKit" : "Firefox";
}

/** The small-screen profile and any narrow capture are shown as a phone; everything else as a desktop browser. */
function isMobileEntry({ entry }: { entry: StepLogEntry }): boolean {
  return entry.profile.id === "mobile-layout" || entry.viewport.width < 600;
}

interface LivePlatformParams {
  entry: StepLogEntry;
}

function livePlatform({ entry }: LivePlatformParams): Platform {
  const mobile = isMobileEntry({ entry });
  return {
    // The model of the browser actually used. OS and device are emulated or the runner host: never claimed.
    // "linux" is the most neutral icon the existing Platform type allows.
    os: mobile ? "ios" : "linux",
    icon: mobile ? "apple" : "linux",
    label: engineLabel(entry.engine),
    version: engineLabel(entry.engine),
    app: `${entry.profile.id} (simulated)`,
    window: mobile ? "phone" : "browser",
    device: mobile ? "Mobile" : undefined,
    address: displayUrl(entry.currentUrl ?? entry.transportUrl),
    viewport: `${entry.viewport.width} × ${entry.viewport.height}`,
  };
}

interface ScreenshotUrlParams {
  runId: string;
  entry: StepLogEntry;
}

function screenshotUrl({ runId, entry }: ScreenshotUrlParams): string | null {
  return stepScreenshotUrls({ runId, entry }).viewport;
}

interface LatestShot {
  entry: StepLogEntry;
  viewportUrl: string;
  fullPageUrl: string | null;
}

function latestScreenshot({ runId, steps }: { runId: string; steps: StepLogEntry[] }): LatestShot | null {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const entry = steps[index];
    if (!entry) continue;
    const urls = stepScreenshotUrls({ runId, entry });
    if (urls.viewport) return { entry, viewportUrl: urls.viewport, fullPageUrl: urls.fullPage };
  }
  return null;
}

/** Click steps get the pointer's click ring on the shot. */
const CLICK_ACTIONS: ReadonlySet<StepLogEntry["actionKind"]> = new Set(["click", "double-click", "repeat-click"]);

/** The step's own wording, for the tile footer and the label chip. */
function instructionOf(entry: StepLogEntry): string {
  const instruction = entry.instruction.trim();
  return instruction === "" ? entry.actionKind : instruction;
}

function groupExecutions({ steps, untilMs }: { steps: StepLogEntry[]; untilMs: number }): ExecutionTrace[] {
  const traces = new Map<string, ExecutionTrace>();
  for (const entry of steps) {
    if (entry.executionKey === null || timeOf(entry) > untilMs) continue;
    const trace = traces.get(entry.executionKey);
    if (trace) trace.steps.push(entry);
    else traces.set(entry.executionKey, { key: entry.executionKey, role: roleOf({ key: entry.executionKey, entry }), steps: [entry] });
  }
  return [...traces.values()];
}

function indexRows(detail: RunDetail | null): Map<string, FindingRow> {
  const rows = new Map<string, FindingRow>();
  if (!detail) return rows;
  for (const row of [...detail.findings.functional, ...detail.findings.chaos, ...detail.findings.visual]) rows.set(row.scenarioKey, row);
  return rows;
}

interface ExecutionSpan {
  key: string;
  firstMs: number;
  lastMs: number;
}

/** First and last logged step of every execution, over the whole log. */
function executionSpans({ steps }: { steps: StepLogEntry[] }): ExecutionSpan[] {
  const spans = new Map<string, ExecutionSpan>();
  for (const entry of steps) {
    if (entry.executionKey === null) continue;
    const at = timeOf(entry);
    const span = spans.get(entry.executionKey);
    if (span) {
      span.firstMs = Math.min(span.firstMs, at);
      span.lastMs = Math.max(span.lastMs, at);
    } else {
      spans.set(entry.executionKey, { key: entry.executionKey, firstMs: at, lastMs: at });
    }
  }
  return [...spans.values()];
}

interface ContextSpanMs {
  openedMs: number;
  /** null while the context is open. */
  closedMs: number | null;
}

function contextSpans({ detail }: { detail: RunDetail | null }): ContextSpanMs[] {
  return (detail?.browserContexts ?? []).map((context) => ({
    openedMs: Date.parse(context.openedAt),
    closedMs: context.closedAt === null ? null : Date.parse(context.closedAt),
  }));
}

function openAt({ spans, atMs }: { spans: ContextSpanMs[]; atMs: number }): number {
  return spans.filter((span) => span.openedMs <= atMs && (span.closedMs === null || atMs < span.closedMs)).length;
}

/** Most browser contexts open at the same moment. */
function peakOpen({ spans }: { spans: ContextSpanMs[] }): number {
  return Math.max(0, ...spans.map((span) => openAt({ spans, atMs: span.openedMs })));
}

interface ConcurrentBrowsersParams {
  detail: RunDetail | null;
  untilMs: number;
  finished: boolean;
  runningAgents: number;
}

/**
 * Finished: the run's peak (metrics.json, else the peak of the journaled contexts). Otherwise the contexts open at the
 * view position; without a context journal, the executions that are still running.
 */
function concurrentBrowsers({ detail, untilMs, finished, runningAgents }: ConcurrentBrowsersParams): number {
  const spans = contextSpans({ detail });
  if (finished) return detail?.metrics?.concurrency.peakContexts ?? peakOpen({ spans });
  return spans.length > 0 ? openAt({ spans, atMs: untilMs }) : runningAgents;
}

function endOfRunMs({ item, detail }: Pick<LiveRunInput, "item" | "detail">): number | null {
  if (item.endedState === null) return null;
  const state = detail?.record.state;
  return Date.parse(state && "endedAt" in state ? state.endedAt : item.updatedAt);
}

interface AgentBuildParams {
  runId: string;
  trace: ExecutionTrace;
  done: boolean;
  foundAtDemo: number | null;
  startMs: number;
  untilMs: number;
}

function buildAgent({ runId, trace, done, foundAtDemo, startMs, untilMs }: AgentBuildParams): Agent {
  const first = trace.steps[0];
  const last = trace.steps[trace.steps.length - 1];
  if (!first || !last) throw new Error(`Execution ${trace.key} has no steps`);
  const toDemo = (ms: number) => Math.max(0, (ms - startMs) / 1000 / RUN_SECONDS_PER_DEMO_SECOND);
  const time = toDemo(untilMs);
  const firstAt = toDemo(timeOf(first));
  const lines = trace.steps.map(actionLabel);
  const count = lines.length;
  // The simulation derives the current action and progress from start and dur. A live agent has no planned length:
  // while running, dur is chosen so the newest action is current; once done, dur is the real elapsed time.
  const start = done ? firstAt : Math.min(firstAt, time - MIN_RUNNING_LOCAL);
  const dur = done ? Math.max(toDemo(timeOf(last)) - firstAt, MIN_DONE_DURATION) : ((time - start) * count) / (count - 0.5);
  const shot = latestScreenshot({ runId, steps: trace.steps });
  return {
    id: trace.key,
    platform: livePlatform({ entry: last }),
    key: trace.role,
    name: ROLE_NAMES[trace.role],
    resp: ROLE_DESCRIPTIONS[trace.role],
    kind: "terminal",
    url: displayUrl(last.currentUrl ?? last.transportUrl),
    start,
    dur,
    found: foundAtDemo === null ? undefined : [foundAtDemo],
    actions: lines,
    log: lines,
    thoughts: [],
    screenshotUrl: shot?.viewportUrl ?? null,
  };
}

interface FindingBuildParams {
  input: LiveRunInput;
  trace: ExecutionTrace | undefined;
  row: FindingRow;
  startMs: number;
  allSteps: StepLogEntry[];
}

interface BuiltFinding {
  finding: Finding;
  /** Epoch ms of each stage reached, by stage index. */
  stageMs: number[];
}

function buildFinding({ input, trace, row, startMs, allSteps }: FindingBuildParams): BuiltFinding | null {
  const { item, detail, untilMs } = input;
  const toDemo = (ms: number) => Math.max(0, (ms - startMs) / 1000 / RUN_SECONDS_PER_DEMO_SECOND);
  const ownSteps = allSteps.filter((entry) => entry.executionKey === row.scenarioKey);
  const failing = ownSteps.find((entry) => entry.expectationMet === false) ?? ownSteps[ownSteps.length - 1];
  const triage = detail?.triage.find((result) => result.executionKey === row.scenarioKey);
  const bugId = triage?.outcome === "confirmed" ? triage.bugId : undefined;
  const bug = bugId ? detail?.bugs.find((candidate) => candidate.id === bugId) : undefined;
  const discoveredMs = failing ? timeOf(failing) : Date.parse(item.updatedAt);
  if (discoveredMs > untilMs) return null;

  const stageMs: number[] = [discoveredMs];
  const pushStage = (candidate: number | null) => {
    if (candidate === null) return false;
    stageMs.push(Math.max(candidate, stageMs[stageMs.length - 1] ?? candidate));
    return true;
  };
  const bugSteps = (purpose: StepLogEntry["purpose"]) => allSteps.filter((entry) => entry.purpose === purpose && entry.bugId === bugId && bugId !== undefined);
  const firstOf = (entries: StepLogEntry[]) => (entries[0] ? timeOf(entries[0]) : null);
  const lastOf = (entries: StepLogEntry[]) => (entries.length ? timeOf(entries[entries.length - 1] as StepLogEntry) : null);
  const ownTriageStep = ownSteps.find((entry) => entry.purpose === "triage" || entry.purpose === "repro");

  if (triage?.outcome === "confirmed") {
    pushStage(ownTriageStep ? timeOf(ownTriageStep) : (firstOf(bugSteps("repro")) ?? discoveredMs));
    const fix = bugId ? detail?.fixes.find((record) => record.bugId === bugId && record.outcome === "patch-ready") : undefined;
    const verifyState = bugId ? detail?.verifyStates[bugId] : undefined;
    if (fix && pushStage(Date.parse(fix.recordedAt))) {
      if (verifyState && verifyState.status !== "awaiting-scenarios") {
        pushStage(firstOf(bugSteps("verify")) ?? Date.parse(fix.recordedAt));
        if (verifyState.status === "verified") pushStage(lastOf(bugSteps("verify")) ?? stageMs[stageMs.length - 1] ?? discoveredMs);
      }
    }
  }
  const reached = stageMs.filter((ms) => ms <= untilMs).map(toDemo);
  const key = trace?.key ?? row.scenarioKey;
  const role = failing ? roleOf({ key, entry: failing }) : key.startsWith("CH-") ? "chaos" : key.startsWith("VS-") ? "visual" : "functional";
  const location = failing ? pathOf(failing.currentUrl ?? failing.transportUrl) : "unknown";
  const severity: Severity = bug?.severity ?? "info";
  const shot = failing ? screenshotUrl({ runId: item.runId, entry: failing }) : null;
  const testSteps = ownSteps.filter((entry) => entry.purpose === "test");
  return {
    stageMs: stageMs.slice(0, reached.length),
    finding: {
      id: bugId ?? row.scenarioKey,
      sev: severity,
      untriaged: bug === undefined,
      title: bug?.title ?? `${row.scenarioKey} failed`,
      agent: role,
      agentId: key,
      location,
      stages: reached,
      desc: row.observed || "No observation recorded.",
      expected: failing?.expectation ? `Expected ${describeExpectation(failing.expectation)}.` : "The step expectation holds.",
      actual: row.observed || failing?.errorText || "No observation recorded.",
      steps: testSteps.map((entry) => entry.instruction),
      healedSteps: testSteps.flatMap((entry, stepIndex) =>
        entry.healing?.outcome === "healed" ? [{ stepIndex, healing: entry.healing }] : [],
      ),
      screenshotUrl: shot,
    },
  };
}

function placeholderAgent({ finding, startMs, untilMs }: { finding: Finding; startMs: number; untilMs: number }): Agent {
  const time = Math.max(0, (untilMs - startMs) / 1000 / RUN_SECONDS_PER_DEMO_SECOND);
  return {
    id: finding.agentId,
    platform: { os: "linux", icon: "linux", label: "Chromium", version: "Chromium", app: "profile unknown (simulated)", window: "browser" },
    key: finding.agent,
    name: ROLE_NAMES[finding.agent === "chaos" || finding.agent === "visual" ? finding.agent : "functional"],
    resp: "No step log recorded",
    kind: "terminal",
    url: finding.location,
    start: 0,
    dur: Math.max(time, MIN_DONE_DURATION),
    actions: ["no steps recorded"],
    log: ["no steps recorded"],
    thoughts: [],
  };
}

const QUEUED_ACTION = "queued";

interface QueuedAgentParams {
  execution: PlannedExecution;
  /** Demo seconds at the view position. */
  time: number;
}

/** A planned execution with no logged step yet. The phone frame needs only the profile id. */
function queuedAgent({ execution, time }: QueuedAgentParams): Agent {
  const mobile = execution.profileId === "mobile-layout";
  return {
    id: execution.executionKey,
    platform: {
      os: mobile ? "ios" : "linux",
      icon: mobile ? "apple" : "linux",
      label: "Chromium",
      version: "Chromium",
      app: `${execution.profileId} (simulated)`,
      window: mobile ? "phone" : "browser",
      device: mobile ? "Mobile" : undefined,
    },
    key: execution.agent,
    name: ROLE_NAMES[execution.agent],
    resp: ROLE_DESCRIPTIONS[execution.agent],
    kind: "terminal",
    url: execution.profileId,
    start: time,
    dur: MIN_DONE_DURATION,
    actions: [QUEUED_ACTION],
    log: [QUEUED_ACTION],
    thoughts: [],
  };
}

interface IdleMessageParams {
  item: RunListItem;
  detail: RunDetail | null;
  /** Phase at the view position, so a replay shows what the stage showed then. */
  phase: PhaseAt;
  mapping: MappingAt;
}

function pagesLabel(count: number): string {
  return `${count} ${count === 1 ? "page" : "pages"}`;
}

/** What the stage says while no tile exists: booting, crawling, or queueing executions. */
function idleMessageFor({ item, detail, phase, mapping }: IdleMessageParams): string {
  switch (phase) {
    case "preparing":
      // Calibration is the only preparing work that opens browser contexts.
      return (detail?.browserContexts.length ?? 0) > 0 ? "Calibrating browsers…" : "Starting browsers…";
    case "mapping":
      return `Mapping ${mapping.host ?? hostOf(item.appUrl)}: ${pagesLabel(mapping.pagesFound)} found`;
    case "testing":
      return "Starting executions…";
  }
}

/** The slots the run will use: effective once metrics exist, else requested, else the fixed skeleton count. */
function bootState({ detail }: Pick<IdleMessageParams, "detail">): BootState {
  return { slots: detail?.metrics?.concurrency.effective ?? detail?.record.config.requestedBrowserSlots ?? DEFAULT_BOOT_SLOTS };
}

interface CheckSummaryParams {
  detail: RunDetail | null;
  findingsCount: number;
}

/**
 * Execution counts for the summary. `metrics.json` is authoritative. Without it, findings rows are the only
 * failures known, so run and failed are both that count and the summary is marked approximate.
 */
function checkSummaryFor({ detail, findingsCount }: CheckSummaryParams): RunCheckSummary {
  const counts = detail?.metrics?.executions;
  if (counts) return { planned: counts.planned, run: counts.run, failed: counts.failed };
  return { planned: detail?.plannedExecutions.length ?? findingsCount, run: findingsCount, failed: findingsCount };
}

interface RunMetaParams extends IdleMessageParams {
  checks: RunCheckSummary;
}

function metaOf({ item, detail, phase, mapping, checks }: RunMetaParams): RunMeta {
  // The app's local URL (ephemeral port) means nothing on a hosted run page, and the run data carries no repository or PR.
  let project: string | null = IS_HOSTED_RUN_PAGE ? null : item.appUrl;
  if (!IS_HOSTED_RUN_PAGE) {
    try {
      project = new URL(item.appUrl).host;
    } catch {
      // Keep the raw URL.
    }
  }
  return {
    title: item.name,
    project,
    reportOnly: detail?.record.config.mode === "report-only",
    simulated: false,
    idleMessage: idleMessageFor({ item, detail, phase, mapping }),
    boot: phase === "preparing" ? bootState({ detail }) : undefined,
    checks,
    preview: detail?.preview ?? undefined,
  };
}

interface StallParams {
  steps: StepLogEntry[];
  startMs: number;
  untilMs: number;
}

/** True when the view position is the live edge, nothing was logged for STALL_MS and the run has no end marker. */
function isStalled({ steps, startMs, untilMs }: StallParams): boolean {
  let lastMs = startMs;
  for (const entry of steps) {
    const at = timeOf(entry);
    if (at > untilMs) return false;
    lastMs = Math.max(lastMs, at);
  }
  return untilMs - lastMs > STALL_MS;
}

export function buildLiveRun(input: LiveRunInput): LiveRunSnapshot {
  const { item, detail, steps, untilMs } = input;
  const startMs = Date.parse(item.startedAt);
  const toDemo = (ms: number) => Math.max(0, (ms - startMs) / 1000 / RUN_SECONDS_PER_DEMO_SECOND);
  const endMs = endOfRunMs({ item, detail });
  const finished = endMs !== null && untilMs >= endMs;
  const stalled = !finished && endMs === null && isStalled({ steps, startMs, untilMs });
  const rows = indexRows(detail);
  const testingOver = !TESTING_PHASES.has(item.phase);
  const traces = groupExecutions({ steps, untilMs });
  const spans = executionSpans({ steps });
  const lastStepByKey = new Map(spans.map((span) => [span.key, span.lastMs]));
  const traceByKey = new Map(traces.map((trace) => [trace.key, trace]));
  const phase = phaseAt({ steps, untilMs, phase: item.phase });
  const mapping = mappingAt({ runId: item.runId, steps, untilMs });

  const findingResults: BuiltFinding[] = [];
  const seenFindingIds = new Set<string>();
  for (const row of rows.values()) {
    if (row.status !== "FAIL") continue;
    const built = buildFinding({ input, trace: traceByKey.get(row.scenarioKey), row, startMs, allSteps: steps });
    if (!built || seenFindingIds.has(built.finding.id)) continue;
    seenFindingIds.add(built.finding.id);
    findingResults.push(built);
  }
  findingResults.sort((a, b) => (a.stageMs[0] ?? 0) - (b.stageMs[0] ?? 0));
  const findings = findingResults.map((built) => built.finding);
  const foundAtByKey = new Map(findings.map((finding) => [finding.agentId, finding.stages[0] ?? 0]));

  const runtimes: AgentRuntime[] = [];
  const agents: Agent[] = [];
  const log: RunEvent[] = [];
  for (const trace of traces) {
    const last = trace.steps[trace.steps.length - 1];
    if (!last) continue;
    // A finished run is replayed by time: an execution is done once the position passes its last logged step.
    const done = endMs !== null ? finished || untilMs >= (lastStepByKey.get(trace.key) ?? 0) : rows.has(trace.key) || testingOver || stalled;
    const agent = buildAgent({ runId: item.runId, trace, done, foundAtDemo: foundAtByKey.get(trace.key) ?? null, startMs, untilMs });
    agents.push(agent);
    const shot = latestScreenshot({ runId: item.runId, steps: trace.steps });
    const frame: Frame = shot
      ? {
          kind: "screenshot",
          url: shot.viewportUrl,
          width: shot.entry.viewport.width,
          height: shot.entry.viewport.height,
          clickPoint: shot.entry.clickPoint,
          clicking: CLICK_ACTIONS.has(shot.entry.actionKind),
          stepLabel: instructionOf(shot.entry),
          fullPageUrl: shot.fullPageUrl,
        }
      : { kind: "simulated" };
    runtimes.push({ agentId: trace.key, phase: done ? "done" : "running", stepIndex: trace.steps.length - 1, action: actionLabel(last), frame, healed: healedCount(trace.steps) });
    log.push({ type: "agent_provisioning", at: agent.start, agentId: trace.key }, { type: "agent_started", at: agent.start, agentId: trace.key });
    trace.steps.forEach((entry, stepIndex) =>
      log.push({ type: "agent_step", at: toDemo(timeOf(entry)), agentId: trace.key, stepIndex, action: actionLabel(entry), frame: { kind: "simulated" } }),
    );
    if (done) log.push({ type: "agent_finished", at: toDemo(timeOf(last)), agentId: trace.key });
  }

  // Planned executions that have not logged a step yet show as queued tiles, so the grid is full from the moment the plan exists.
  const planned = detail?.plannedExecutions ?? [];
  if (!finished && !testingOver) {
    const startedKeys = new Set(traces.map((trace) => trace.key));
    for (const execution of planned) {
      if (startedKeys.has(execution.executionKey)) continue;
      const queued = queuedAgent({ execution, time: toDemo(untilMs) });
      agents.push(queued);
      runtimes.push({ agentId: queued.id, phase: "provisioning", stepIndex: -1, action: QUEUED_ACTION, frame: { kind: "simulated" } });
    }
  }
  if (planned.length > 0) {
    // Plan order keeps every tile in its grid cell when it goes from queued to live.
    const planIndex = new Map(planned.map((execution, index) => [execution.executionKey, index]));
    const rank = (id: string) => planIndex.get(id) ?? planned.length;
    agents.sort((a, b) => rank(a.id) - rank(b.id));
    runtimes.sort((a, b) => rank(a.agentId) - rank(b.agentId));
  }

  const knownAgentIds = new Set(agents.map((agent) => agent.id));
  for (const finding of findings) {
    if (!knownAgentIds.has(finding.agentId)) agents.push(placeholderAgent({ finding, startMs, untilMs }));
  }

  const findingRuntimes: FindingRuntime[] = findingResults.map((built) => ({
    findingId: built.finding.id,
    stage: built.finding.stages.length - 1,
    stageTimes: built.finding.stages,
  }));
  for (const finding of findings) {
    finding.stages.forEach((at, stage) => log.push({ type: "finding_stage", at, findingId: finding.id, stage }));
  }
  if (finished) log.push({ type: "run_finished", at: toDemo(untilMs) });

  const newestFirst = log
    .map((event, index) => ({ event, index }))
    .sort((a, b) => b.event.at - a.event.at || b.index - a.index)
    .slice(0, LOG_LIMIT)
    .map(({ event }) => event);

  const issues: IssueView[] = buildIssueViews({ runId: item.runId, detail, steps, untilMs });

  return {
    agents,
    findings,
    state: {
      meta: metaOf({ item, detail, phase, mapping, checks: checkSummaryFor({ detail, findingsCount: findings.length }) }),
      time: toDemo(untilMs),
      finished,
      stalled,
      concurrentBrowsers: concurrentBrowsers({
        detail,
        untilMs,
        finished,
        runningAgents: runtimes.filter((runtime) => runtime.phase === "running").length,
      }),
      agents: runtimes,
      findings: findingRuntimes,
      issues,
      // Map pages are stage tiles only while the run maps; testing replaces them with executions.
      mapping: phase === "mapping" ? { tiles: mapping.tiles, pagesFound: mapping.pagesFound } : undefined,
      log: newestFirst,
    },
  };
}
