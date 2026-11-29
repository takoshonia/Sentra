import { existsSync, readdirSync } from "node:fs";
import { RunRecordSchema, TerminalStateSchema } from "@sentra/contracts";
import type { RunRecord } from "@sentra/contracts";
import { breakStaleLock, judgeLock, readLock } from "./lock";
import type { LockRecord } from "./lock";
import type { Failure } from "./outcome";
import { failure } from "./outcome";
import { cleanupOwnedResources, hasOutstandingResources, readJournalIfPresent, ResourceJournal } from "./resources";
import type { ProcessControl, RetainedResource, WorktreeRemover } from "./resources";
import { lockFileOf, readJsonFile, runPathsFor, runsDirOf, writeJsonAtomic } from "./run-folder";
import { readProcessIdentity } from "./process-identity";
import type { ProcessIdentity } from "./process-identity";

const TERMINAL_PHASES: readonly string[] = TerminalStateSchema.options;

export interface RecoverRepoParams {
  repoPath: string;
  /** Limit recovery to one run. Without it: the locked run plus every run that left owned resources. */
  runId: string | undefined;
  now: () => Date;
  /** The run this daemon is executing right now, never touched. */
  activeRunId: string | null;
  control?: ProcessControl;
  worktrees?: WorktreeRemover;
  readIdentity?: (params: { pid: number }) => ProcessIdentity | null;
}

export interface RecoveredRun {
  runId: string;
  cleaned: string[];
  retained: RetainedResource[];
  retainedWorktrees: string[];
  markedFailed: boolean;
}

export type RecoverRepoResult =
  | { ok: true; recovered: boolean; runs: RecoveredRun[]; lockBroken: boolean }
  | Failure;

function readRecordIfPresent({ path }: { path: string }): RunRecord | null {
  try {
    return RunRecordSchema.parse(readJsonFile({ path }));
  } catch {
    return null;
  }
}

function candidateRunIds({ repoPath, lock, runId }: { repoPath: string; lock: LockRecord | null; runId: string | undefined }): string[] {
  if (runId !== undefined) {
    return [runId];
  }
  const ids = new Set<string>();
  if (lock !== null) {
    ids.add(lock.runId);
  }
  const runsDir = runsDirOf({ repoPath });
  if (existsSync(runsDir)) {
    for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        ids.add(entry.name);
      }
    }
  }
  return [...ids].sort();
}

/**
 * Validates ownership and cleans what a dead run left behind. The lock's owner must be provably gone
 * (PID absent or start time different); a live owner is never recovered. The journal's recorded owner must
 * match the lock owner, so a journal copied or edited by hand cannot redirect cleanup.
 */
export async function recoverRepo({
  repoPath,
  runId,
  now,
  activeRunId,
  control,
  worktrees,
  readIdentity,
}: RecoverRepoParams): Promise<RecoverRepoResult> {
  const lockFileExists = existsSync(lockFileOf({ repoPath }));
  const lock = readLock({ repoPath });
  if (lockFileExists && lock === null) {
    return failure({ code: "lock-unreadable", message: "`.sentra/run.lock` exists but is not a valid lock record; inspect it by hand" });
  }
  let lockIsStale = false;
  if (lock !== null) {
    const verdict = judgeLock({ record: lock, now: now(), ownedByThisDaemon: lock.runId === activeRunId, ...(readIdentity === undefined ? {} : { readIdentity }) });
    if (verdict.status !== "stale") {
      return failure({
        code: "run-active",
        message: `run ${lock.runId} is owned by live process ${lock.owner.pid} (heartbeat ${Math.round(verdict.heartbeatAgeMs / 1000)} s ago); not recovering`,
      });
    }
    lockIsStale = true;
  }

  const runs: RecoveredRun[] = [];
  for (const candidate of candidateRunIds({ repoPath, lock, runId })) {
    if (candidate === activeRunId) {
      continue;
    }
    const paths = runPathsFor({ repoPath, runId: candidate });
    const resources = readJournalIfPresent({ path: paths.resourcesJson });
    if (resources === null) {
      continue;
    }
    const lockedForThisRun = lock !== null && lock.runId === candidate;
    if (lockedForThisRun && (resources.owner.pid !== lock.owner.pid || resources.owner.startedAt !== lock.owner.startedAt)) {
      return failure({ code: "journal-mismatch", message: `journal of ${candidate} names a different owner than the lock; refusing to clean` });
    }
    if (!lockedForThisRun) {
      // Without a lock this run must already be over, or its recorded owner dead.
      const record = readRecordIfPresent({ path: paths.runJson });
      const ownerDead = (readIdentity ?? readProcessIdentity)({ pid: resources.owner.pid })?.startedAt !== resources.owner.startedAt;
      const terminal = record !== null && TERMINAL_PHASES.includes(record.state.phase);
      if (!(terminal || ownerDead) || !hasOutstandingResources({ resources })) {
        continue;
      }
    }
    const journal = ResourceJournal.load({ path: paths.resourcesJson, now });
    const report = await cleanupOwnedResources({
      journal,
      now,
      ...(control === undefined ? {} : { control }),
      ...(worktrees === undefined ? {} : { worktrees }),
    });
    const record = readRecordIfPresent({ path: paths.runJson });
    let markedFailed = false;
    if (record !== null && !TERMINAL_PHASES.includes(record.state.phase)) {
      const stamp = now().toISOString();
      writeJsonAtomic({
        path: paths.runJson,
        value: RunRecordSchema.parse({
          ...record,
          state: { phase: "failed", endedAt: stamp, reason: `run owner (pid ${resources.owner.pid}) died; recovered by a later runner` },
          updatedAt: stamp,
        }),
      });
      markedFailed = true;
    }
    runs.push({ runId: candidate, cleaned: report.cleaned, retained: report.retained, retainedWorktrees: report.retainedWorktrees, markedFailed });
  }

  let lockBroken = false;
  if (lock !== null && lockIsStale) {
    const incomplete = runs.some((run) => run.runId === lock.runId && run.retained.length > 0);
    lockBroken = incomplete ? false : breakStaleLock({ repoPath, judged: lock });
  }
  return { ok: true, recovered: runs.length > 0 || lockBroken, runs, lockBroken };
}
