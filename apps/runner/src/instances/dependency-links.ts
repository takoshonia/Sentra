import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import type { RunResources } from "@sentra/contracts";
import { canonicalPathSync, createFsLinkSync, isPathInside, normalizeFsPath, toPortablePath } from "./fs-paths";
import { runGit } from "./git-exec";

type WorktreeEntry = RunResources["worktrees"][number];
export type DependencyLink = WorktreeEntry["dependencyLinks"][number];

/** Result of linking dependencies into a worktree. `none` = the checkout has no installed dependencies to link. */
export type DependencyLinkOutcome =
  | { status: "none"; links: DependencyLink[] }
  | { status: "linked"; links: DependencyLink[] }
  | { status: "incompatible"; links: DependencyLink[]; reason: string };

const LOCKFILE_NAMES: readonly string[] = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock"];
/** Tool caches that tools WRITE into node_modules; linking them would write through into the developer's tree. */
const WRITABLE_CACHE_ENTRIES: readonly string[] = [".vite", ".vite-temp", ".cache", ".tmp"];

function isInside({ parent, child }: { parent: string; child: string }): boolean {
  return isPathInside({ parent, child });
}

interface PackageDirs {
  /** Every tracked directory with a `package.json` (installed or not): hoisted workspaces have no node_modules of their own. */
  manifestDirs: string[];
  /** The subset with an installed `node_modules` in the developer checkout. */
  installedDirs: string[];
}

async function listPackageDirs({ repoPath, commitSha }: { repoPath: string; commitSha: string }): Promise<PackageDirs> {
  const listed = await runGit({ cwd: repoPath, args: ["ls-tree", "-r", "-z", "--name-only", commitSha] });
  const result: PackageDirs = { manifestDirs: [], installedDirs: [] };
  if (!listed.ok) {
    return result;
  }
  for (const path of listed.stdout.split("\0")) {
    if (path === "package.json" || path.endsWith("/package.json")) {
      const dir = path === "package.json" ? "" : path.slice(0, -"/package.json".length);
      // `dir` is a git path (always "/"), not an OS path.
      if (dir.split("/").includes("node_modules")) {
        continue;
      }
      result.manifestDirs.push(dir);
      if (existsSync(join(repoPath, dir, "node_modules"))) {
        result.installedDirs.push(dir);
      }
    }
  }
  return result;
}

/**
 * Compatible means the developer's installed dependencies were installed from the same manifests as the recorded
 * commit: every package.json and lockfile in every tracked package directory (installed or hoisted) is identical in the developer's working tree and
 * at the commit. A dirty manifest means the installed tree may not match, so nothing is linked.
 */
async function manifestsMatchCommit({ repoPath, commitSha, dirs }: { repoPath: string; commitSha: string; dirs: string[] }): Promise<string | null> {
  const pathspecs = dirs.flatMap((dir) => ["package.json", ...LOCKFILE_NAMES].map((name) => (dir === "" ? name : `${dir}/${name}`)));
  const diff = await runGit({ cwd: repoPath, args: ["diff", "--name-only", commitSha, "--", ...pathspecs] });
  if (!diff.ok) {
    return `could not compare dependency manifests: ${diff.detail}`;
  }
  const changed = diff.stdout.split("\n").filter((line) => line !== "");
  return changed.length === 0 ? null : `dependency manifests differ from the recorded commit: ${changed.join(", ")}`;
}

interface LinkContext {
  repoPath: string;
  worktreePath: string;
  links: DependencyLink[];
  now: () => Date;
}

function recordLink({ context, name, target, kind }: { context: LinkContext; name: string; target: string; kind: DependencyLink["kind"] }): void {
  context.links.push({ name, target, kind, createdAt: context.now().toISOString() });
}

/** If `entryPath` is a symlink that resolves to a directory of this repository (outside node_modules), returns its repo-relative path. */
function workspaceTarget({ context, entryPath }: { context: LinkContext; entryPath: string }): string | null {
  try {
    if (!lstatSync(entryPath).isSymbolicLink()) {
      return null;
    }
    const real = canonicalPathSync({ path: entryPath });
    const repoReal = canonicalPathSync({ path: context.repoPath });
    if (!isInside({ parent: repoReal, child: real }) || relative(repoReal, real).split(sep).includes("node_modules")) {
      return null;
    }
    return relative(repoReal, real);
  } catch {
    return null;
  }
}

function linkEntry({
  context,
  sourceDir,
  targetDir,
  name,
  logicalDir,
}: {
  context: LinkContext;
  sourceDir: string;
  targetDir: string;
  name: string;
  /** Repo-relative path of the directory being populated, for the journal. */
  logicalDir: string;
}): void {
  const sourcePath = join(sourceDir, name);
  const targetPath = join(targetDir, name);
  const logicalName = posix.join(logicalDir, name);
  const workspace = workspaceTarget({ context, entryPath: sourcePath });
  if (workspace !== null) {
    // A workspace package must resolve to the worktree's own copy, never to the developer's (possibly dirty) one.
    const inWorktree = join(context.worktreePath, workspace);
    if (existsSync(inWorktree)) {
      const target = relative(dirname(targetPath), inWorktree);
      createFsLinkSync({ target, linkPath: targetPath });
      recordLink({ context, name: logicalName, target: toPortablePath({ path: target }), kind: "workspace-package" });
    }
    return;
  }
  if (name.startsWith("@") && lstatSync(sourcePath).isDirectory()) {
    const children = readdirSync(sourcePath);
    if (children.some((child) => workspaceTarget({ context, entryPath: join(sourcePath, child) }) !== null)) {
      mkdirSync(targetPath, { recursive: true });
      for (const child of children) {
        linkEntry({ context, sourceDir: sourcePath, targetDir: targetPath, name: child, logicalDir: logicalName });
      }
      return;
    }
  }
  const target = canonicalPathSync({ path: sourcePath });
  createFsLinkSync({ target, linkPath: targetPath });
  recordLink({ context, name: logicalName, target, kind: "root-entry" });
}

/**
 * `.bin` is a real directory of per-executable links. A wholesale link would let `.bin/<cli>` (a relative link into
 * the developer's node_modules) reach the developer's workspace source; executables whose real file lives in the
 * developer's own source tree are re-pointed at the worktree's copy instead.
 */
function linkBinDirectory({ context, sourceDir, targetDir, logicalDir }: { context: LinkContext; sourceDir: string; targetDir: string; logicalDir: string }): void {
  mkdirSync(targetDir, { recursive: true });
  const repoReal = canonicalPathSync({ path: context.repoPath });
  for (const name of readdirSync(sourceDir)) {
    const sourcePath = join(sourceDir, name);
    const targetPath = join(targetDir, name);
    const logicalName = posix.join(logicalDir, name);
    let real: string;
    try {
      real = canonicalPathSync({ path: sourcePath });
    } catch {
      continue; // dangling executable link
    }
    const sourceRelative = relative(repoReal, real);
    if (isInside({ parent: repoReal, child: real }) && !sourceRelative.split(sep).includes("node_modules")) {
      const inWorktree = join(context.worktreePath, sourceRelative);
      if (existsSync(inWorktree)) {
        const target = relative(dirname(targetPath), inWorktree);
        createFsLinkSync({ target, linkPath: targetPath });
        recordLink({ context, name: logicalName, target: toPortablePath({ path: target }), kind: "workspace-package" });
      }
      continue;
    }
    createFsLinkSync({ target: real, linkPath: targetPath });
    recordLink({ context, name: logicalName, target: real, kind: "root-entry" });
  }
}

/**
 * Creates `<worktree>/<dir>/node_modules` as a REAL directory whose entries are per-entry symlinks into the developer's
 * installed tree (P0: a whole-directory link makes workspace packages resolve to the developer's tree and is unsafe).
 * Workspace packages link back into the worktree. Tool caches are not linked so nothing is written through a link.
 * Never installs or upgrades anything.
 */
export async function linkDependencies({
  repoPath,
  worktreePath,
  commitSha,
  now,
}: {
  repoPath: string;
  worktreePath: string;
  commitSha: string;
  now: () => Date;
}): Promise<DependencyLinkOutcome> {
  const { manifestDirs, installedDirs: dirs } = await listPackageDirs({ repoPath, commitSha });
  if (dirs.length === 0) {
    return { status: "none", links: [] };
  }
  const mismatch = await manifestsMatchCommit({ repoPath, commitSha, dirs: manifestDirs });
  if (mismatch !== null) {
    return { status: "incompatible", links: [], reason: mismatch };
  }
  const context: LinkContext = { repoPath: resolve(repoPath), worktreePath: resolve(worktreePath), links: [], now };
  for (const dir of dirs) {
    const sourceDir = join(repoPath, dir, "node_modules");
    const targetDir = join(worktreePath, dir, "node_modules");
    if (existsSync(targetDir)) {
      return { status: "incompatible", links: context.links, reason: `${posix.join(dir, "node_modules")} is already tracked in the checkout` };
    }
    mkdirSync(targetDir, { recursive: true });
    for (const name of readdirSync(sourceDir)) {
      if (WRITABLE_CACHE_ENTRIES.includes(name) || (name.startsWith(".") && name !== ".bin")) {
        continue;
      }
      if (name === ".bin") {
        linkBinDirectory({ context, sourceDir: join(sourceDir, name), targetDir: join(targetDir, name), logicalDir: posix.join(dir, "node_modules", name) });
        continue;
      }
      linkEntry({ context, sourceDir, targetDir, name, logicalDir: posix.join(dir, "node_modules") });
    }
  }
  return { status: "linked", links: context.links };
}

/** Test/diagnostic helper: where a link in the worktree points (absolute), or null when it is not a symlink. */
export function readLinkTarget({ linkPath }: { linkPath: string }): string | null {
  try {
    // Windows junctions read back as absolute (possibly `\\?\`-prefixed) paths; relative links resolve against the link.
    return normalizeFsPath({ path: resolve(dirname(linkPath), readlinkSync(linkPath)) });
  } catch {
    return null;
  }
}
