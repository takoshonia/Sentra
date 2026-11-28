import type { PortBinding } from "@sentra/contracts";
import { findFreePort, probeApp, startCommandProcess, substitutePort, waitForApp } from "../run/app-health";
import type { StartedProcess } from "../run/app-health";
import { readProcessIdentity } from "../run/process-identity";
import { stopJournaledProcess } from "../run/resources";
import type { ActiveRunView } from "../run/run-manager";
import type { ResourceJournal } from "../run/resources";
import { isSafeRunName } from "../run/run-folder";
import { canonicalPathSync, isPathInside } from "./fs-paths";
import { listeningPids, ownedTreePids, readProcessCwd } from "./listener-identity";

/** Ports no instance may ever use: the developer's front end, API and the runner daemon default. */
export const PROTECTED_PORTS: readonly number[] = [5180, 5181, 5182];
export const DEFAULT_MAX_LIVE_INSTANCES = 4;
const MAX_PORT_ATTEMPTS = 20;
const IDENTITY_POLL_MS = 250;
const IDENTITY_POLL_ROUNDS = 12;

export type InstanceRole = "baseline" | "patched" | "fixture-attempt";

export interface FixtureAttempt {
  attemptId: string;
  /** Recorded in the journal only; the app decides how a seed becomes state. */
  stateSeed: string;
}

/** Serializable handle B holds between `startAppInstance`, replay and `stopAppInstance`. */
export interface AppInstanceHandle {
  /** The caller's unique label, e.g. `baseline-SN-1`. Journal process id is `instance-<label>`. */
  instanceId: string;
  role: InstanceRole;
  bugId: string | null;
  worktreePath: string;
  baseUrl: string;
  port: number;
  processId: string;
  pid: number;
  /** ISO start time of the process (identity with the PID). */
  startedAt: string;
  /** Journal fixture-instance id when the instance was started for a server-mutating attempt. */
  fixtureInstanceId: string | null;
}

export interface StartAppInstanceParams {
  journal: ResourceJournal;
  /** Developer checkout; used only to keep the instance away from it. */
  repoPath: string;
  /** Run-owned worktree the instance runs in. Must be inside `.sentra/worktrees/`. */
  worktreePath: string;
  /** `run.json` `startCommand`; `{port}` is replaced. */
  startCommand: string;
  portBinding: PortBinding;
  role: InstanceRole;
  label: string;
  bugId: string | null;
  fixture: FixtureAttempt | null;
  /** Developer app port and anything else that must never be bound. Merged with `PROTECTED_PORTS`. */
  excludedPorts: readonly number[];
  /** Only for tests and replay of a known port; a busy port fails, nothing falls back. */
  requestedPort?: number;
  maxLiveInstances?: number;
  startupTimeoutMs: number;
  signal: AbortSignal;
  now: () => Date;
}

export type StartAppInstanceCode =
  | "invalid-label"
  | "instance-exists"
  | "instance-budget-exhausted"
  | "run-cancelled"
  | "port-placeholder-missing"
  | "port-protected"
  | "port-in-use"
  | "no-free-port"
  | "start-failed"
  | "startup-failed"
  | "identity-failed";

export type StartAppInstanceResult = { ok: true; handle: AppInstanceHandle; identity: InstanceIdentityReport } | { ok: false; code: StartAppInstanceCode; reason: string };

export interface InstanceIdentityReport {
  port: number;
  listenerPids: number[];
  /** Realpath of the listener's working directory. */
  listenerCwd: string;
  worktreePath: string;
  httpStatus: number;
}

function liveInstanceCount({ journal }: { journal: ResourceJournal }): number {
  return journal.snapshot().processes.filter((entry) => entry.id.startsWith("instance-")).length;
}

async function chooseFreePort({ journal, excluded }: { journal: ResourceJournal; excluded: ReadonlySet<number> }): Promise<number | null> {
  const reserved = new Set(journal.snapshot().ports.filter((entry) => entry.releasedAt === null).map((entry) => entry.port));
  for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt += 1) {
    const port = await findFreePort();
    if (!excluded.has(port) && !reserved.has(port)) {
      return port;
    }
  }
  return null;
}

function isInside({ parent, child }: { parent: string; child: string }): boolean {
  return isPathInside({ parent, child, allowEqual: true });
}

/**
 * Proves the port is held by THIS instance and nobody else: every listener on the port belongs to the spawned process
 * tree and runs with the worktree as its working directory. A developer server (or any foreign listener) that happens
 * to answer on the port therefore fails identity, so a strict-port collision can never be mistaken for success.
 */
async function verifyListenerIdentity({ started, port, worktreePath }: { started: StartedProcess; port: number; worktreePath: string }): Promise<{ ok: true; listenerPids: number[]; cwd: string } | { ok: false; reason: string }> {
  let pids: number[] = [];
  for (let round = 0; round < IDENTITY_POLL_ROUNDS; round += 1) {
    const listed = await listeningPids({ port });
    if (!listed.ok) {
      return { ok: false, reason: `cannot prove who owns port ${port}: ${listed.reason}` };
    }
    pids = listed.pids;
    if (pids.length > 0) {
      break;
    }
    await new Promise((done) => setTimeout(done, IDENTITY_POLL_MS));
  }
  if (pids.length === 0) {
    return { ok: false, reason: `nothing is listening on port ${port} although the app answered` };
  }
  const tree = new Set(await ownedTreePids({ rootPid: started.identity.pid }));
  const foreign = pids.filter((pid) => !tree.has(pid));
  if (foreign.length > 0) {
    return { ok: false, reason: `port ${port} is also held by process(es) ${foreign.join(", ")} that this instance did not start` };
  }
  const worktreeReal = canonicalPathSync({ path: worktreePath });
  let firstCwd: string | null = null;
  for (const pid of pids) {
    const cwd = await readProcessCwd({ pid });
    if (cwd.kind === "unsupported") {
      // Windows cannot read another process's working directory. Every listener is already proven to be in the
      // tree this instance spawned with the worktree as its working directory, so ownership rests on that proof alone.
      continue;
    }
    if (cwd.kind === "unreadable") {
      return { ok: false, reason: `cannot read the working directory of listener ${pid}` };
    }
    if (!isInside({ parent: worktreeReal, child: cwd.cwd })) {
      return { ok: false, reason: `listener ${pid} runs in ${cwd.cwd}, not inside the worktree ${worktreeReal}` };
    }
    firstCwd ??= cwd.cwd;
  }
  return { ok: true, listenerPids: pids, cwd: firstCwd ?? worktreeReal };
}

async function teardown({ journal, handle, now }: { journal: ResourceJournal; handle: Pick<AppInstanceHandle, "processId" | "port" | "fixtureInstanceId">; now: () => Date }): Promise<string | null> {
  const retained = await stopJournaledProcess({ journal, processId: handle.processId });
  if (handle.fixtureInstanceId !== null) {
    journal.fixtureInstanceReleased({ id: handle.fixtureInstanceId, at: now().toISOString() });
  }
  if (retained === null) {
    journal.releasePort({ port: handle.port });
  }
  return retained === null ? null : retained.reason;
}

/**
 * Starts the run's start command inside a run-owned worktree on a reserved, strictly bound port, in its own process
 * group, and returns only after the app answers AND the listener is proven to be this process tree in this worktree
 * (startup deadline = `startupTimeoutMs`, 60 s by default in `run.json`). Everything is journaled before use. The
 * developer's own app and ports 5180/5181/5182 are never touched. A failed start tears everything back down.
 */
export async function startAppInstance(params: StartAppInstanceParams): Promise<StartAppInstanceResult> {
  const { journal, worktreePath, startCommand, portBinding, role, label, bugId, fixture, now } = params;
  if (!isSafeRunName(label)) {
    return { ok: false, code: "invalid-label", reason: `instance label ${JSON.stringify(label)} is not a safe name` };
  }
  const processId = `instance-${label}`;
  if (journal.snapshot().processes.some((entry) => entry.id === processId)) {
    return { ok: false, code: "instance-exists", reason: `instance ${label} is already running; stop it first` };
  }
  if (params.signal.aborted) {
    return { ok: false, code: "run-cancelled", reason: "the run is stopping; no new instances" };
  }
  const maxLive = params.maxLiveInstances ?? DEFAULT_MAX_LIVE_INSTANCES;
  if (liveInstanceCount({ journal }) >= maxLive) {
    return { ok: false, code: "instance-budget-exhausted", reason: `${maxLive} instances are already live; stop one before starting another` };
  }
  if (portBinding.kind === "placeholder" && !startCommand.includes("{port}")) {
    return { ok: false, code: "port-placeholder-missing", reason: "the start command needs a {port} placeholder (PORT-env binding was not proven for this run)" };
  }
  const excluded = new Set<number>([...PROTECTED_PORTS, ...params.excludedPorts]);
  let port: number;
  if (params.requestedPort !== undefined) {
    if (excluded.has(params.requestedPort)) {
      return { ok: false, code: "port-protected", reason: `port ${params.requestedPort} belongs to the developer or the runner and is never used` };
    }
    port = params.requestedPort;
  } else {
    const chosen = await chooseFreePort({ journal, excluded });
    if (chosen === null) {
      return { ok: false, code: "no-free-port", reason: "no free port found after several attempts" };
    }
    port = chosen;
  }
  const busy = await listeningPids({ port });
  if (busy.ok && busy.pids.length > 0) {
    return { ok: false, code: "port-in-use", reason: `port ${port} is already in use by process(es) ${busy.pids.join(", ")}; strict port binding, no fallback` };
  }

  journal.reservePort({ port, processId: null });
  const started = startCommandProcess({ command: substitutePort({ command: startCommand, port }), cwd: worktreePath, port });
  if (!started.started) {
    journal.releasePort({ port });
    return { ok: false, code: "start-failed", reason: started.reason };
  }
  const startedAt = (readProcessIdentity({ pid: started.process.identity.pid }) ?? started.process.identity).startedAt;
  journal.addProcess({
    process: { id: processId, pid: started.process.identity.pid, processGroupId: started.process.identity.processGroupId, startedAt, kind: "app", command: started.process.command.slice(0, 500) },
  });
  journal.attachPortProcess({ port, processId });
  const fixtureInstanceId = fixture === null ? null : `fixture-instance-${fixture.attemptId}`;
  if (fixture !== null && fixtureInstanceId !== null) {
    journal.fixtureInstanceCreated({
      entry: { id: fixtureInstanceId, attemptId: fixture.attemptId, stateSeed: fixture.stateSeed, processId, port, createdAt: now().toISOString(), releasedAt: null },
    });
  }
  const handle: AppInstanceHandle = {
    instanceId: label,
    role,
    bugId,
    worktreePath,
    baseUrl: `http://127.0.0.1:${port}/`,
    port,
    processId,
    pid: started.process.identity.pid,
    startedAt,
    fixtureInstanceId,
  };

  const answered = await waitForApp({ url: handle.baseUrl, timeoutMs: params.startupTimeoutMs, signal: params.signal, started: started.process });
  if (!answered.answered) {
    const reason = `${answered.detail}; last output:\n${started.process.tail.text()}`;
    await teardown({ journal, handle, now });
    return { ok: false, code: "startup-failed", reason };
  }
  const identity = await verifyListenerIdentity({ started: started.process, port, worktreePath });
  if (!identity.ok) {
    await teardown({ journal, handle, now });
    return { ok: false, code: "identity-failed", reason: identity.reason };
  }
  return { ok: true, handle, identity: { port, listenerPids: identity.listenerPids, listenerCwd: identity.cwd, worktreePath, httpStatus: answered.status } };
}

export type AppInstanceHealth = { healthy: true; httpStatus: number; listenerPids: number[] } | { healthy: false; reasons: string[] };

/**
 * Re-checks a live instance: still journaled, same process (PID + start time), the port is held only by its tree,
 * and the app answers (HTTP below 500). Never starts or restarts anything.
 */
export async function checkAppInstance({ journal, handle }: { journal: ResourceJournal; handle: AppInstanceHandle }): Promise<AppInstanceHealth> {
  const reasons: string[] = [];
  if (!journal.snapshot().processes.some((entry) => entry.id === handle.processId)) {
    reasons.push("instance is not in the resource journal (stopped or never started)");
  }
  const identity = readProcessIdentity({ pid: handle.pid });
  if (identity === null || identity.startedAt !== handle.startedAt) {
    reasons.push(`process ${handle.pid} is gone or was replaced`);
  }
  let listenerPids: number[] = [];
  if (reasons.length === 0) {
    const listed = await listeningPids({ port: handle.port });
    if (!listed.ok) {
      reasons.push(listed.reason);
    } else {
      listenerPids = listed.pids;
      const tree = new Set(await ownedTreePids({ rootPid: handle.pid }));
      if (listenerPids.length === 0) {
        reasons.push(`nothing listens on port ${handle.port}`);
      } else if (listenerPids.some((pid) => !tree.has(pid))) {
        reasons.push(`port ${handle.port} is held by a process outside this instance`);
      }
    }
  }
  const probe = reasons.length === 0 ? await probeApp({ url: handle.baseUrl }) : null;
  if (probe !== null && !probe.answered) {
    reasons.push(`app does not answer: ${probe.reason}`);
  }
  return reasons.length === 0 && probe !== null && probe.answered ? { healthy: true, httpStatus: probe.status, listenerPids } : { healthy: false, reasons };
}

export type StopAppInstanceResult = { stopped: true } | { stopped: false; reason: string };

/**
 * Stops one instance by identity (PID + start time; a reused PID is never signalled), releases its port and fixture
 * record. Idempotent: stopping an already-stopped instance succeeds. Never touches processes it did not start.
 */
export async function stopAppInstance({ journal, handle, now }: { journal: ResourceJournal; handle: AppInstanceHandle; now: () => Date }): Promise<StopAppInstanceResult> {
  const retained = await teardown({ journal, handle, now });
  return retained === null ? { stopped: true } : { stopped: false, reason: retained };
}

export interface StartRunInstanceParams {
  view: ActiveRunView;
  worktreePath: string;
  role: InstanceRole;
  label: string;
  bugId: string | null;
  fixture: FixtureAttempt | null;
  maxLiveInstances?: number;
}

/** `startAppInstance` filled from the active run: start command, port binding, developer port, 60 s deadline, run signal. */
export function startRunInstance({ view, worktreePath, role, label, bugId, fixture, maxLiveInstances }: StartRunInstanceParams): Promise<StartAppInstanceResult> {
  const developerPort = Number(new URL(view.config.appUrl).port);
  return startAppInstance({
    journal: view.journal,
    repoPath: view.paths.repoPath,
    worktreePath,
    startCommand: view.config.startCommand,
    portBinding: view.config.portBinding,
    role,
    label,
    bugId,
    fixture,
    excludedPorts: Number.isInteger(developerPort) && developerPort > 0 ? [developerPort] : [],
    ...(maxLiveInstances === undefined ? {} : { maxLiveInstances }),
    startupTimeoutMs: view.config.limits.startupTimeoutMs,
    signal: view.limits.signal,
    now: () => new Date(),
  });
}
