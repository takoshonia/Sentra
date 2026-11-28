import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { RunResourcesSchema } from "@sentra/contracts";
import type { Engine, OwnedProcess, RunResources } from "@sentra/contracts";
import { removeFsLinkSync, samePath } from "../instances/fs-paths";
import { IS_WINDOWS, killWindowsTree, PLATFORM } from "./platform";
import type { PlatformKind } from "./platform";
import { descendantsOf, readProcessIdentity, readProcessTableSync } from "./process-identity";
import type { ProcessIdentity } from "./process-identity";
import { writeJsonAtomic } from "./run-folder";
import type { LockOwner } from "./lock";

type ContextEntry = RunResources["contexts"][number];
type ConditionControlEntry = RunResources["conditionControls"][number];
type FixtureInstanceEntry = RunResources["fixtureInstances"][number];
type WorktreeEntry = RunResources["worktrees"][number];
type PortEntry = RunResources["ports"][number];

export interface ResourceJournalParams {
  path: string;
  initial: RunResources;
  now: () => Date;
}

/**
 * `resources.json`: what the run owns right now. Every resource is journaled before use and removed (or
 * stamped closed/reset/released) once it is gone, so the file always answers "what must recovery clean?".
 * Writes are synchronous and atomic so pool hooks can journal without awaiting.
 */
export class ResourceJournal {
  private state: RunResources;
  private readonly path: string;
  private readonly now: () => Date;

  constructor({ path, initial, now }: ResourceJournalParams) {
    this.path = path;
    this.state = initial;
    this.now = now;
    this.persist();
  }

  static load({ path, now }: { path: string; now: () => Date }): ResourceJournal {
    const parsed = RunResourcesSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    return new ResourceJournal({ path, initial: parsed, now });
  }

  static create({
    path,
    runId,
    repoPath,
    owner,
    now,
  }: {
    path: string;
    runId: string;
    repoPath: string;
    owner: LockOwner;
    now: () => Date;
  }): ResourceJournal {
    const stamp = now().toISOString();
    return new ResourceJournal({
      path,
      now,
      initial: {
        runId,
        repoPath,
        owner: { identity: owner.identity, pid: owner.pid, startedAt: owner.startedAt, heartbeatAt: stamp },
        processes: [],
        contexts: [],
        conditionControls: [],
        fixtureInstances: [],
        worktrees: [],
        ports: [],
      },
    });
  }

  snapshot(): RunResources {
    return this.state;
  }

  heartbeat(): void {
    this.state = { ...this.state, owner: { ...this.state.owner, heartbeatAt: this.now().toISOString() } };
    this.persist();
  }

  addProcess({ process: owned }: { process: OwnedProcess }): void {
    this.state = { ...this.state, processes: [...this.state.processes.filter((entry) => entry.id !== owned.id), owned] };
    this.persist();
  }

  removeProcess({ id }: { id: string }): void {
    this.state = { ...this.state, processes: this.state.processes.filter((entry) => entry.id !== id) };
    this.persist();
  }

  reservePort({ port, processId }: { port: number; processId: string | null }): void {
    const entry: PortEntry = { port, processId, reservedAt: this.now().toISOString(), releasedAt: null };
    this.state = { ...this.state, ports: [...this.state.ports.filter((item) => item.port !== port), entry] };
    this.persist();
  }

  attachPortProcess({ port, processId }: { port: number; processId: string }): void {
    this.state = {
      ...this.state,
      ports: this.state.ports.map((entry) => (entry.port === port ? { ...entry, processId } : entry)),
    };
    this.persist();
  }

  releasePort({ port }: { port: number }): void {
    const stamp = this.now().toISOString();
    this.state = {
      ...this.state,
      ports: this.state.ports.map((entry) => (entry.port === port && entry.releasedAt === null ? { ...entry, releasedAt: stamp } : entry)),
    };
    this.persist();
  }

  contextOpened({ entry }: { entry: ContextEntry }): void {
    this.state = { ...this.state, contexts: [...this.state.contexts.filter((item) => item.id !== entry.id), entry] };
    this.persist();
  }

  contextClosed({ id, at }: { id: string; at: string }): void {
    this.state = {
      ...this.state,
      contexts: this.state.contexts.map((entry) => (entry.id === id && entry.closedAt === null ? { ...entry, closedAt: at } : entry)),
    };
    this.persist();
  }

  conditionControlCreated({ entry }: { entry: ConditionControlEntry }): void {
    this.state = {
      ...this.state,
      conditionControls: [...this.state.conditionControls.filter((item) => item.id !== entry.id), entry],
    };
    this.persist();
  }

  /** Resets every control of an attempt. Idempotent. */
  conditionControlsReset({ attemptId, at }: { attemptId: string; at: string }): void {
    this.state = {
      ...this.state,
      conditionControls: this.state.conditionControls.map((entry) =>
        entry.attemptId === attemptId && entry.resetAt === null ? { ...entry, resetAt: at } : entry,
      ),
    };
    this.persist();
  }

  fixtureInstanceCreated({ entry }: { entry: FixtureInstanceEntry }): void {
    this.state = {
      ...this.state,
      fixtureInstances: [...this.state.fixtureInstances.filter((item) => item.id !== entry.id), entry],
    };
    this.persist();
  }

  fixtureInstanceReleased({ id, at }: { id: string; at: string }): void {
    this.state = {
      ...this.state,
      fixtureInstances: this.state.fixtureInstances.map((entry) =>
        entry.id === id && entry.releasedAt === null ? { ...entry, releasedAt: at } : entry,
      ),
    };
    this.persist();
  }

  worktreeAdded({ entry }: { entry: WorktreeEntry }): void {
    this.state = { ...this.state, worktrees: [...this.state.worktrees.filter((item) => !samePath({ left: item.path, right: entry.path })), entry] };
    this.persist();
  }

  worktreeRemoved({ path }: { path: string }): void {
    this.state = { ...this.state, worktrees: this.state.worktrees.filter((entry) => !samePath({ left: entry.path, right: path })) };
    this.persist();
  }

  private persist(): void {
    writeJsonAtomic({ path: this.path, value: this.state });
  }
}

/** True when nothing recoverable remains: no process, open context, live control, fixture, port or removable worktree. */
export function hasOutstandingResources({ resources }: { resources: RunResources }): boolean {
  return (
    resources.processes.length > 0 ||
    resources.contexts.some((entry) => entry.closedAt === null) ||
    resources.conditionControls.some((entry) => entry.resetAt === null) ||
    resources.fixtureInstances.some((entry) => entry.releasedAt === null) ||
    resources.ports.some((entry) => entry.releasedAt === null) ||
    resources.worktrees.some((entry) => !entry.retained)
  );
}

export function readJournalIfPresent({ path }: { path: string }): RunResources | null {
  if (!existsSync(path)) {
    return null;
  }
  try {
    return RunResourcesSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

/** OS access for cleanup, injectable so tests never signal real processes. */
export interface ProcessControl {
  /** Group semantics. "windows": a group is the process tree rooted at the journaled PID (see `platform.ts`). Default "posix". */
  platform?: PlatformKind;
  readIdentity(params: { pid: number }): ProcessIdentity | null;
  /** Sends a signal to a process or its whole group (Windows: forcibly ends the tree). Returns false when the target does not exist. */
  signal(params: { pid: number; group: boolean; signal: NodeJS.Signals }): boolean;
  /** True when any process still belongs to the group (Windows: any descendant of the root PID is still running). */
  groupAlive(params: { processGroupId: number }): boolean;
  sleep(params: { ms: number }): Promise<void>;
}

/** Windows tree liveness. A failed process-table read counts as alive, so cleanup reports instead of assuming success. */
function windowsTreeAlive({ rootPid }: { rootPid: number }): boolean {
  try {
    return descendantsOf({ rows: readProcessTableSync(), rootPid }).length > 0;
  } catch {
    return true;
  }
}

export const systemProcessControl: ProcessControl = {
  platform: PLATFORM,
  readIdentity: readProcessIdentity,
  signal: ({ pid, group, signal }) => {
    if (IS_WINDOWS && group) {
      return killWindowsTree({ pid });
    }
    try {
      process.kill(group ? -pid : pid, signal);
      return true;
    } catch {
      return false;
    }
  },
  groupAlive: ({ processGroupId }) => {
    if (IS_WINDOWS) {
      return windowsTreeAlive({ rootPid: processGroupId });
    }
    try {
      process.kill(-processGroupId, 0);
      return true;
    } catch {
      return false;
    }
  },
  sleep: ({ ms }) => new Promise((done) => setTimeout(done, ms)),
};

export interface WorktreeRemoveParams {
  repoPath: string;
  path: string;
  /** Journaled dependency link names (`/`-separated, relative to the worktree), unlinked first on Windows. */
  dependencyLinkNames?: string[];
}

/** Removes an owned, unpatched baseline worktree. Fix worktrees are never passed in. */
export interface WorktreeRemover {
  remove(params: WorktreeRemoveParams): Promise<{ removed: true } | { removed: false; reason: string }>;
}

/**
 * Default remover: only deletes a directory that sits inside the repository's `.sentra/` tree, then lets
 * git forget the stale registration. `git worktree prune` only drops records of directories already gone.
 */
export const sentraTreeWorktreeRemover: WorktreeRemover = {
  remove: async ({ repoPath, path, dependencyLinkNames = [] }) => {
    const sentraRoot = resolve(repoPath, ".sentra");
    const target = resolve(path);
    const inside = relative(sentraRoot, target);
    // `relative` answers an absolute path when the target is on another Windows drive.
    if (inside === "" || inside.startsWith("..") || inside.startsWith(sep) || isAbsolute(inside)) {
      return { removed: false, reason: `worktree ${path} is outside ${sentraRoot}; not deleting` };
    }
    try {
      if (IS_WINDOWS) {
        // Unlink directory junctions first so the recursive delete can never reach the developer's node_modules.
        for (const name of dependencyLinkNames) {
          removeFsLinkSync({ linkPath: join(target, ...name.split("/")) });
        }
      }
      rmSync(target, { recursive: true, force: true });
      await new Promise<void>((done) => {
        execFile("git", ["-C", repoPath, "worktree", "prune"], () => done());
      });
      return { removed: true };
    } catch (error) {
      return { removed: false, reason: error instanceof Error ? error.message : String(error) };
    }
  },
};

export interface RetainedResource {
  id: string;
  reason: string;
}

export interface CleanupReport {
  /** Ids of resources that are now gone or were already gone. */
  cleaned: string[];
  /** Resources that could not be cleaned safely; they stay in the journal for recovery. */
  retained: RetainedResource[];
  /** Fix worktrees kept for the developer on purpose. */
  retainedWorktrees: string[];
  /** Journaled processes whose PID now belongs to someone else; never signalled. */
  reusedPidsUntouched: string[];
}

export interface CleanupParams {
  journal: ResourceJournal;
  control?: ProcessControl;
  worktrees?: WorktreeRemover;
  now: () => Date;
  /** Wait after SIGTERM before SIGKILL. */
  terminateGraceMs?: number;
  pollMs?: number;
}

const DEFAULT_TERMINATE_GRACE_MS = 3_000;
const DEFAULT_POLL_MS = 100;

interface WaitUntilGoneParams {
  pid: number;
  startedAt: string;
  /** When set, the whole group must also be empty: the leader exiting first does not mean its children did. */
  processGroupId: number | null;
  control: ProcessControl;
  timeoutMs: number;
  pollMs: number;
}

function isGone({ pid, startedAt, processGroupId, control }: Omit<WaitUntilGoneParams, "timeoutMs" | "pollMs">): boolean {
  if (control.readIdentity({ pid })?.startedAt === startedAt) {
    return false;
  }
  return processGroupId === null || !control.groupAlive({ processGroupId });
}

async function waitUntilGone({ pid, startedAt, processGroupId, control, timeoutMs, pollMs }: WaitUntilGoneParams): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isGone({ pid, startedAt, processGroupId, control })) {
      return true;
    }
    await control.sleep({ ms: pollMs });
  }
  return isGone({ pid, startedAt, processGroupId, control });
}

function groupLabel({ control }: { control: ProcessControl }): string {
  return control.platform === "windows" ? "process tree" : "process group";
}

type ProcessOutcome =
  | { kind: "cleaned" }
  | { kind: "reused-pid" }
  | { kind: "retained"; reason: string };

async function cleanProcess({
  owned,
  control,
  terminateGraceMs,
  pollMs,
}: {
  owned: OwnedProcess;
  control: ProcessControl;
  terminateGraceMs: number;
  pollMs: number;
}): Promise<ProcessOutcome> {
  const identity = control.readIdentity({ pid: owned.pid });
  if (identity === null) {
    // Leader gone. Surviving group members cannot be identified, so they are reported, not signalled.
    if (owned.processGroupId !== null && control.groupAlive({ processGroupId: owned.processGroupId })) {
      return { kind: "retained", reason: `leader ${owned.pid} exited but its ${groupLabel({ control })} ${owned.processGroupId} still has members; identity unverifiable` };
    }
    return { kind: "cleaned" };
  }
  if (identity.startedAt !== owned.startedAt) {
    return { kind: "reused-pid" };
  }
  // Never signal the group this runner itself belongs to.
  const ownGroup = control.readIdentity({ pid: process.pid })?.processGroupId ?? null;
  const useGroup = owned.processGroupId !== null && owned.processGroupId === owned.pid && owned.processGroupId !== ownGroup;
  const processGroupId = useGroup ? owned.processGroupId : null;
  const windows = control.platform === "windows";
  control.signal({ pid: owned.pid, group: useGroup, signal: "SIGTERM" });
  if (await waitUntilGone({ pid: owned.pid, startedAt: owned.startedAt, processGroupId, control, timeoutMs: terminateGraceMs, pollMs })) {
    return { kind: "cleaned" };
  }
  // POSIX: the leader may already be gone while group members survive; a live group id is still ours (the id cannot be
  // reused while members exist). Windows has no such guarantee for a PID, so the second attempt needs the root's identity.
  if (!windows || control.readIdentity({ pid: owned.pid })?.startedAt === owned.startedAt) {
    control.signal({ pid: owned.pid, group: useGroup, signal: "SIGKILL" });
  }
  return (await waitUntilGone({ pid: owned.pid, startedAt: owned.startedAt, processGroupId, control, timeoutMs: terminateGraceMs, pollMs }))
    ? { kind: "cleaned" }
    : { kind: "retained", reason: `process ${owned.pid}${useGroup ? ` or its ${groupLabel({ control })} ${owned.processGroupId}` : ""} did not exit after SIGKILL` };
}

/**
 * Idempotent cleanup of everything the journal says the run owns. Processes are signalled only when PID
 * and start time both match the journal; a reused PID is never touched. Fix worktrees are kept; unpatched
 * baseline worktrees are removed. Anything that cannot be cleaned stays journaled and is reported.
 */
export async function cleanupOwnedResources({
  journal,
  control = systemProcessControl,
  worktrees = sentraTreeWorktreeRemover,
  now,
  terminateGraceMs = DEFAULT_TERMINATE_GRACE_MS,
  pollMs = DEFAULT_POLL_MS,
}: CleanupParams): Promise<CleanupReport> {
  const report: CleanupReport = { cleaned: [], retained: [], retainedWorktrees: [], reusedPidsUntouched: [] };
  const stamp = now().toISOString();
  const resources = journal.snapshot();

  for (const owned of resources.processes) {
    const outcome = await cleanProcess({ owned, control, terminateGraceMs, pollMs });
    if (outcome.kind === "retained") {
      report.retained.push({ id: owned.id, reason: outcome.reason });
      continue;
    }
    if (outcome.kind === "reused-pid") {
      report.reusedPidsUntouched.push(owned.id);
    }
    report.cleaned.push(owned.id);
    journal.removeProcess({ id: owned.id });
  }

  const retainedProcessIds = new Set(report.retained.map((entry) => entry.id));
  for (const context of resources.contexts) {
    if (context.closedAt === null) {
      journal.contextClosed({ id: context.id, at: stamp });
      report.cleaned.push(context.id);
    }
  }
  for (const control of resources.conditionControls) {
    if (control.resetAt === null) {
      journal.conditionControlsReset({ attemptId: control.attemptId, at: stamp });
      report.cleaned.push(control.id);
    }
  }
  for (const instance of resources.fixtureInstances) {
    if (instance.releasedAt === null && (instance.processId === null || !retainedProcessIds.has(instance.processId))) {
      journal.fixtureInstanceReleased({ id: instance.id, at: stamp });
      report.cleaned.push(instance.id);
    }
  }
  for (const reserved of resources.ports) {
    if (reserved.releasedAt === null && (reserved.processId === null || !retainedProcessIds.has(reserved.processId))) {
      journal.releasePort({ port: reserved.port });
      report.cleaned.push(`port-${reserved.port}`);
    }
  }
  for (const worktree of resources.worktrees) {
    if (worktree.retained || worktree.kind === "fix") {
      report.retainedWorktrees.push(worktree.path);
      continue;
    }
    const removal = await worktrees.remove({ repoPath: resources.repoPath, path: worktree.path, dependencyLinkNames: worktree.dependencyLinks.map((link) => link.name) });
    if (removal.removed) {
      journal.worktreeRemoved({ path: worktree.path });
      report.cleaned.push(worktree.path);
    } else {
      report.retained.push({ id: worktree.path, reason: removal.reason });
    }
  }
  return report;
}

/** Stops one journaled process (same identity rules as full cleanup) and drops it from the journal when gone. */
export async function stopJournaledProcess({
  journal,
  processId,
  control = systemProcessControl,
  terminateGraceMs = DEFAULT_TERMINATE_GRACE_MS,
  pollMs = DEFAULT_POLL_MS,
}: {
  journal: ResourceJournal;
  processId: string;
  control?: ProcessControl;
  terminateGraceMs?: number;
  pollMs?: number;
}): Promise<RetainedResource | null> {
  const owned = journal.snapshot().processes.find((entry) => entry.id === processId);
  if (owned === undefined) {
    return null;
  }
  const outcome = await cleanProcess({ owned, control, terminateGraceMs, pollMs });
  if (outcome.kind === "retained") {
    return { id: processId, reason: outcome.reason };
  }
  journal.removeProcess({ id: processId });
  return null;
}

export function engineProcessId({ engine, pid }: { engine: Engine; pid: number }): string {
  return `engine-${engine}-${pid}`;
}
