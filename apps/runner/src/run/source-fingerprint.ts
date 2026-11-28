import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { SourceFingerprintSchema } from "@sentra/contracts";
import type { SourceDriftObservation, SourceFingerprint } from "@sentra/contracts";
import { listSourceFiles } from "./repo";

/** Recorded in every fingerprint. The contract requires `.git` and `.sentra`. */
export const SOURCE_EXCLUSIONS: readonly string[] = [".git", ".sentra", "node_modules", "dist"];

const HASH_CONCURRENCY = 32;
const MISSING_MARKER = "missing";

/** path -> content hash; `missing` marks a tracked file deleted from disk. */
export type SourceManifest = Record<string, string>;

export interface ComputeFingerprintResult {
  fingerprint: SourceFingerprint;
  manifest: SourceManifest;
}

/** `path` is a git path (always "/"-separated), never an OS path. */
export function isExcludedPath({ path, exclusions }: { path: string; exclusions: readonly string[] }): boolean {
  return path.split("/").some((segment) => exclusions.includes(segment));
}

export async function hashFile({ repoPath, path }: { repoPath: string; path: string }): Promise<string> {
  const absolute = join(repoPath, path);
  try {
    const stats = await lstat(absolute);
    if (stats.isSymbolicLink()) {
      return `link:${createHash("sha256").update(await readlink(absolute)).digest("hex")}`;
    }
    if (!stats.isFile()) {
      return `other:${stats.mode.toString(8)}`;
    }
    return createHash("sha256").update(await readFile(absolute)).digest("hex");
  } catch {
    return MISSING_MARKER;
  }
}

async function buildManifest({ repoPath, exclusions }: { repoPath: string; exclusions: readonly string[] }): Promise<SourceManifest> {
  const paths = (await listSourceFiles({ repoPath })).filter((path) => !isExcludedPath({ path, exclusions })).sort();
  const manifest: SourceManifest = {};
  for (let start = 0; start < paths.length; start += HASH_CONCURRENCY) {
    const batch = paths.slice(start, start + HASH_CONCURRENCY);
    const hashes = await Promise.all(batch.map((path) => hashFile({ repoPath, path })));
    batch.forEach((path, index) => {
      manifest[path] = hashes[index] ?? MISSING_MARKER;
    });
  }
  return manifest;
}

export function hashManifest({ manifest }: { manifest: SourceManifest }): string {
  const hash = createHash("sha256");
  for (const path of Object.keys(manifest).sort()) {
    hash.update(`${path}\0${manifest[path]}\n`);
  }
  return hash.digest("hex").slice(0, 16);
}

/** Identity of the source at run start: tracked plus untracked files, explicit exclusions recorded. */
export async function computeSourceFingerprint({ repoPath }: { repoPath: string }): Promise<ComputeFingerprintResult> {
  const manifest = await buildManifest({ repoPath, exclusions: SOURCE_EXCLUSIONS });
  const fingerprint = SourceFingerprintSchema.parse({
    hash: hashManifest({ manifest }),
    includesTracked: true,
    includesUntracked: true,
    exclusions: [...SOURCE_EXCLUSIONS],
  });
  return { fingerprint, manifest };
}

export function diffManifests({ before, after }: { before: SourceManifest; after: SourceManifest }): string[] {
  const changed = new Set<string>();
  for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[path] !== after[path]) {
      changed.add(path);
    }
  }
  return [...changed].sort();
}

/** Recomputes the fingerprint with the recorded exclusions and names the paths that changed. */
export async function observeSourceDrift({
  repoPath,
  expected,
  expectedManifest,
  now,
}: {
  repoPath: string;
  expected: SourceFingerprint;
  expectedManifest: SourceManifest;
  now: Date;
}): Promise<SourceDriftObservation> {
  const manifest = await buildManifest({ repoPath, exclusions: expected.exclusions });
  const observedFingerprint = hashManifest({ manifest });
  return {
    checkedAt: now.toISOString(),
    drifted: observedFingerprint !== expected.hash,
    observedFingerprint,
    changedPaths: diffManifests({ before: expectedManifest, after: manifest }),
  };
}
