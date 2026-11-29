import { appendFileSync, existsSync } from "node:fs";
import { request as newRequestContext } from "playwright";
import type { APIRequestContext } from "playwright";
import { NO_GIT_COMMIT, NO_GIT_STATUS, CapacityResultSchema, RunConfigSchema, RunRecordSchema } from "@sentra/contracts";
import type {
  ActiveRunPhase,
  BrowserProfile,
  CapacityBudgets,
  CapacityResult,
  FixtureDeclaration,
  PortBinding,
  ProfileRef,
  RunConfig,
  RunRecord,
  RunnerCommand,
  RunnerRequest,
  RunnerResponse,
  SourceDriftObservation,
  SourceFingerprint,
  TargetMode,
  TerminalState,
} from "@sentra/contracts";
import { resolveLaunchMode } from "../browser/local-browser";
import type { BrowserPool, PoolHooks } from "../browser/pool";
import type { ExecutionSession } from "../browser/execution-session";
import type { SessionHooks, SessionManager } from "../browser/session-manager";
import { canonicalPathSync, samePath } from "../instances/fs-paths";
import { findFreePort, probeApp, startCommandProcess, substitutePort, waitForApp } from "./app-health";
import { calibrationWorkloadHash, publicReadOnlyProfiles, publicReadOnlyWorkloadHash, runCalibration } from "./calibration";
import type { CalibrationTarget } from "./calibration";
import { capacityCacheKey, findCachedCapacity, reuseCapacityForRun, storeCachedCapacity } from "./capacity-cache";
import {
  collectMachine,
  computeCapacityFingerprint,
  createUncalibratedCapacity,
  effectiveSlotsFor,
  readPinnedChromiumVersion,
  validatedTierSlots,
  writeCapacityFile,
} from "./capacity";
import { locateRunOnDisk } from "./locate-on-disk";
import { LINK_CHECK_TIMEOUT_MS, createLinkChecker } from "./link-checker";
import type { LinkChecker } from "./link-checker";
import { RunLimitsController } from "./limits";
import { breakStaleLock, currentOwner, heartbeatLock, judgeLock, LOCK_HEARTBEAT_INTERVAL_MS, releaseLock, tryAcquireLock } from "./lock";
import type { LockOwner } from "./lock";
import { failure, success } from "./outcome";
import type { Failure, Outcome } from "./outcome";
import { REPO_RUN_IN_PROGRESS_MESSAGE, resolveRunProfiles, usesPortPlaceholder, validateInitRequest } from "./preflight";
import type { ProfileEntry, ProfilesDocument, RunInitRequest, ValidatedInit } from "./preflight";
import { ownedGroupId } from "./platform";
import { descendantsOf, readProcessIdentity, readProcessTableSync } from "./process-identity";
import { recoverRepo } from "./recovery";
import { ensureSentraExcluded, readGitStatus, readHeadSha, resolveRepo } from "./repo";
import { cleanupOwnedResources, engineProcessId, ResourceJournal, stopJournaledProcess, systemProcessControl } from "./resources";
import type { CleanupReport, ProcessControl, WorktreeRemover } from "./resources";
import { sentraTreeWorktreeRemover } from "./resources";
import { createRunFolderTree, readJsonFile, runIdFor, runPathsFor, writeJsonAtomic } from "./run-folder";
import type { RunPaths } from "./run-folder";
import { SchedulerError, SlotScheduler } from "./scheduler";
import type { AdmissionEvent, SlotLease, SlotWorkClass } from "./scheduler";
import { computeSourceFingerprint, observeSourceDrift } from "./source-fingerprint";
import type { SourceManifest } from "./source-fingerprint";
import { sampleProcessTree } from "./telemetry";

type RequestFor<Command extends RunnerCommand> = Extract<RunnerRequest, { command: Command }>;
type ResultFor<Command extends RunnerCommand> = Extract<RunnerResponse, { command: Command; ok: true }>["result"];

const TERMINAL_PHASES: readonly string[] = ["finished", "failed", "cancelled", "timed-out"];
const PRESSURE_POLL_MS = 2_000;
const BROWSER_COMMAND = /headless_shell|chrom/i;

export interface RunManagerParams {
  pool: BrowserPool;
  sessions: SessionManager;
  now?: () => Date;
  control?: ProcessControl;
  worktrees?: WorktreeRemover;
  heartbeatIntervalMs?: number;
  /** Repos searched on disk for runs this daemon did not end (restart). Defaults to the daemon's cwd. */
  searchRepoPaths?: readonly string[];
}

/** Where a run lives, kept for the daemon's lifetime so later commands (report, metrics) can find it. */
export interface RunLocation {
  runId: string;
  repoPath: string;
  paths: RunPaths;
}

/** Live handles for in-daemon consumers (P4 executor, P7 harness, P8 instances). */
export interface ActiveRunView {
  config: RunConfig;
  paths: RunPaths;
  scheduler: SlotScheduler;
  limits: RunLimitsController;
  journal: ResourceJournal;
  /** One checker per run: every same-origin link is requested at most once, however many pages carry it. */
  linkChecker: LinkChecker;
}

interface ActiveRun {
  runId: string;
  config: RunConfig | null;
  paths: RunPaths;
  owner: LockOwner;
  journal: ResourceJournal;
  limits: RunLimitsController;
  scheduler: SlotScheduler;
  profiles: ProfileEntry[];
  manifest: SourceManifest;
  capacity: CapacityResult;
  engineProcessIds: string[];
  sessionLeases: Map<string, SlotLease>;
  heartbeat: NodeJS.Timeout | null;
  deadlineTimer: NodeJS.Timeout | null;
  graceTimer: NodeJS.Timeout | null;
  pressureTimer: NodeJS.Timeout | null;
  finishing: Promise<CleanupReport> | null;
  stopping: Promise<void> | null;
  calibrating: boolean;
  developerOwnedApp: boolean;
}

/** A read-only crawl that temporarily needs more browser contexts than the checks do. */
export interface ReadOnlyCrawlTask<Result> {
  runId: string;
  /** Worker count to admit for the crawl; the scheduler and pool are raised to it and restored afterwards. */
  slots: number;
  task: () => Promise<Result>;
}

interface StartupInputs {
  validated: ValidatedInit;
  request: RunInitRequest;
  journal: ResourceJournal;
  paths: RunPaths;
  signal: AbortSignal;
}

type StartupResult = { ok: true; portBinding: PortBinding; developerOwnedApp: boolean } | { ok: false; code: string; reason: string };

/** What `session open` needs from the active run. Implemented by `RunManager`. */
export interface SessionRunAccess {
  prepareSession(params: {
    runId: string;
    profile: BrowserProfile;
    executionKey: string | null;
  }): Promise<Outcome<{ appUrl: string; fixture: FixtureDeclaration; targetMode: TargetMode; allowWrites: boolean; lease: SlotLease }>>;
  sessionOpened(params: { sessionId: string; lease: SlotLease }): void;
  sessionFailed(params: { lease: SlotLease }): void;
  sessionClosed(params: { sessionId: string }): void;
}

function plannedPhases({ mode }: { mode: RunConfig["mode"] }): ActiveRunPhase[] {
  const always: ActiveRunPhase[] = ["preparing", "mapping", "testing", "triage", "reproducing"];
  return mode === "fix" ? [...always, "fixing", "verifying", "reporting"] : [...always, "reporting"];
}

function isTerminal({ record }: { record: RunRecord }): boolean {
  return TERMINAL_PHASES.includes(record.state.phase);
}

interface RunRootParams {
  request: RunInitRequest;
  targetMode: TargetMode;
}

type RunRootResult = { ok: true; repoPath: string } | { ok: false; code: string; reason: string };

/**
 * A local run starts from a git repository, which owns the lock, the fingerprint and the worktree. A public
 * run starts no app and reads no source, so the folder only has to exist: no `.git` is expected.
 */
async function resolveRunRoot({ request, targetMode }: RunRootParams): Promise<RunRootResult> {
  if (targetMode === "public") {
    try {
      return { ok: true, repoPath: canonicalPathSync({ path: request.repoPath }) };
    } catch {
      return { ok: false, code: "repo-path-not-found", reason: `${request.repoPath} does not exist` };
    }
  }
  const resolved = await resolveRepo({ repoPath: request.repoPath });
  return resolved.ok ? resolved : { ok: false, code: "not-a-git-repo", reason: resolved.reason };
}

interface PublicSourceSnapshot {
  fingerprint: SourceFingerprint;
  manifest: SourceManifest;
}

/** A public run hashed no source: the sentinel says so instead of pretending the tree is clean. */
function publicSourceSnapshot(): PublicSourceSnapshot {
  return {
    fingerprint: { hash: NO_GIT_COMMIT, includesTracked: false, includesUntracked: false, exclusions: [".git", ".sentra"] },
    manifest: {},
  };
}

export class RunManager implements SessionRunAccess {
  private readonly pool: BrowserPool;
  private readonly sessions: SessionManager;
  private readonly now: () => Date;
  private readonly control: ProcessControl;
  private readonly worktrees: WorktreeRemover;
  private readonly heartbeatIntervalMs: number;
  private active: ActiveRun | null = null;
  private starting = false;
  private ownerCache: LockOwner | null = null;
  /** The run's own request context for link checks, opened on first use and disposed when the run ends. */
  private linkRequest: Promise<APIRequestContext> | null = null;
  private linkChecker: LinkChecker | null = null;
  private readonly ended = new Map<string, RunLocation>();
  private readonly searchRepoPaths: readonly string[];

  constructor({ pool, sessions, now = () => new Date(), control = systemProcessControl, worktrees = sentraTreeWorktreeRemover, heartbeatIntervalMs = LOCK_HEARTBEAT_INTERVAL_MS, searchRepoPaths = [process.cwd()] }: RunManagerParams) {
    this.searchRepoPaths = searchRepoPaths;
    this.pool = pool;
    this.sessions = sessions;
    this.now = now;
    this.control = control;
    this.worktrees = worktrees;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
  }

  // -------------------------------------------------------------------------
  // Queries for other modules
  // -------------------------------------------------------------------------

  activeRunId(): string | null {
    return this.active?.runId ?? null;
  }

  /** Location of the active run or of one this daemon ended; null for an unknown id. */
  locateRun({ runId }: { runId: string }): RunLocation | null {
    if (this.active?.runId === runId) {
      return { runId, repoPath: this.active.paths.repoPath, paths: this.active.paths };
    }
    const ended = this.ended.get(runId);
    if (ended !== undefined) {
      return ended;
    }
    const candidateRepoPaths = [...new Set([...this.searchRepoPaths, ...[...this.ended.values()].map((location) => location.repoPath)])];
    const found = locateRunOnDisk({ runId, repoPaths: candidateRepoPaths });
    return found === null ? null : { runId, repoPath: found.paths.repoPath, paths: found.paths };
  }

  /** Live handles of the active run; null when `runId` is not the active run or setup has not finished. */
  activeRunView({ runId }: { runId: string }): ActiveRunView | null {
    const active = this.active;
    if (active === null || active.runId !== runId || active.config === null) {
      return null;
    }
    return {
      config: active.config,
      paths: active.paths,
      scheduler: active.scheduler,
      limits: active.limits,
      journal: active.journal,
      linkChecker: this.linkCheckerForRun(),
    };
  }

  /**
   * The run's link checker. A browser context is closed with its execution, so the checks use one standalone
   * request context owned by the run: it is opened on the first check, reused for every page, and disposed when
   * the run finishes. Cookies of the sessions are deliberately not shared; a link is checked as an anonymous
   * same-origin `HEAD`/`GET`.
   */
  private linkCheckerForRun(): LinkChecker {
    this.linkRequest ??= newRequestContext.newContext({
      timeout: LINK_CHECK_TIMEOUT_MS,
      maxRedirects: 5,
      ignoreHTTPSErrors: false,
    });
    this.linkChecker ??= createLinkChecker({ request: this.linkRequest });
    return this.linkChecker;
  }

  private async disposeLinkRequest(): Promise<void> {
    const pending = this.linkRequest;
    this.linkRequest = null;
    this.linkChecker = null;
    if (pending !== null) {
      await pending.then((context) => context.dispose()).catch(() => undefined);
    }
  }

  /** Ask before starting testing, fixing or verification work. Refused after `run stop` or the deadline. */
  admitWork({ runId }: { runId: string }): Outcome<null> {
    const active = this.active;
    if (active === null || active.runId !== runId) {
      return failure({ code: "run-not-available", message: `run ${runId} is not the active run of this runner` });
    }
    const admission = active.limits.admitWork();
    if (!admission.admitted) {
      void this.enforceStop(active);
      return failure({ code: "run-stopping", message: `run ${runId} is ${admission.kind === "stop" ? "stopped" : "past its deadline"}: ${admission.reason}; no new work` });
    }
    return success(null);
  }

  /**
   * Raises admission to the crawl's worker count for the duration of a read-only map crawl and restores the
   * previous scheduler and pool limits in a finally. Mapping runs before any checks, so this never competes
   * with testing work; the raise does not leak into the phases that follow.
   */
  async withReadOnlyCrawlSlots<Result>({ runId, slots, task }: ReadOnlyCrawlTask<Result>): Promise<Result> {
    const active = this.requireActive({ runId });
    if (isFailure(active)) {
      throw new Error(active.error.message);
    }
    const crawlSlots = Math.max(1, Math.min(50, Math.floor(slots)));
    const previousSlots = active.scheduler.stats().effectiveSlots;
    const previousPoolLimit = this.pool.stats().slotLimit;
    active.scheduler.setEffectiveSlots({ slots: crawlSlots, reason: `map crawl admits ${crawlSlots} parallel worker(s)` });
    this.pool.setSlotLimit(crawlSlots);
    try {
      return await task();
    } finally {
      // Only undo our own raise. A limit lowered meanwhile (resource pressure) stays lowered.
      const schedulerNow = active.scheduler.stats().effectiveSlots;
      const poolNow = this.pool.stats().slotLimit;
      active.scheduler.setEffectiveSlots({
        slots: schedulerNow === crawlSlots ? previousSlots : Math.min(previousSlots, schedulerNow),
        reason: `map crawl ended; back to ${previousSlots} slot(s)`,
      });
      this.pool.setSlotLimit(poolNow === crawlSlots ? previousPoolLimit : Math.min(previousPoolLimit, poolNow));
    }
  }

  /** Observed source drift against the fingerprint recorded at init; persists it to `run.json`. */
  async checkSourceDrift({ runId }: { runId: string }): Promise<Outcome<SourceDriftObservation>> {
    const active = this.active;
    if (active === null || active.runId !== runId || active.config === null) {
      return failure({ code: "run-not-available", message: `run ${runId} is not the active run of this runner` });
    }
    if (active.config.commitSha === NO_GIT_COMMIT) {
      return failure({ code: "not-a-git-repo", message: "source drift needs a git repository; this public run records no source fingerprint" });
    }
    const observation = await observeSourceDrift({
      repoPath: active.paths.repoPath,
      expected: active.config.sourceFingerprint,
      expectedManifest: active.manifest,
      now: this.now(),
    });
    this.updateRecord({ paths: active.paths, mutate: (record) => ({ ...record, sourceDrift: observation }) });
    return success(observation);
  }

  // -------------------------------------------------------------------------
  // Hooks the daemon wires into the pool and the session manager
  // -------------------------------------------------------------------------

  readonly poolHooks: PoolHooks = {
    onEngineStarted: ({ engine }) => {
      const active = this.active;
      if (active === null) {
        return;
      }
      // Playwright exposes no browser PID, so the engine is found as the browser-family child of this runner.
      try {
        const rows = descendantsOf({ rows: readProcessTableSync(), rootPid: process.pid }).filter((row) => row.parentPid === process.pid && BROWSER_COMMAND.test(row.command));
        for (const row of rows) {
          const identity = readProcessIdentity({ pid: row.pid });
          if (identity === null) {
            continue;
          }
          const id = engineProcessId({ engine, pid: row.pid });
          active.journal.addProcess({
            process: { id, pid: row.pid, processGroupId: ownedGroupId({ pid: row.pid, processGroupId: identity.processGroupId }), startedAt: identity.startedAt, kind: "engine", command: row.command.slice(0, 500) },
          });
          active.engineProcessIds.push(id);
        }
      } catch {
        // Journaling the engine is best effort; a missing entry only means recovery cannot name it.
      }
    },
    onContextOpened: ({ contextId, engine, attemptId, openedAt }) => {
      this.active?.journal.contextOpened({
        entry: { id: contextId, engine, processId: this.active.engineProcessIds[0] ?? null, attemptId, pageCount: 1, openedAt, closedAt: null },
      });
    },
    onContextClosed: ({ contextId, closedAt }) => {
      this.active?.journal.contextClosed({ id: contextId, at: closedAt });
    },
    onEngineStopped: () => {
      const active = this.active;
      if (active === null) {
        return;
      }
      for (const id of active.engineProcessIds.splice(0)) {
        active.journal.removeProcess({ id });
      }
    },
  };

  readonly sessionHooks: SessionHooks = {
    opened: (session) => this.journalConditionControls({ session }),
    closed: ({ session }) => {
      const active = this.active;
      if (active !== null && session.runId === active.runId) {
        active.journal.conditionControlsReset({ attemptId: session.attemptId, at: this.now().toISOString() });
      }
    },
  };

  private journalConditionControls({ session }: { session: ExecutionSession }): void {
    const active = this.active;
    if (active === null || session.runId !== active.runId) {
      return;
    }
    const { profile } = session;
    const stamp = this.now().toISOString();
    const kinds: Array<"network" | "api" | "cpu" | "timer"> = [];
    if (profile.network.mode !== "normal") {
      kinds.push("network");
    }
    if (profile.apiRules.length > 0) {
      kinds.push("api");
    }
    if (profile.cpuSlowdownRate !== null) {
      kinds.push("cpu");
    }
    if (profile.network.mode === "scheduled-offline" || profile.user.kind !== "normal") {
      kinds.push("timer");
    }
    for (const kind of kinds) {
      active.journal.conditionControlCreated({ entry: { id: `${session.attemptId}-${kind}`, kind, attemptId: session.attemptId, createdAt: stamp, resetAt: null } });
    }
  }

  // -------------------------------------------------------------------------
  // run init
  // -------------------------------------------------------------------------

  async init(request: RunInitRequest): Promise<Outcome<ResultFor<"run init">>> {
    const validated = validateInitRequest({ request });
    if (!validated.ok) {
      return validated;
    }
    const resolved = await resolveRunRoot({ request, targetMode: validated.value.targetMode });
    if (!resolved.ok) {
      return failure({ code: resolved.code, message: resolved.reason });
    }
    if (this.active !== null || this.starting) {
      const sameRepo = this.active !== null && samePath({ left: this.active.paths.repoPath, right: resolved.repoPath });
      return failure({
        code: "run-in-progress",
        message: sameRepo ? REPO_RUN_IN_PROGRESS_MESSAGE : `this runner already executes run ${this.active?.runId ?? "(starting)"}; one active run per runner`,
      });
    }
    this.starting = true;
    try {
      return await this.initLocked({ request, validated: validated.value, repoPath: resolved.repoPath });
    } finally {
      this.starting = false;
    }
  }

  private ownerIdentity(): LockOwner {
    this.ownerCache ??= currentOwner();
    return this.ownerCache;
  }

  private pickRunId({ repoPath, name }: { repoPath: string; name: string }): string {
    const base = runIdFor({ name, date: this.now() });
    let candidate = base;
    for (let suffix = 2; existsSync(runPathsFor({ repoPath, runId: candidate }).runFolder); suffix += 1) {
      candidate = `${base}-${suffix}`;
    }
    return candidate;
  }

  private async initLocked({ request, validated, repoPath }: { request: RunInitRequest; validated: ValidatedInit; repoPath: string }): Promise<Outcome<ResultFor<"run init">>> {
    const owner = this.ownerIdentity();
    const startedAt = this.now();
    const runId = this.pickRunId({ repoPath, name: validated.name });

    // 1. Lock. A stale lock (dead owner) is recovered first; a live one refuses the run.
    let acquired = tryAcquireLock({ repoPath, runId, owner, now: startedAt });
    if (acquired.kind === "held") {
      const held = acquired.record;
      if (held === null) {
        return failure({ code: "lock-unreadable", message: "`.sentra/run.lock` exists but is not a valid lock record; inspect it by hand" });
      }
      const verdict = judgeLock({ record: held, now: startedAt, ownedByThisDaemon: false });
      if (verdict.status !== "stale") {
        return failure({ code: "run-in-progress", message: REPO_RUN_IN_PROGRESS_MESSAGE });
      }
      const recovered = await recoverRepo({ repoPath, runId: undefined, now: this.now, activeRunId: null, control: this.control, worktrees: this.worktrees });
      if (!recovered.ok) {
        return recovered;
      }
      const unclean = recovered.runs.flatMap((run) => run.retained);
      if (unclean.length > 0 || (!recovered.lockBroken && !breakStaleLock({ repoPath, judged: held }))) {
        return failure({
          code: "recovery-incomplete",
          message: `a previous run's owner died and its resources could not all be cleaned (${unclean.map((entry) => `${entry.id}: ${entry.reason}`).join("; ") || "lock still present"}); run \`run recover\``,
        });
      }
      acquired = tryAcquireLock({ repoPath, runId, owner, now: this.now() });
      if (acquired.kind === "held") {
        return failure({ code: "run-in-progress", message: REPO_RUN_IN_PROGRESS_MESSAGE });
      }
    }

    // 2.. everything after the lock must release it on failure.
    let journal: ResourceJournal | null = null;
    try {
      const publicTarget = validated.targetMode === "public";
      const gitStatus = publicTarget ? NO_GIT_STATUS : await readGitStatus({ repoPath });
      const commitSha = publicTarget ? NO_GIT_COMMIT : await readHeadSha({ repoPath });
      if (!publicTarget) {
        await ensureSentraExcluded({ repoPath });
      }
      const paths = runPathsFor({ repoPath, runId });
      createRunFolderTree({ paths });

      const resolvedProfiles = resolveRunProfiles({ fixture: validated.fixture, targetMode: validated.targetMode });
      const profilesDocument: ProfilesDocument = {
        runId,
        resolvedAt: startedAt.toISOString(),
        engines: validated.engines,
        fixture: validated.fixture,
        profiles: resolvedProfiles.entries,
      };
      writeJsonAtomic({ path: paths.profilesJson, value: profilesDocument });

      const { fingerprint, manifest } = publicTarget ? publicSourceSnapshot() : await computeSourceFingerprint({ repoPath });
      writeJsonAtomic({ path: paths.sourceManifestJson, value: manifest });

      journal = ResourceJournal.create({ path: paths.resourcesJson, runId, repoPath, owner, now: this.now });
      const machine = collectMachine({ engineVersion: readPinnedChromiumVersion(), launchMode: resolveLaunchMode({ headed: validated.headed }) });
      const capacity = createUncalibratedCapacity({
        runId,
        requestedCeiling: validated.requestedBrowserSlots,
        machine,
        profileMix: resolvedProfiles.refs,
        now: this.now(),
      });
      writeCapacityFile({ path: paths.capacityJson, capacity });

      const limits = new RunLimitsController({ limits: validated.limits, startedAtMs: startedAt.getTime(), now: () => this.now().getTime() });
      const buildConfig = (portBinding: PortBinding): RunConfig =>
        RunConfigSchema.parse({
          runId,
          name: validated.name,
          appUrl: validated.appUrl.toString(),
          repoPath,
          targetMode: validated.targetMode,
          allowWrites: validated.allowWrites,
          startCommand: request.startCommand,
          portBinding,
          engines: validated.engines,
          profiles: resolvedProfiles.refs,
          requestedBrowserSlots: validated.requestedBrowserSlots,
          capacityArtifact: { path: paths.capacityJson },
          fixture: validated.fixture,
          browserLocalState: { supported: true },
          scope: request.scope,
          mode: request.mode,
          agents: request.agents,
          commitSha,
          gitStatus,
          sourceFingerprint: fingerprint,
          startedAt: startedAt.toISOString(),
          executionDeadlineAt: new Date(limits.executionDeadlineMs()).toISOString(),
          limits: validated.limits,
          ...(validated.headed ? { headed: true } : {}),
          // Handed over by the CLI; the contract already enforces loopback-only. Absent means null.
          visionUrl: request.visionUrl ?? null,
          visionUnavailableReason: request.visionUnavailableReason ?? null,
          ...(validated.maxPages === undefined ? {} : { maxPages: validated.maxPages }),
          ...(validated.autoCheckProfiles === undefined ? {} : { autoCheckProfiles: validated.autoCheckProfiles }),
        });

      const scheduler = new SlotScheduler({ effectiveSlots: 1, now: this.now, onEvent: (event) => this.appendAdmissionEvent({ paths, event }) });
      const active: ActiveRun = {
        runId,
        config: null,
        paths,
        owner,
        journal,
        limits,
        scheduler,
        profiles: resolvedProfiles.entries,
        manifest,
        capacity,
        engineProcessIds: [],
        sessionLeases: new Map(),
        heartbeat: null,
        deadlineTimer: null,
        graceTimer: null,
        pressureTimer: null,
        finishing: null,
        stopping: null,
        calibrating: false,
        developerOwnedApp: false,
      };
      this.pool.setSlotLimit(1);
      this.pool.setHeaded(validated.headed);
      this.active = active;
      this.startTimers({ active });

      // run.json first (placeholder binding is known up front). A PORT-env binding cannot be written
      // until a startup check has proven it, so that run.json follows the check. A public target is
      // already running elsewhere: nothing is probed or started, and the binding is external.
      if (validated.targetMode === "public") {
        active.config = buildConfig({ kind: "external" });
        this.writeInitialRecord({ active, config: active.config });
      } else {
        const placeholder = usesPortPlaceholder({ command: request.startCommand });
        if (placeholder) {
          active.config = buildConfig({ kind: "placeholder" });
          this.writeInitialRecord({ active, config: active.config });
        }

        const startup = await this.prepareApp({ validated, request, journal, paths, signal: limits.signal });
        if (!startup.ok) {
          await this.abortInit({ active, reason: startup.reason });
          return failure({ code: startup.code, message: `${startup.reason}\nrun folder: ${paths.runFolder}` });
        }
        active.developerOwnedApp = startup.developerOwnedApp;
        if (!placeholder) {
          active.config = buildConfig(startup.portBinding);
          this.writeInitialRecord({ active, config: active.config });
        }
      }

      // Preparing state is updated after the health check.
      const record = this.updateRecord({ paths, mutate: (current) => ({ ...current, state: { phase: "preparing", enteredAt: this.now().toISOString() } }) });
      return success({ runFolder: paths.runFolder, record });
    } catch (error) {
      const reason = `run init failed: ${error instanceof Error ? error.message : String(error)}`;
      if (this.active !== null && this.active.runId === runId) {
        await this.abortInit({ active: this.active, reason });
      } else {
        if (journal !== null) {
          await cleanupOwnedResources({ journal, control: this.control, worktrees: this.worktrees, now: this.now });
        }
        releaseLock({ repoPath, runId, owner });
      }
      return failure({ code: "run-init-failed", message: reason });
    }
  }

  private writeInitialRecord({ active, config }: { active: ActiveRun; config: RunConfig }): void {
    const stamp = this.now().toISOString();
    const record = RunRecordSchema.parse({
      config,
      state: { phase: "preparing", enteredAt: stamp },
      completedPhases: [],
      sourceDrift: null,
      updatedAt: stamp,
    });
    writeJsonAtomic({ path: active.paths.runJson, value: record });
  }

  /**
   * Health check, then start if nobody answers. An app that already answers is developer-owned: never
   * started, stopped or reconfigured. A PORT-env start command is proven by actually starting it.
   */
  private async prepareApp({ validated, request, journal, paths, signal }: StartupInputs): Promise<StartupResult> {
    const timeoutMs = validated.limits.startupTimeoutMs;
    const url = validated.appUrl.toString();
    const placeholder = usesPortPlaceholder({ command: request.startCommand });
    const envBinding: PortBinding = { kind: "env", variable: "PORT", startupCheckPassed: true };
    const binding: PortBinding = placeholder ? { kind: "placeholder" } : envBinding;

    const probe = await probeApp({ url });
    if (probe.answered) {
      if (placeholder) {
        return { ok: true, portBinding: binding, developerOwnedApp: true };
      }
      // PORT support must be proven without touching the developer's server: start on a spare port.
      const spare = await findFreePort();
      const spareUrl = new URL(url);
      spareUrl.port = String(spare);
      const proof = await this.startAndWait({ command: request.startCommand, port: spare, url: spareUrl.toString(), journal, paths, timeoutMs, signal, label: "port-check" });
      await this.stopStarted({ journal, processId: proof.processId, port: spare });
      return proof.ok
        ? { ok: true, portBinding: binding, developerOwnedApp: true }
        : { ok: false, code: "port-env-unproven", reason: `PORT support could not be proven on a spare port (${proof.reason}); use a {port} placeholder` };
    }

    const started = await this.startAndWait({
      command: placeholder ? substitutePort({ command: request.startCommand, port: validated.port }) : request.startCommand,
      port: validated.port,
      url,
      journal,
      paths,
      timeoutMs,
      signal,
      label: "app",
    });
    return started.ok
      ? { ok: true, portBinding: binding, developerOwnedApp: false }
      : { ok: false, code: "app-start-failed", reason: `the app did not answer at ${url}: ${started.reason}\nlast ${started.tailLines} lines of start output:\n${started.tail}` };
  }

  private async startAndWait({
    command,
    port,
    url,
    journal,
    paths,
    timeoutMs,
    signal,
    label,
  }: {
    command: string;
    port: number;
    url: string;
    journal: ResourceJournal;
    paths: RunPaths;
    timeoutMs: number;
    signal: AbortSignal;
    label: string;
  }): Promise<{ ok: true; processId: string } | { ok: false; reason: string; tail: string; tailLines: number; processId: string }> {
    const processId = `${label}-${port}`;
    journal.reservePort({ port, processId: null });
    const started = startCommandProcess({ command, cwd: paths.repoPath, port });
    if (!started.started) {
      journal.releasePort({ port });
      return { ok: false, reason: started.reason, tail: "", tailLines: 0, processId };
    }
    journal.addProcess({
      process: {
        id: processId,
        pid: started.process.identity.pid,
        processGroupId: started.process.identity.processGroupId,
        startedAt: started.process.identity.startedAt,
        kind: label === "app" ? "app" : "other",
        command: started.process.command,
      },
    });
    journal.attachPortProcess({ port, processId });
    const result = await waitForApp({ url, timeoutMs, signal, started: started.process });
    if (result.answered) {
      return { ok: true, processId };
    }
    const tail = started.process.tail.text();
    return { ok: false, reason: result.detail, tail, tailLines: tail === "" ? 0 : tail.split("\n").length, processId };
  }

  private async stopStarted({ journal, processId, port }: { journal: ResourceJournal; processId: string; port: number }): Promise<void> {
    await stopJournaledProcess({ journal, processId, control: this.control });
    journal.releasePort({ port });
  }

  private async abortInit({ active, reason }: { active: ActiveRun; reason: string }): Promise<void> {
    if (existsSync(active.paths.runJson)) {
      const stamp = this.now().toISOString();
      this.updateRecord({
        paths: active.paths,
        mutate: (record) => (isTerminal({ record }) ? record : { ...record, state: { phase: "failed", endedAt: stamp, reason } }),
      });
    }
    await this.finishRun({ active });
  }

  // -------------------------------------------------------------------------
  // run phase / stop / end / recover
  // -------------------------------------------------------------------------

  async phase({ runId, phase }: { runId: string; phase: ActiveRunPhase }): Promise<Outcome<ResultFor<"run phase">>> {
    const active = this.requireActive({ runId });
    if (isFailure(active)) {
      return active;
    }
    await this.enforceStop(active);
    const record = this.readRecord({ paths: active.paths });
    if (isTerminal({ record })) {
      return failure({
        code: "run-stopped",
        message: `run ${runId} already ended as ${record.state.phase}; build the partial report, then \`run end\``,
      });
    }
    const planned = plannedPhases({ mode: record.config.mode });
    const target = planned.indexOf(phase);
    if (target === -1) {
      return failure({ code: "phase-not-planned", message: `phase ${phase} is not part of a ${record.config.mode} run` });
    }
    const current = record.state.phase as ActiveRunPhase;
    if (target <= planned.indexOf(current)) {
      return failure({ code: "invalid-phase-transition", message: `cannot move from ${current} to ${phase}; phases only move forward` });
    }
    const completedPhases = record.completedPhases.includes(current) ? record.completedPhases : [...record.completedPhases, current];
    const next = this.updateRecord({
      paths: active.paths,
      mutate: (stored) => ({ ...stored, state: { phase, enteredAt: this.now().toISOString() }, completedPhases }),
    });
    if (phase === "testing") {
      active.scheduler.armBaselineBarrier();
    } else if (current === "testing") {
      active.scheduler.completeBaseline();
    }
    return success({ record: next });
  }

  async stop({ runId, reason }: { runId: string; reason: string | undefined }): Promise<Outcome<ResultFor<"run stop">>> {
    const active = this.requireActive({ runId });
    if (isFailure(active)) {
      return active;
    }
    await this.stopWork({ active, kind: "stop", reason: reason ?? "stopped by `run stop`" });
    return success({ record: this.readRecord({ paths: active.paths }) });
  }

  async end({ runId, state, reason }: { runId: string; state: TerminalState; reason: string | undefined }): Promise<Outcome<ResultFor<"run end">>> {
    const active = this.active;
    if (active === null || active.runId !== runId) {
      const location = this.ended.get(runId);
      if (location === undefined) {
        return failure({ code: "run-not-found", message: `run ${runId} is not known to this runner; if its owner died use \`run recover\`` });
      }
      const record = this.readRecord({ paths: location.paths });
      return record.state.phase === state ? success({ record }) : failure({ code: "run-already-ended", message: `run ${runId} already ended as ${record.state.phase}` });
    }
    await this.enforceStop(active);
    const record = this.readRecord({ paths: active.paths });
    if (isTerminal({ record })) {
      if (state === "finished" && record.state.phase !== "finished") {
        return failure({ code: "run-stopped", message: `run ${runId} ended as ${record.state.phase}; it cannot finish` });
      }
    } else if (state === "finished") {
      const current = record.state.phase as ActiveRunPhase;
      const completed = record.completedPhases.includes(current) ? record.completedPhases : [...record.completedPhases, current];
      const missing = plannedPhases({ mode: record.config.mode }).filter((phase) => !completed.includes(phase));
      if (missing.length > 0) {
        return failure({ code: "phases-incomplete", message: `cannot finish: no recorded evidence for ${missing.join(", ")}; end as failed or cancelled instead` });
      }
      this.updateRecord({ paths: active.paths, mutate: (stored) => ({ ...stored, completedPhases: completed, state: { phase: "finished", endedAt: this.now().toISOString() } }) });
    } else {
      const stamp = this.now().toISOString();
      this.updateRecord({
        paths: active.paths,
        mutate: (stored) => ({ ...stored, state: { phase: state, endedAt: stamp, reason: reason ?? `ended as ${state}` } }),
      });
    }
    const report = await this.finishRun({ active });
    const final = this.readRecord({ paths: active.paths });
    if (report.retained.length > 0) {
      return failure({
        code: "cleanup-incomplete",
        message: `run ended as ${final.state.phase} but ${report.retained.length} owned resource(s) remain journaled in ${active.paths.resourcesJson}: ${report.retained.map((entry) => `${entry.id} (${entry.reason})`).join("; ")}; run \`run recover\``,
      });
    }
    return success({ record: final });
  }

  async recover({ repoPath, runId }: { repoPath: string; runId: string | undefined }): Promise<Outcome<ResultFor<"run recover">>> {
    const resolved = await resolveRepo({ repoPath });
    const canonical = resolved.ok ? resolved.repoPath : repoPath;
    const outcome = await recoverRepo({ repoPath: canonical, runId, now: this.now, activeRunId: this.active?.runId ?? null, control: this.control, worktrees: this.worktrees });
    if (!outcome.ok) {
      return outcome;
    }
    const retained = outcome.runs.flatMap((run) => run.retained.map((entry) => `${run.runId}/${entry.id}: ${entry.reason}`));
    if (retained.length > 0) {
      return failure({ code: "recovery-incomplete", message: `could not clean: ${retained.join("; ")}; they stay journaled` });
    }
    return success({
      recovered: outcome.recovered,
      cleanedResources: outcome.runs.flatMap((run) => run.cleaned),
      retainedWorktrees: outcome.runs.flatMap((run) => run.retainedWorktrees),
    });
  }

  /** Daemon shutdown with a run still active: cancel it and clean what it owns. */
  async abandonActiveRun({ reason }: { reason: string }): Promise<void> {
    const active = this.active;
    if (active === null) {
      return;
    }
    await this.stopWork({ active, kind: "stop", reason });
    await this.finishRun({ active });
  }

  // -------------------------------------------------------------------------
  // capacity calibrate
  // -------------------------------------------------------------------------

  async calibrate(request: RequestFor<"capacity calibrate">): Promise<Outcome<ResultFor<"capacity calibrate">>> {
    const active = this.requireActive({ runId: request.runId });
    if (isFailure(active)) {
      return active;
    }
    if (active.config === null) {
      return failure({ code: "run-not-available", message: "run setup has not finished" });
    }
    const config = active.config;
    const admission = this.admitWork({ runId: request.runId });
    if (!admission.ok) {
      return admission;
    }
    const record = this.readRecord({ paths: active.paths });
    if (record.state.phase !== "preparing" && record.state.phase !== "mapping") {
      return failure({ code: "calibration-phase", message: "capacity calibration runs before testing starts (preparing or mapping phase)" });
    }
    // `target` is absent in every old caller: absent means the declared disposable fixture.
    const calibrationTarget = request.target ?? "fixture";
    if (calibrationTarget === "public-read-only") {
      if (config.targetMode !== "public" || config.fixture.declared) {
        return failure({
          code: "calibration-target",
          message: "public-read-only calibration runs only on a public target with no declared disposable fixture",
        });
      }
    } else if (!config.fixture.declared || config.fixture.fixtureId !== request.fixtureId) {
      return failure({ code: "fixture-required", message: "capacity calibrate runs only on the run's declared disposable fixture (matching fixtureId)" });
    }
    if (this.sessions.count() > 0 || active.calibrating) {
      return failure({ code: "calibration-busy", message: "close all sessions first; calibration needs the machine to itself" });
    }
    const profiles = active.profiles.flatMap((entry) => (entry.assessment.status === "accepted" ? [entry.profile] : []));
    if (profiles.length === 0) {
      return failure({ code: "profile-unsupported", message: "no accepted profile can run on this target" });
    }
    // A read-only live calibration measures the two screens the plan runs, not an adverse profile whose
    // shaping would fail a tier for a reason the run itself never repeats.
    const calibrationProfiles = calibrationTarget === "public-read-only" ? publicReadOnlyProfiles({ profiles }) : profiles;
    const profileMix: ProfileRef[] = calibrationProfiles.map((profile) => ({ id: profile.id, revision: profile.revision, resolvedHash: profile.resolvedHash }));
    const workloadHash = calibrationTarget === "public-read-only" ? publicReadOnlyWorkloadHash() : calibrationWorkloadHash();
    const cacheKey = capacityCacheKey({
      headed: config.headed === true,
      requestedCeiling: request.requestedCeiling,
      fixtureId: calibrationTarget === "public-read-only" ? "public-read-only" : request.fixtureId,
      workloadHash,
      profileMix,
      budgets: request.budgets,
    });
    // The cache is consulted before any browser opens.
    const cached = request.recalibrate === true ? null : findCachedCapacity({ repoPath: config.repoPath, key: cacheKey, now: this.now() });
    active.calibrating = true;
    try {
      const target: CalibrationTarget =
        calibrationTarget === "public-read-only"
          ? { kind: "public-read-only", appUrl: config.appUrl }
          : {
              kind: "fixture",
              repoPath: config.repoPath,
              startCommand: config.startCommand,
              fixture: config.fixture as Extract<FixtureDeclaration, { declared: true }>,
            };
      const capacity =
        cached !== null
          ? reuseCapacityForRun({ cached, runId: config.runId, now: this.now() })
          : await active.scheduler.runExclusive(() =>
            runCalibration({
              runId: config.runId,
              target,
              requestedCeiling: request.requestedCeiling,
              requestedBrowserSlots: config.requestedBrowserSlots,
              budgets: request.budgets,
              profiles: calibrationProfiles,
              pool: this.pool,
              sessions: this.sessions,
              journal: active.journal,
              signal: active.limits.signal,
              now: this.now,
            }),
          );
      if (cached === null) {
        storeCachedCapacity({ repoPath: config.repoPath, key: cacheKey, capacity });
      }
      // A reused measurement keeps its tiers but states this run's admission: the cached artifact was
      // written for the run that measured it, which may have asked for fewer slots.
      const slots = this.currentEffectiveSlots({ capacity, config });
      const stated = capacity.effectiveSlots === slots ? capacity : CapacityResultSchema.parse({ ...capacity, effectiveSlots: slots });
      writeCapacityFile({ path: active.paths.capacityJson, capacity: stated });
      active.capacity = stated;
      const source = stated.reusedFrom === undefined ? "measured now" : `reused from run ${stated.reusedFrom.runId}, measured ${stated.reusedFrom.measuredAt}`;
      active.scheduler.setEffectiveSlots({ slots, reason: `capacity calibration validated ${stated.validatedSlots} slot(s) (${source})` });
      this.pool.setSlotLimit(slots);
      this.restartPressureMonitor({ active, budgets: request.budgets });
      return success({ capacity: stated });
    } catch (error) {
      this.pool.setSlotLimit(active.scheduler.stats().effectiveSlots);
      return failure({ code: "calibration-failed", message: error instanceof Error ? error.message : String(error) });
    } finally {
      active.calibrating = false;
    }
  }

  /** Admission limit from the stored capacity, re-fingerprinted against the machine as it is now. */
  private currentEffectiveSlots({ capacity, config }: { capacity: CapacityResult; config: RunConfig }): number {
    const machine = collectMachine({ engineVersion: capacity.machine.engineVersion, launchMode: capacity.machine.launchMode });
    const currentFingerprint = computeCapacityFingerprint({ machine, profileMix: capacity.profileMix, workloadHash: capacity.workload.hash });
    return effectiveSlotsFor({ capacity, currentFingerprint, requestedSlots: config.requestedBrowserSlots });
  }

  // -------------------------------------------------------------------------
  // session gate (used by `session open`)
  // -------------------------------------------------------------------------

  async prepareSession({
    runId,
    profile,
    executionKey,
  }: {
    runId: string;
    profile: BrowserProfile;
    executionKey: string | null;
  }): Promise<Outcome<{ appUrl: string; fixture: FixtureDeclaration; targetMode: TargetMode; allowWrites: boolean; lease: SlotLease }>> {
    const admission = this.admitWork({ runId });
    if (!admission.ok) {
      return admission;
    }
    const active = this.active;
    if (active === null || active.config === null) {
      return failure({ code: "run-not-available", message: `run ${runId} is still preparing` });
    }
    const workClass: SlotWorkClass = executionKey === null ? "general" : profile.id === "desktop-baseline" ? "baseline" : "adverse";
    try {
      const lease = await active.scheduler.acquire({ workClass, signal: active.limits.signal, waitTimeoutMs: active.config.limits.startupTimeoutMs });
      return success({
        appUrl: active.config.appUrl,
        fixture: active.config.fixture,
        targetMode: active.config.targetMode,
        allowWrites: active.config.allowWrites,
        lease,
      });
    } catch (error) {
      if (error instanceof SchedulerError) {
        const stopped = error.code === "cancelled" || error.code === "closed";
        return failure({ code: stopped ? "run-stopping" : "no-browser-slot", message: error.message });
      }
      throw error;
    }
  }

  sessionOpened({ sessionId, lease }: { sessionId: string; lease: SlotLease }): void {
    if (this.active === null) {
      lease.release();
      return;
    }
    this.active.sessionLeases.set(sessionId, lease);
  }

  sessionFailed({ lease }: { lease: SlotLease }): void {
    lease.release();
  }

  sessionClosed({ sessionId }: { sessionId: string }): void {
    const lease = this.active?.sessionLeases.get(sessionId);
    if (lease !== undefined) {
      lease.release();
      this.active?.sessionLeases.delete(sessionId);
    }
  }

  // -------------------------------------------------------------------------
  // Internals: timers, stop, finish, record IO
  // -------------------------------------------------------------------------

  private requireActive({ runId }: { runId: string }): ActiveRun | Failure {
    const active = this.active;
    if (active === null || active.runId !== runId) {
      return failure({ code: "run-not-available", message: `run ${runId} is not the active run of this runner` });
    }
    return active;
  }

  private startTimers({ active }: { active: ActiveRun }): void {
    active.heartbeat = setInterval(() => {
      heartbeatLock({ repoPath: active.paths.repoPath, runId: active.runId, owner: active.owner, now: this.now() });
      active.journal.heartbeat();
    }, this.heartbeatIntervalMs);
    active.heartbeat.unref();
    active.deadlineTimer = setTimeout(() => {
      void this.enforceStop(active);
    }, active.limits.msUntilExecutionDeadline() + 5);
    active.deadlineTimer.unref();
  }

  /** Turns an expired deadline or a recorded stop into the terminal state and cancels work. */
  private async enforceStop(active: ActiveRun): Promise<void> {
    const stop = active.limits.currentStop();
    if (stop !== null) {
      await this.stopWork({ active, kind: stop.kind, reason: stop.reason });
    }
  }

  private stopWork({ active, kind, reason }: { active: ActiveRun; kind: "stop" | "deadline"; reason: string }): Promise<void> {
    active.stopping ??= (async () => {
      active.limits.requestStop({ kind, reason });
      active.scheduler.close({ reason });
      if (active.deadlineTimer !== null) {
        clearTimeout(active.deadlineTimer);
        active.deadlineTimer = null;
      }
      this.stopPressureMonitor({ active });
      await this.closeSessions({ active });
      if (existsSync(active.paths.runJson)) {
        const stamp = this.now().toISOString();
        const stopped = active.limits.currentStop();
        const cause = stopped ?? { kind, reason };
        this.updateRecord({
          paths: active.paths,
          mutate: (record) =>
            isTerminal({ record })
              ? record
              : { ...record, state: { phase: cause.kind === "stop" ? "cancelled" : "timed-out", endedAt: stamp, reason: cause.reason } },
        });
      }
      // The same cleanup path runs by itself if nobody ends the run within the grace.
      active.graceTimer = setTimeout(() => {
        void this.finishRun({ active });
      }, active.limits.limits.cleanupGraceMs);
      active.graceTimer.unref();
    })();
    return active.stopping;
  }

  private async closeSessions({ active }: { active: ActiveRun }): Promise<void> {
    await this.sessions.closeAll();
    for (const lease of active.sessionLeases.values()) {
      lease.release();
    }
    active.sessionLeases.clear();
  }

  /** Idempotent: stops owned resources, releases the lock, forgets the active run. */
  private finishRun({ active }: { active: ActiveRun }): Promise<CleanupReport> {
    active.finishing ??= (async () => {
      for (const timer of [active.deadlineTimer, active.graceTimer, active.pressureTimer]) {
        if (timer !== null) {
          clearTimeout(timer);
          clearInterval(timer);
        }
      }
      active.limits.requestStop({ kind: "stop", reason: "run ended" });
      active.scheduler.close({ reason: "run ended" });
      await this.closeSessions({ active });
      await this.pool.shutdown().catch(() => undefined);
      await this.disposeLinkRequest();
      const report = await cleanupOwnedResources({ journal: active.journal, control: this.control, worktrees: this.worktrees, now: this.now });
      if (active.heartbeat !== null) {
        clearInterval(active.heartbeat);
      }
      releaseLock({ repoPath: active.paths.repoPath, runId: active.runId, owner: active.owner });
      this.ended.set(active.runId, { runId: active.runId, repoPath: active.paths.repoPath, paths: active.paths });
      if (this.active === active) {
        this.active = null;
      }
      this.pool.setSlotLimit(1);
      this.pool.setHeaded(false);
      return report;
    })();
    return active.finishing;
  }

  private restartPressureMonitor({ active, budgets }: { active: ActiveRun; budgets: CapacityBudgets }): void {
    this.stopPressureMonitor({ active });
    if (active.scheduler.stats().effectiveSlots <= 1) {
      return;
    }
    let sampling = false;
    active.pressureTimer = setInterval(() => {
      if (sampling) {
        return;
      }
      sampling = true;
      sampleProcessTree({ rootPid: process.pid })
        .then((sample) => {
          if (sample.rssMiB > budgets.maxPeakRssSumMiB) {
            const reduced = active.scheduler.reduceForPressure({
              validatedTiers: validatedTierSlots({ capacity: active.capacity }),
              reason: `resident memory ${Math.round(sample.rssMiB)} MiB exceeds the ${budgets.maxPeakRssSumMiB} MiB budget; queued work is kept`,
            });
            this.pool.setSlotLimit(reduced);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          sampling = false;
        });
    }, PRESSURE_POLL_MS);
    active.pressureTimer.unref();
  }

  private stopPressureMonitor({ active }: { active: ActiveRun }): void {
    if (active.pressureTimer !== null) {
      clearInterval(active.pressureTimer);
      active.pressureTimer = null;
    }
  }

  private appendAdmissionEvent({ paths, event }: { paths: RunPaths; event: AdmissionEvent }): void {
    try {
      appendFileSync(paths.admissionEventsJsonl, `${JSON.stringify(event)}\n`, "utf8");
    } catch {
      // Evidence is best effort; a full disk must not turn a reduction into a crash.
    }
  }

  private readRecord({ paths }: { paths: RunPaths }): RunRecord {
    return RunRecordSchema.parse(readJsonFile({ path: paths.runJson }));
  }

  private updateRecord({ paths, mutate }: { paths: RunPaths; mutate: (record: RunRecord) => RunRecord }): RunRecord {
    const next = RunRecordSchema.parse({ ...mutate(this.readRecord({ paths })), updatedAt: this.now().toISOString() });
    writeJsonAtomic({ path: paths.runJson, value: next });
    return next;
  }
}

function isFailure(value: ActiveRun | Failure): value is Failure {
  return "ok" in value;
}
