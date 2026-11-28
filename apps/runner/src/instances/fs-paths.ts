import { copyFileSync, lstatSync, realpathSync, rmdirSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const IS_WINDOWS = process.platform === "win32";

/** Windows hands back `\\?\C:\x` / `\\?\UNC\host\share` from realpath and readlink. Everything else is returned unchanged. */
function stripExtendedPrefix({ path }: { path: string }): string {
  if (!IS_WINDOWS) {
    return path;
  }
  if (path.startsWith("\\\\?\\UNC\\")) {
    return `\\\\${path.slice("\\\\?\\UNC\\".length)}`;
  }
  return path.startsWith("\\\\?\\") || path.startsWith("\\??\\") ? path.slice(4) : path;
}

/** Native-separator absolute form of an OS path (git prints `C:/x`, node prints `C:\x`). Identity on POSIX. */
export function normalizeFsPath({ path }: { path: string }): string {
  return IS_WINDOWS ? resolve(stripExtendedPrefix({ path })) : path;
}

/** Same filesystem location, as far as spelling goes: separators and case are ignored on Windows, exact match on POSIX. */
export function samePath({ left, right }: { left: string; right: string }): boolean {
  if (!IS_WINDOWS) {
    return left === right;
  }
  return normalizeFsPath({ path: left }).toLowerCase() === normalizeFsPath({ path: right }).toLowerCase();
}

/**
 * Canonical absolute path. On Windows uses the native realpath (expands 8.3 short names such as `RUNNER~1`,
 * fixes drive-letter/directory case) and drops the `\\?\` prefix; on POSIX it is `realpathSync`.
 */
export function canonicalPathSync({ path }: { path: string }): string {
  return IS_WINDOWS ? normalizeFsPath({ path: realpathSync.native(path) }) : realpathSync(path);
}

/** True when `child` is strictly below `parent` (or equal, with `allowEqual`). Different Windows drives are never inside. */
export function isPathInside({ parent, child, allowEqual = false }: { parent: string; child: string; allowEqual?: boolean }): boolean {
  const rel = relative(parent, child);
  if (rel === "") {
    return allowEqual;
  }
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** Journal/record form of a relative path: always `/`, so records do not depend on the OS that wrote them. */
export function toPortablePath({ path }: { path: string }): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

export type FsLinkOutcome = "linked" | "copied";

const LINK_FALLBACK_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP"]);

function errorCode({ error }: { error: unknown }): string | null {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : null;
}

/**
 * Makes `linkPath` resolve to `target` (absolute, or relative to the link's directory).
 * POSIX: a plain symlink, exactly as before.
 * Windows: a directory becomes a junction (needs no privilege; junctions require an absolute target). A file becomes a
 * file symlink, and when that is refused (EPERM without developer mode/admin) the file is copied instead.
 * Copies are snapshots: callers must only use this for files nothing writes through.
 */
export function createFsLinkSync({ target, linkPath }: { target: string; linkPath: string }): FsLinkOutcome {
  if (!IS_WINDOWS) {
    symlinkSync(target, linkPath);
    return "linked";
  }
  const absoluteTarget = resolve(dirname(linkPath), target);
  if (statSync(absoluteTarget).isDirectory()) {
    symlinkSync(absoluteTarget, linkPath, "junction");
    return "linked";
  }
  try {
    symlinkSync(absoluteTarget, linkPath, "file");
    return "linked";
  } catch (error) {
    const code = errorCode({ error });
    if (code === null || !LINK_FALLBACK_CODES.has(code)) {
      throw error;
    }
    copyFileSync(absoluteTarget, linkPath);
    return "copied";
  }
}

/** Removes a symlink or junction without touching what it points at. No-op for anything that is not a link. */
export function removeFsLinkSync({ linkPath }: { linkPath: string }): void {
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) {
      return;
    }
    try {
      unlinkSync(linkPath);
    } catch {
      rmdirSync(linkPath); // a directory junction on Windows: rmdir removes the junction only
    }
  } catch {
    // already gone
  }
}
