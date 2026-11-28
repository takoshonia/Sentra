import { join } from "node:path";
import { FixRecordSchema } from "@sentra/contracts";
import { loadSummary } from "../counting/load-summary";
import { samePath } from "../instances/fs-paths";
import { findWorktreeEntry } from "../instances/worktree";
import { writeJsonAtomic } from "../run/run-folder";
import type { RunManager } from "../run/run-manager";
import type { CommandHandler, HandlerOutcome, ResultFor } from "./registry";

type FixRecordOutcome = HandlerOutcome<ResultFor<"fix record">>;
type FixRecordRuns = Pick<RunManager, "locateRun" | "activeRunView" | "admitWork">;

function fail({ code, message }: { code: string; message: string }): FixRecordOutcome {
  return { ok: false, error: { code, message } };
}

/**
 * `fix record`: the fixer's outcome for one confirmed bug, persisted as `fix/<bugId>.json`. A patch-ready outcome must cite the
 * retained worktree `worktree create` made for that bug; a no-root-cause outcome carries its reason. Re-recording replaces the file.
 */
export function createFixRecordHandler(runs: FixRecordRuns): CommandHandler<"fix record"> {
  return async ({ runId, bugId, outcome, worktreePath, reason }) => {
    const admission = runs.admitWork({ runId });
    if (!admission.ok) {
      return admission;
    }
    const loaded = loadSummary({ locator: runs, runId });
    if (loaded.status === "failed") {
      return fail({ code: loaded.code, message: loaded.message });
    }
    const { summary, paths } = loaded;
    const { config, state } = summary.model.record;
    if (config.mode === "report-only") {
      return fail({ code: "fix-not-applicable", message: "mode report-only has no fixing phase" });
    }
    if (state.phase !== "fixing") {
      return fail({ code: "wrong-phase", message: `fix results are recorded in the fixing phase; the run is in ${state.phase}` });
    }
    if (!summary.confirmed.some((bug) => bug.bugId === bugId)) {
      return fail({ code: "unknown-bug", message: `${bugId} is not a confirmed bug in triage.json` });
    }
    let recordedWorktreePath = worktreePath;
    if (outcome === "patch-ready") {
      if (worktreePath === undefined) {
        return fail({ code: "invalid-request", message: "patch-ready needs worktreePath (the path `worktree create` returned for this bug)" });
      }
      const view = runs.activeRunView({ runId });
      if (view === null) {
        return fail({ code: "run-not-available", message: `run ${runId} is not an active run of this runner` });
      }
      const entry = findWorktreeEntry({ journal: view.journal, bugId, kind: "fix" });
      if (entry === undefined) {
        return fail({ code: "worktree-not-created", message: `${bugId} has no fix worktree; run \`worktree create\` first` });
      }
      if (!samePath({ left: entry.path, right: worktreePath })) {
        return fail({ code: "worktree-mismatch", message: `worktreePath is not the runner's worktree for ${bugId} (${entry.path})` });
      }
      recordedWorktreePath = entry.path; // store the runner's own spelling, not the caller's (slashes/case differ on Windows)
    } else if (worktreePath !== undefined) {
      return fail({ code: "invalid-request", message: "no-root-cause takes no worktreePath" });
    }
    const record = FixRecordSchema.safeParse({
      bugId,
      outcome,
      ...(recordedWorktreePath === undefined ? {} : { worktreePath: recordedWorktreePath }),
      ...(reason === undefined ? {} : { reason }),
      recordedAt: new Date().toISOString(),
    });
    if (!record.success) {
      return fail({ code: "invalid-request", message: record.error.issues[0]?.message ?? "fix record is invalid" });
    }
    writeJsonAtomic({ path: join(paths.fixDir, `${bugId}.json`), value: record.data });
    return { ok: true, result: { bugId, outcome } };
  };
}
