import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { CapacityResultSchema } from "@sentra/contracts";
import type { CapacityBudgets, CapacityResult, ProfileRef } from "@sentra/contracts";
import { resolveLaunchMode } from "../browser/local-browser";
import { collectMachine, computeCapacityFingerprint, validatedTierSlots } from "./capacity";
import { sentraDirOf, writeJsonAtomic } from "./run-folder";

/** A measurement older than this is measured again. */
export const CAPACITY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 20;

interface CapacityCacheEntry {
  /** Everything the measurement depends on; a different key never reuses it. */
  key: string;
  hostname: string;
  capacity: CapacityResult;
}

export interface CapacityCacheKeyParams {
  headed: boolean;
  requestedCeiling: number;
  fixtureId: string;
  workloadHash: string;
  profileMix: ProfileRef[];
  budgets: CapacityBudgets;
}

/**
 * Machine (hostname, CPU count, total memory), real launch mode, the requested ceiling and the workload
 * inputs. The run's own requested slots are deliberately absent: a measurement made at 4 is the same
 * measurement for a later run that asks 2, and effective slots are recomputed per run from the tiers.
 */
export function capacityCacheKey({ headed, requestedCeiling, fixtureId, workloadHash, profileMix, budgets }: CapacityCacheKeyParams): string {
  const material = JSON.stringify({
    hostname: os.hostname(),
    logicalCpus: Math.max(1, os.cpus().length),
    memoryBytes: os.totalmem(),
    launchMode: resolveLaunchMode({ headed }),
    requestedCeiling,
    fixtureId,
    workloadHash,
    profiles: profileMix.map((ref) => `${ref.id}@${ref.revision}:${ref.resolvedHash}`).sort(),
    budgets,
  });
  return createHash("sha256").update(material).digest("hex").slice(0, 24);
}

function cacheFileOf({ repoPath }: { repoPath: string }): string {
  return join(sentraDirOf({ repoPath }), "capacity-cache.json");
}

/** Entries that fail to parse are dropped; an unreadable file is an empty cache. */
function readEntries({ repoPath }: { repoPath: string }): CapacityCacheEntry[] {
  try {
    const document: unknown = JSON.parse(readFileSync(cacheFileOf({ repoPath }), "utf8"));
    const rawEntries = typeof document === "object" && document !== null && "entries" in document && Array.isArray(document.entries) ? (document.entries as unknown[]) : [];
    return rawEntries.flatMap((raw): CapacityCacheEntry[] => {
      if (typeof raw !== "object" || raw === null || !("key" in raw) || !("hostname" in raw) || !("capacity" in raw)) {
        return [];
      }
      const capacity = CapacityResultSchema.safeParse(raw.capacity);
      return typeof raw.key === "string" && typeof raw.hostname === "string" && capacity.success ? [{ key: raw.key, hostname: raw.hostname, capacity: capacity.data }] : [];
    });
  } catch {
    return [];
  }
}

export interface FindCachedCapacityParams {
  repoPath: string;
  key: string;
  now: Date;
}

/** A recent, schema-valid, still-matching measurement with at least one validated tier; otherwise null. */
export function findCachedCapacity({ repoPath, key, now }: FindCachedCapacityParams): CapacityResult | null {
  const entry = readEntries({ repoPath }).find((candidate) => candidate.key === key);
  if (entry === undefined || entry.hostname !== os.hostname()) {
    return null;
  }
  const { capacity } = entry;
  if (capacity.reusedFrom !== undefined || validatedTierSlots({ capacity }).length === 0) {
    return null;
  }
  const age = now.getTime() - new Date(capacity.measuredAt).getTime();
  if (!(age >= 0 && age <= CAPACITY_CACHE_TTL_MS)) {
    return null;
  }
  const machine = collectMachine({ engineVersion: capacity.machine.engineVersion, launchMode: capacity.machine.launchMode });
  const fingerprint = computeCapacityFingerprint({ machine, profileMix: capacity.profileMix, workloadHash: capacity.workload.hash });
  return fingerprint === capacity.fingerprint ? capacity : null;
}

/** Remembers a capacity this run measured itself. Best effort: a cache that cannot be written only costs a re-measure. */
export function storeCachedCapacity({ repoPath, key, capacity }: { repoPath: string; key: string; capacity: CapacityResult }): void {
  if (validatedTierSlots({ capacity }).length === 0) {
    return;
  }
  try {
    const others = readEntries({ repoPath }).filter((entry) => entry.key !== key);
    const entries = [...others, { key, hostname: os.hostname(), capacity }].slice(-MAX_CACHE_ENTRIES);
    writeJsonAtomic({ path: cacheFileOf({ repoPath }), value: { entries } });
  } catch {
    // Never fail a run over the cache.
  }
}

/** The earlier measurement, restated for this run: tiers and `measuredAt` stay the originals, `reusedFrom` says so. */
export function reuseCapacityForRun({ cached, runId, now }: { cached: CapacityResult; runId: string; now: Date }): CapacityResult {
  return CapacityResultSchema.parse({
    ...cached,
    runId,
    reusedFrom: { runId: cached.runId, measuredAt: cached.measuredAt, reusedAt: now.toISOString() },
  });
}
