import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { canonicalPathSync } from "../instances/fs-paths";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export class GitCommandError extends Error {
  constructor(args: string[], detail: string) {
    super(`git ${args.join(" ")} failed: ${detail}`);
    this.name = "GitCommandError";
  }
}

/** Read-only git. This module never runs a command that changes history, the index or the working tree. */
async function git({ repoPath, args }: { repoPath: string; args: string[] }): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoPath, ...args], { encoding: "utf8", maxBuffer: GIT_MAX_BUFFER });
    return stdout;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new GitCommandError(args, detail);
  }
}

export type ResolveRepoResult = { ok: true; repoPath: string } | { ok: false; reason: string };

/** Canonical repository root: symlinks resolved, so one repository has exactly one lock scope. */
export async function resolveRepo({ repoPath }: { repoPath: string }): Promise<ResolveRepoResult> {
  let real: string;
  try {
    real = canonicalPathSync({ path: repoPath });
  } catch {
    return { ok: false, reason: `${repoPath} does not exist` };
  }
  try {
    const topLevel = (await git({ repoPath: real, args: ["rev-parse", "--show-toplevel"] })).trim();
    return { ok: true, repoPath: canonicalPathSync({ path: topLevel }) };
  } catch {
    return { ok: false, reason: `${repoPath} is not inside a git repository` };
  }
}

export async function readHeadSha({ repoPath }: { repoPath: string }): Promise<string> {
  return (await git({ repoPath, args: ["rev-parse", "HEAD"] })).trim();
}

/**
 * `git status` in porcelain form, with Sentra's own `.sentra/` left out so the record shows the developer's
 * state and not the run folder this command just created.
 */
export async function readGitStatus({ repoPath }: { repoPath: string }): Promise<string> {
  return (await git({ repoPath, args: ["status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).sentra"] })).trimEnd();
}

async function excludeFilePath({ repoPath }: { repoPath: string }): Promise<string> {
  return (await git({ repoPath, args: ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"] })).trim();
}

const SENTRA_EXCLUDE_LINES = new Set([".sentra", ".sentra/", "/.sentra", "/.sentra/"]);

/** Appends `.sentra/` to `.git/info/exclude` when no equivalent line exists. Never touches `.gitignore`. */
export async function ensureSentraExcluded({ repoPath }: { repoPath: string }): Promise<{ added: boolean; excludePath: string }> {
  const excludePath = await excludeFilePath({ repoPath });
  let existing = "";
  try {
    existing = readFileSync(excludePath, "utf8");
  } catch {
    existing = "";
  }
  if (existing.split(/\r?\n/).some((line) => SENTRA_EXCLUDE_LINES.has(line.trim()))) {
    return { added: false, excludePath };
  }
  mkdirSync(dirname(excludePath), { recursive: true });
  appendFileSync(excludePath, `${existing === "" || existing.endsWith("\n") ? "" : "\n"}.sentra/\n`, "utf8");
  return { added: true, excludePath };
}

/** Tracked and untracked-but-not-ignored files, NUL separated, relative to the repository root. */
export async function listSourceFiles({ repoPath }: { repoPath: string }): Promise<string[]> {
  const output = await git({ repoPath, args: ["ls-files", "-z", "--cached", "--others", "--exclude-standard"] });
  return output.split("\0").filter((entry) => entry !== "");
}
