import { createHash } from "node:crypto";
import type {
  BrowserProfile,
  CapacityBudgets,
  CapacityResult,
  CapacityTier,
  FixtureDeclaration,
  Machine,
  ProfileRef,
  TierMeasurement,
} from "@sentra/contracts";
import { NoBrowserSlotError } from "../browser/pool";
import type { BrowserPool } from "../browser/pool";
import type { SessionManager } from "../browser/session-manager";
import { findFreePort, startCommandProcess, substitutePort, waitForApp } from "./app-health";
import {
  admitNextTier,
  assembleCapacity,
  assembleTiers,
  collectMachine,
  evaluateTier,
  planTierSlots,
  readPinnedChromiumVersion,
} from "./capacity";
import { stopJournaledProcess } from "./resources";
import type { ResourceJournal } from "./resources";
import { readSwapUsedMiB, summarizeSamples, TreeSampler, sampleProcessTree } from "./telemetry";

const SAMPLE_INTERVAL_MS = 200;
/** All contexts of a tier stay open together this long so telemetry sees the concurrent state. */
const DWELL_MS = 750;
const MIN_SCREENSHOT_BYTES = 1_000;

/** Workload v1 is deliberately fixture-agnostic: navigate, assert, interact, capture. */
export const CALIBRATION_WORKLOAD = {
  id: "generic-navigate-interact-capture-v1",
  description:
    "Fresh fixture instance and fresh context per execution: load the app root (status < 400), assert visible text, click the first visible button (else first same-origin link), dwell 750 ms with every context of the tier open, capture a PNG screenshot (> 1000 bytes), close",
  perExecutionSteps: 4,
} as const;

/**
 * A live site is never mutated: no fixture instance, no click, no form input, no POST. Each execution opens
 * its own context against the target URL, asserts visible text, dwells, captures and closes.
 */
export const PUBLIC_READ_ONLY_WORKLOAD = {
  id: "public-read-only-load-capture-v1",
  description:
    "Fresh context per execution against a live read-only target: load the app URL (status < 400), assert visible body text, dwell 750 ms with every context of the tier open, capture a PNG screenshot (> 1000 bytes), close; no clicks, no form input, no writes",
  perExecutionSteps: 3,
} as const;

export function calibrationWorkloadHash(): string {
  return createHash("sha256").update(`${CALIBRATION_WORKLOAD.id}|${CALIBRATION_WORKLOAD.description}|${CALIBRATION_WORKLOAD.perExecutionSteps}`).digest("hex").slice(0, 16);
}

export function publicReadOnlyWorkloadHash(): string {
  return createHash("sha256").update(`${PUBLIC_READ_ONLY_WORKLOAD.id}|${PUBLIC_READ_ONLY_WORKLOAD.description}|${PUBLIC_READ_ONLY_WORKLOAD.perExecutionSteps}`).digest("hex").slice(0, 16);
}

/**
 * Where calibration executes. `fixture` starts one run-owned disposable instance per execution;
 * `public-read-only` opens every execution against the live target and never writes.
 */
export type CalibrationTarget =
  | {
      kind: "fixture";
      repoPath: string;
      startCommand: string;
      fixture: Extract<FixtureDeclaration, { declared: true }>;
    }
  | { kind: "public-read-only"; appUrl: string };

/** The two screens the auto-check plan uses; a read-only live calibration measures exactly their workload. */
export const PUBLIC_READ_ONLY_PROFILE_IDS: readonly string[] = ["desktop-baseline", "mobile-layout"];

/**
 * Profile mix for the public read-only calibration: the screens the plan will actually run, never an adverse
 * profile whose shaping would fail a tier for reasons the run itself will not repeat. One accepted screen is
 * used alone; when neither is accepted the caller's accepted list stays as it is.
 */
export function publicReadOnlyProfiles({ profiles }: { profiles: BrowserProfile[] }): BrowserProfile[] {
  const preferred = PUBLIC_READ_ONLY_PROFILE_IDS.flatMap((id) => profiles.filter((profile) => profile.id === id).slice(0, 1));
  return preferred.length > 0 ? preferred : profiles;
}

export interface CalibrationParams {
  runId: string;
  target: CalibrationTarget;
  requestedCeiling: number;
  requestedBrowserSlots: number;
  budgets: CapacityBudgets;
  /** Profiles that can run on this target (accepted by the profile assessment). */
  profiles: BrowserProfile[];
  pool: BrowserPool;
  sessions: SessionManager;
  journal: ResourceJournal;
  signal: AbortSignal;
  now: () => Date;
}

interface ExecutionOutcome {
  passed: boolean;
  timedOut: boolean;
  ms: number;
  detail: string | null;
  browserVersion: string | null;
  launchMode: Machine["launchMode"];
}

interface BrowserSeen {
  browserVersion: string | null;
  launchMode: Machine["launchMode"];
}

interface FixtureInstanceHandle {
  baseUrl: string;
  processId: string;
  instanceId: string;
  port: number;
}

type TierResult =
  | { kind: "measured"; tier: CapacityTier; browserVersion: string | null; launchMode: Machine["launchMode"] }
  | { kind: "infrastructure-failure"; reason: string };

function percentile50(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
}

async function startFixtureInstance({
  params,
  startCommand,
  repoPath,
  fixture,
  attemptId,
  startupTimeoutMs,
}: {
  params: CalibrationParams;
  startCommand: string;
  repoPath: string;
  fixture: Extract<FixtureDeclaration, { declared: true }>;
  attemptId: string;
  startupTimeoutMs: number;
}): Promise<{ ok: true; handle: FixtureInstanceHandle } | { ok: false; reason: string }> {
  const port = await findFreePort();
  const processId = `fixture-${attemptId}`;
  const instanceId = `fixture-instance-${attemptId}`;
  const stamp = params.now().toISOString();
  params.journal.reservePort({ port, processId: null });
  const started = startCommandProcess({ command: substitutePort({ command: startCommand, port }), cwd: repoPath, port });
  if (!started.started) {
    params.journal.releasePort({ port });
    return { ok: false, reason: started.reason };
  }
  params.journal.addProcess({
    process: {
      id: processId,
      pid: started.process.identity.pid,
      processGroupId: started.process.identity.processGroupId,
      startedAt: started.process.identity.startedAt,
      kind: "fixture",
      command: started.process.command,
    },
  });
  params.journal.attachPortProcess({ port, processId });
  params.journal.fixtureInstanceCreated({
    entry: { id: instanceId, attemptId, stateSeed: fixture.stateSeed, processId, port, createdAt: stamp, releasedAt: null },
  });
  const baseUrl = `http://127.0.0.1:${port}/`;
  const answered = await waitForApp({ url: baseUrl, timeoutMs: startupTimeoutMs, signal: params.signal, started: started.process });
  if (!answered.answered) {
    return { ok: false, reason: `${answered.detail}; last output:\n${started.process.tail.text()}` };
  }
  return { ok: true, handle: { baseUrl, processId, instanceId, port } };
}

async function releaseFixtureInstance({ params, handle }: { params: CalibrationParams; handle: FixtureInstanceHandle }): Promise<void> {
  await stopJournaledProcess({ journal: params.journal, processId: handle.processId });
  params.journal.fixtureInstanceReleased({ id: handle.instanceId, at: params.now().toISOString() });
  params.journal.releasePort({ port: handle.port });
}

interface WorkloadExecutionParams {
  params: CalibrationParams;
  profile: BrowserProfile;
  attemptId: string;
  baseUrl: string;
}

async function runWorkloadExecution({ params, profile, attemptId, baseUrl }: WorkloadExecutionParams): Promise<ExecutionOutcome> {
  const target = params.target;
  const started = Date.now();
  let sessionId: string | null = null;
  let seen: BrowserSeen = { browserVersion: null, launchMode: null };
  try {
    const session = await params.sessions.open({
      runId: params.runId,
      attemptId,
      executionKey: null,
      targetInstance: "dev",
      baseUrl,
      profile,
      ...(target.kind === "public-read-only"
        ? { fixture: { declared: false } as FixtureDeclaration, targetMode: "public" as const, allowWrites: false }
        : { fixture: target.fixture }),
    });
    sessionId = session.sessionId;
    seen = { browserVersion: session.label.browserVersion, launchMode: session.label.launchMode };
    const { page } = session;
    page.setDefaultTimeout(params.budgets.actionTimeoutMs);
    const response = await page.goto(baseUrl, { waitUntil: "load" });
    if (response === null || response.status() >= 400) {
      return { passed: false, timedOut: false, ms: Date.now() - started, detail: `load answered ${response?.status() ?? "no response"}`, ...seen };
    }
    const visibleTextLength = await page.evaluate(() => (document.body?.innerText ?? "").trim().length);
    if (visibleTextLength === 0) {
      return { passed: false, timedOut: false, ms: Date.now() - started, detail: "page has no visible text", ...seen };
    }
    // A live target is read-only: the interaction half of the fixture workload never runs there.
    if (target.kind === "fixture") {
      const button = page.locator("button:visible").first();
      const clickTarget = (await button.count()) > 0 ? button : page.locator('a[href^="/"]:visible').first();
      if ((await clickTarget.count()) > 0) {
        await clickTarget.click();
        await page.waitForLoadState("domcontentloaded");
      }
    }
    await page.waitForTimeout(DWELL_MS);
    const png = await page.screenshot({ type: "png" });
    if (png.byteLength <= MIN_SCREENSHOT_BYTES) {
      return { passed: false, timedOut: false, ms: Date.now() - started, detail: `screenshot only ${png.byteLength} bytes`, ...seen };
    }
    return { passed: true, timedOut: false, ms: Date.now() - started, detail: null, ...seen };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return {
      passed: false,
      timedOut,
      ms: Date.now() - started,
      detail: error instanceof NoBrowserSlotError ? error.message : error instanceof Error ? error.message : String(error),
      ...seen,
    };
  } finally {
    if (sessionId !== null) {
      await params.sessions.close(sessionId).catch(() => undefined);
    }
  }
}

async function withStageDeadline<Result>({ promise, deadlineMs, onTimeout }: { promise: Promise<Result>; deadlineMs: number; onTimeout: Result }): Promise<Result> {
  let timer: NodeJS.Timeout | null = null;
  const deadline = new Promise<Result>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout), deadlineMs);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

async function measureTier({ params, slots }: { params: CalibrationParams; slots: number }): Promise<TierResult> {
  const mix = params.profiles;
  const assignments = Array.from({ length: slots }, (_, index) => ({ profile: mix[index % mix.length] as BrowserProfile, attemptId: `CAL-${slots}-${index + 1}` }));
  const target = params.target;
  const startupTimeoutMs = Math.min(params.budgets.stageDeadlineMs, 60_000);
  const started =
    target.kind === "fixture"
      ? await Promise.all(
          assignments.map(({ attemptId }) =>
            startFixtureInstance({ params, repoPath: target.repoPath, startCommand: target.startCommand, fixture: target.fixture, attemptId, startupTimeoutMs }),
          ),
        )
      : [];
  const handles = started.flatMap((result) => (result.ok ? [result.handle] : []));
  const startFailure = started.find((result) => !result.ok);
  if (startFailure !== undefined && !startFailure.ok) {
    await Promise.all(handles.map((handle) => releaseFixtureInstance({ params, handle })));
    return { kind: "infrastructure-failure", reason: `fixture instance failed to start: ${startFailure.reason}` };
  }

  params.pool.setSlotLimit(slots);
  params.pool.resetPeaks();
  const swapBefore = await readSwapUsedMiB();
  const baseline = await sampleProcessTree({ rootPid: process.pid });
  const sampler = new TreeSampler(process.pid, SAMPLE_INTERVAL_MS);
  sampler.start();
  const wallStart = Date.now();
  const outcomes = await Promise.all(
    assignments.map(({ profile, attemptId }, index) => {
      const baseUrl = target.kind === "public-read-only" ? target.appUrl : handles[index]?.baseUrl;
      const timedOut: ExecutionOutcome = { passed: false, timedOut: true, ms: params.budgets.stageDeadlineMs, detail: "stage deadline", browserVersion: null, launchMode: null };
      if (baseUrl === undefined) {
        return Promise.resolve<ExecutionOutcome>({ passed: false, timedOut: false, ms: 0, detail: "no fixture instance", browserVersion: null, launchMode: null });
      }
      return withStageDeadline({
        promise: runWorkloadExecution({ params, profile, attemptId, baseUrl }),
        deadlineMs: params.budgets.stageDeadlineMs,
        onTimeout: timedOut,
      });
    }),
  );
  const wallMs = Date.now() - wallStart;
  const samples = await sampler.stop();
  const swapAfter = await readSwapUsedMiB();
  const stats = params.pool.stats();
  await params.sessions.closeAll();
  await Promise.all(handles.map((handle) => releaseFixtureInstance({ params, handle })));

  const summary = summarizeSamples({ baseline, samples, wallMs });
  const passed = outcomes.filter((outcome) => outcome.passed).length;
  const measured: TierMeasurement = {
    mix: [...new Set(assignments.map(({ profile }) => profile.id))],
    wallMs,
    executions: slots,
    passed,
    failed: slots - passed,
    timeouts: outcomes.filter((outcome) => outcome.timedOut).length,
    peakProcesses: summary.peakBrowserProcesses,
    peakContexts: stats.peakContexts,
    peakPages: stats.peakPages,
    idleRssMiB: summary.idleRssMiB,
    peakRssSumMiB: summary.peakRssSumMiB,
    cpuSecondsTotal: summary.cpuSecondsTotal,
    meanCpuPercent: summary.meanCpuPercent,
    peakIntervalCpuPercent: summary.peakIntervalCpuPercent,
    execMsP50: percentile50(outcomes.map((outcome) => outcome.ms)),
    execMsMax: Math.max(...outcomes.map((outcome) => outcome.ms)),
    throughputPerSecond: passed / Math.max(wallMs / 1000, 0.001),
    swapUsedMiBBefore: swapBefore,
    swapUsedMiBAfter: swapAfter,
    sampleCount: summary.sampleCount,
  };
  const verdict = evaluateTier({ measured, slots, budgets: params.budgets });
  const firstFailureDetail = outcomes.find((outcome) => outcome.detail !== null)?.detail ?? null;
  const tier: CapacityTier =
    verdict.status === "validated"
      ? { status: "validated", slots, measured }
      : { status: "failed", slots, measured, reason: firstFailureDetail === null ? verdict.reason : `${verdict.reason}; first error: ${firstFailureDetail}` };
  const seenBrowser = outcomes.find((outcome) => outcome.browserVersion !== null);
  return { kind: "measured", tier, browserVersion: seenBrowser?.browserVersion ?? null, launchMode: seenBrowser?.launchMode ?? null };
}

/**
 * Controlled ramp on one target. `fixture` mode runs each tier on its own disposable instances; the live
 * `public-read-only` mode opens every execution against the run's app URL and writes nothing. Each tier runs
 * `slots` simultaneous executions in a fresh context. A tier is validated only by measurement within the
 * budgets frozen in the request; a failed tier or an admission refusal stops the ramp and every later tier
 * stays untested. Requesting a ceiling never validates it.
 */
export async function runCalibration(params: CalibrationParams): Promise<CapacityResult> {
  const planned = planTierSlots({ requestedCeiling: params.requestedCeiling });
  const measuredTiers: CapacityTier[] = [];
  let stoppedReason: string | null = null;
  let seenVersion: string | null = null;
  let seenLaunchMode: Machine["launchMode"] = null;
  for (const slots of planned) {
    if (params.signal.aborted) {
      stoppedReason = "run stopped before this tier";
      break;
    }
    const validated = measuredTiers.flatMap((tier) => (tier.status === "validated" ? [{ slots: tier.slots, measured: tier.measured }] : []));
    const admission = admitNextTier({ validated, nextSlots: slots, budgets: params.budgets });
    if (!admission.admit) {
      stoppedReason = admission.reason;
      break;
    }
    const result = await measureTier({ params, slots });
    if (result.kind === "infrastructure-failure") {
      stoppedReason = result.reason;
      break;
    }
    measuredTiers.push(result.tier);
    seenVersion = seenVersion ?? result.browserVersion;
    seenLaunchMode = seenLaunchMode ?? result.launchMode;
    if (result.tier.status === "failed") {
      stoppedReason = `tier ${slots} failed: ${result.tier.reason}`;
      break;
    }
  }
  const profileMix: ProfileRef[] = params.profiles.map((profile) => ({ id: profile.id, revision: profile.revision, resolvedHash: profile.resolvedHash }));
  const machine = collectMachine({ engineVersion: seenVersion ?? readPinnedChromiumVersion(), launchMode: seenLaunchMode });
  const highestMeasured = Math.max(1, ...measuredTiers.map((tier) => tier.slots));
  const swapSupported = measuredTiers.every((tier) => tier.status === "untested" || tier.measured.swapUsedMiBBefore !== null);
  const workload: CapacityResult["workload"] =
    params.target.kind === "public-read-only"
      ? {
          id: PUBLIC_READ_ONLY_WORKLOAD.id,
          hash: publicReadOnlyWorkloadHash(),
          description: PUBLIC_READ_ONLY_WORKLOAD.description,
          fixtureId: "public-read-only",
          perExecutionSteps: PUBLIC_READ_ONLY_WORKLOAD.perExecutionSteps,
        }
      : {
          id: CALIBRATION_WORKLOAD.id,
          hash: calibrationWorkloadHash(),
          description: CALIBRATION_WORKLOAD.description,
          fixtureId: params.target.fixture.fixtureId,
          perExecutionSteps: CALIBRATION_WORKLOAD.perExecutionSteps,
        };
  return assembleCapacity({
    runId: params.runId,
    requestedCeiling: params.requestedCeiling,
    requestedBrowserSlots: params.requestedBrowserSlots,
    tiers: assembleTiers({ planned, measuredTiers, stoppedReason }),
    machine,
    profileMix,
    workload,
    topology: { browserProcesses: 1, contextsPerBrowser: highestMeasured, pagesPerContext: 1 },
    budgets: params.budgets,
    unsupportedTelemetry: [
      { field: "per-context-memory", reason: "Chromium does not expose per-context memory through this runner" },
      { field: "gpu-memory", reason: "not exposed" },
      { field: "host-cpu-percent", reason: "CPU is measured over the runner's process tree only" },
      ...(swapSupported ? [] : [{ field: "swap", reason: "swap usage not readable on this platform" }]),
    ],
    now: params.now(),
  });
}
