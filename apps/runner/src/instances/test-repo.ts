import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { ResourceJournal } from "../run/resources";
import { canonicalPathSync } from "./fs-paths";

export interface TestRepo {
  repoPath: string;
  commitSha: string;
  journal: ResourceJournal;
}

export interface TestRepoParams {
  files: Record<string, string>;
}

export function git({ cwd, args }: { cwd: string; args: string[] }): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/** Disposable committed repository plus an empty resource journal. Tests remove `repoPath` themselves. */
export function createTestRepo({ files }: TestRepoParams): TestRepo {
  const repoPath = canonicalPathSync({ path: mkdtempSync(join(os.tmpdir(), "sentra-instances-")) });
  git({ cwd: repoPath, args: ["init", "-q"] });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repoPath, path)), { recursive: true });
    writeFileSync(join(repoPath, path), content);
  }
  git({ cwd: repoPath, args: ["add", "-A"] });
  git({ cwd: repoPath, args: ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "base"] });
  const journal = ResourceJournal.create({
    path: join(repoPath, ".sentra", "runs", "r1", "resources.json"),
    runId: "r1",
    repoPath,
    owner: { identity: `${process.pid}@test`, pid: process.pid, startedAt: new Date().toISOString() },
    now: () => new Date(),
  });
  return { repoPath, commitSha: git({ cwd: repoPath, args: ["rev-parse", "HEAD"] }), journal };
}
