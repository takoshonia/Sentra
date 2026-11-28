import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RunResources } from "@sentra/contracts";
import { sentraTreeWorktreeRemover } from "../run/resources";
import type { ResourceJournal } from "../run/resources";
import { isSafeRunName } from "../run/run-folder";
import { linkDependencies } from "./dependency-links";
import type { DependencyLinkOutcome } from "./dependency-links";
import { isPathInside, removeFsLinkSync, samePath } from "./fs-paths";
import { runGit } from "./git-exec";

type WorktreeEntry = RunResources["worktrees"][number];
export type WorktreeKind = WorktreeEntry["kind"];

/** `<repo>/.sentra/worktrees/<run>`: every worktree of a run lives here, nowhere else. */
export function worktreesRootOf({ repoPath, runId }: { repoPath: string; runId: string }): string {
  return join(repoPath, ".sentra", "worktrees", runId);
}

export function worktreePathFor({ repoPath, runId, name }: { repoPath: string; runId: string; name: string }): string {
  return join(worktreesRootOf({ repoPath, runId }), name);
}

/** Names become folder names: no separators, no leading dot, bounded. Bug ids (`SN-1`) pass. */
export function isSafeWorktreeName({ name }: { name: string }): boolean {
  return isSafeRunName(name);
}

export interface CreateWorktreeParams {
  journal: ResourceJournal;
  repoPath: string;
  runId: string;
  /** Folder name under `.sentra/worktrees/<run>/`, e.g. `fix-SN-1` or `baseline-SN-1`. */
  name: string;
  kind: WorktreeKind;
  bugId: string | null;
  /** The recorded commit (run.json `commitSha`). Never HEAD, never dirty source. */
  commitSha: string;
  now: () => Date;
}

export type CreateWorktreeResult =
  | { ok: true; path: string; kind: WorktreeKind; dependencies: DependencyLinkOutcome }
  | { ok: false; code: "invalid-name" | "worktree-exists" | "commit-not-found" | "worktree-create-failed"; reason: string };

/** git's worktree admin files are shared across the repository; serialize add/remove in this process. */
let gitQueue: Promise<unknown> = Promise.resolve();

function serialized<Result>({ task }: { task: () => Promise<Result> }): Promise<Result> {
  const next = gitQueue.then(task, task);
  gitQueue = next.catch(() => undefined);
  return next;
}

function isInsideWorktreesRoot({ repoPath, runId, path }: { repoPath: string; runId: string; path: string }): boolean {
  return isPathInside({ parent: resolve(worktreesRootOf({ repoPath, runId })), child: resolve(path) });
}

/**
 * Detached worktree at the recorded commit. Nothing is copied from the developer's tree: the worktree holds committed
 * source only. The journal entry is written BEFORE git runs, so a crash between the two is recoverable. Dependencies
 * are linked per entry (see dependency-links.ts), never installed.
 */
export function createWorktree(params: CreateWorktreeParams): Promise<CreateWorktreeResult> {
  return serialized({ task: () => createWorktreeNow(params) });
}

async function createWorktreeNow({ journal, repoPath, runId, name, kind, bugId, commitSha, now }: CreateWorktreeParams): Promise<CreateWorktreeResult> {
  if (!isSafeWorktreeName({ name })) {
    return { ok: false, code: "invalid-name", reason: `worktree name ${JSON.stringify(name)} is not a safe folder name` };
  }
  const path = worktreePathFor({ repoPath, runId, name });
  if (existsSync(path) || journal.snapshot().worktrees.some((entry) => samePath({ left: entry.path, right: path }))) {
    return { ok: false, code: "worktree-exists", reason: `${path} already exists; refusing to reuse or overwrite it` };
  }
  const commit = await runGit({ cwd: repoPath, args: ["rev-parse", "--verify", "--quiet", `${commitSha}^{commit}`] });
  if (!commit.ok) {
    return { ok: false, code: "commit-not-found", reason: `recorded commit ${commitSha} is not in the repository` };
  }
  journal.worktreeAdded({ entry: { path, bugId, kind, createdAt: now().toISOString(), retained: kind === "fix", dependencyLinks: [] } });
  mkdirSync(worktreesRootOf({ repoPath, runId }), { recursive: true });
  const added = await runGit({ cwd: repoPath, args: ["worktree", "add", "--detach", path, commitSha] });
  if (!added.ok) {
    await discardPartialWorktree({ journal, repoPath, runId, path });
    return { ok: false, code: "worktree-create-failed", reason: added.detail };
  }
  let dependencies: DependencyLinkOutcome;
  try {
    dependencies = await linkDependencies({ repoPath, worktreePath: path, commitSha, now });
  } catch (error) {
    await discardPartialWorktree({ journal, repoPath, runId, path });
    return { ok: false, code: "worktree-create-failed", reason: `dependency linking failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  journal.worktreeAdded({
    entry: { path, bugId, kind, createdAt: now().toISOString(), retained: kind === "fix", dependencyLinks: dependencies.links },
  });
  return { ok: true, path, kind, dependencies };
}

async function discardPartialWorktree({ journal, repoPath, runId, path }: { journal: ResourceJournal; repoPath: string; runId: string; path: string }): Promise<void> {
  if (isInsideWorktreesRoot({ repoPath, runId, path })) {
    rmSync(path, { recursive: true, force: true });
    await runGit({ cwd: repoPath, args: ["worktree", "prune"] });
  }
  journal.worktreeRemoved({ path });
}

export type RemoveWorktreeResult = { removed: true } | { removed: false; reason: string };

/**
 * Removes one owned, unpatched baseline worktree. Fix worktrees are retained for the developer and refused here.
 * Only a journaled path inside `.sentra/worktrees/<run>/` is touched. Idempotent: an already-removed worktree is success.
 */
export function removeDisposableWorktree({
  journal,
  repoPath,
  runId,
  path,
}: {
  journal: ResourceJournal;
  repoPath: string;
  runId: string;
  path: string;
}): Promise<RemoveWorktreeResult> {
  return serialized({
    task: async (): Promise<RemoveWorktreeResult> => {
      const entry = journal.snapshot().worktrees.find((candidate) => samePath({ left: candidate.path, right: path }));
      if (entry === undefined) {
        return existsSync(path) ? { removed: false, reason: `${path} is not journaled as run-owned; not deleting` } : { removed: true };
      }
      if (entry.kind !== "baseline-disposable" || entry.retained) {
        return { removed: false, reason: `${path} is a retained fix worktree; it is kept for the developer` };
      }
      if (!isInsideWorktreesRoot({ repoPath, runId, path })) {
        return { removed: false, reason: `${path} is outside ${worktreesRootOf({ repoPath, runId })}; not deleting` };
      }
      if (process.platform === "win32") {
        // Git for Windows may follow directory junctions when deleting; unlink ours first so the developer's node_modules is never reached.
        for (const link of entry.dependencyLinks) {
          removeFsLinkSync({ linkPath: join(entry.path, ...link.name.split("/")) });
        }
      }
      if (existsSync(path)) {
        const viaGit = await runGit({ cwd: repoPath, args: ["worktree", "remove", "--force", path] });
        if (!viaGit.ok) {
          const fallback = await sentraTreeWorktreeRemover.remove({ repoPath, path });
          if (!fallback.removed) {
            return { removed: false, reason: `${viaGit.detail}; ${fallback.reason}` };
          }
        }
      } else {
        await runGit({ cwd: repoPath, args: ["worktree", "prune"] });
      }
      journal.worktreeRemoved({ path });
      return { removed: true };
    },
  });
}

/** The journaled worktree of one bug and kind, if any. */
export function findWorktreeEntry({ journal, bugId, kind }: { journal: ResourceJournal; bugId: string; kind: WorktreeKind }): WorktreeEntry | undefined {
  return journal.snapshot().worktrees.find((entry) => entry.bugId === bugId && entry.kind === kind);
}
