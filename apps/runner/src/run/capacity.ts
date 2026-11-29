import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CapacityResultSchema } from "@sentra/contracts";
import type {
  CapacityBudgets,
  CapacityResult,
  CapacityTier,
  Machine,
  ProfileRef,
  TierMeasurement,
} from "@sentra/contracts";
import { writeJsonAtomic } from "./run-folder";

/** Ramp from `demo-profiles.md`. 50 is only ever tested by measurement, never inferred. */
export const STANDARD_TIERS: readonly number[] = [1, 2, 5, 10, 20, 50];
export const HARD_SLOT_CEILING = 50;
/** A tier needs at least this many telemetry samples to count as measured. */
export const MIN_TELEMETRY_SAMPLES = 2;

/** Budgets used only to describe an uncalibrated artifact. A calibration request supplies its own. */
export const PLACEHOLDER_BUDGETS: CapacityBudgets = {
  maxPeakRssSumMiB: 6144,
  maxMeanCpuPercent: 600,
  stageDeadlineMs: 120_000,
  actionTimeoutMs: 10_000,
  maxSwapGrowthMiB: 256,
  admissionRssHeadroom: 0.9,
};

export const UNCALIBRATED_WORKLOAD: CapacityResult["workload"] = {
  id: "uncalibrated",
  hash: "none",
  description: "No calibration has run; admission stays at one browser slot",
  fixtureId: "none",
  perExecutionSteps: 1,
};

const UNCALIBRATED_TOPOLOGY: CapacityResult["topology"] = { browserProcesses: 1, contextsPerBrowser: 1, pagesPerContext: 1 };

interface PackageJson {
  dependencies?: Record<string, string>;
}

function readPinnedPlaywright(): string {
  try {
    const manifestPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageJson;
    return manifest.dependencies?.playwright ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** Chromium version Playwright pins, readable without launching a browser. */
export function readPinnedChromiumVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const browsersPath = join(dirname(require.resolve("playwright-core")), "browsers.json");
    const manifest = JSON.parse(readFileSync(browsersPath, "utf8")) as { browsers?: Array<{ name: string; browserVersion?: string }> };
    return manifest.browsers?.find((browser) => browser.name === "chromium")?.browserVersion ?? "unknown";
  } catch {
    return "unknown";
  }
}

export interface CollectMachineParams {
  engineVersion: string;
  launchMode: Machine["launchMode"];
}

export function collectMachine({ engineVersion, launchMode }: CollectMachineParams): Machine {
  const cpus = os.cpus();
  return {
    os: os.platform(),
    osVersion: os.release(),
    arch: os.arch(),
    cpuModel: cpus[0]?.model ?? "unknown",
    logicalCpus: Math.max(1, cpus.length),
    memoryBytes: os.totalmem(),
    node: process.version,
    playwright: readPinnedPlaywright(),
    engine: "chromium",
    engineVersion,
    launchMode,
  };
}

/** Same machine, engine build, profile revisions and workload mean the same fingerprint; anything else does not. */
export function computeCapacityFingerprint({
  machine,
  profileMix,
  workloadHash,
}: {
  machine: Machine;
  profileMix: ProfileRef[];
  workloadHash: string;
}): string {
  const material = JSON.stringify({
    machine: {
      os: machine.os,
      osVersion: machine.osVersion,
      arch: machine.arch,
      cpuModel: machine.cpuModel,
      logicalCpus: machine.logicalCpus,
      memoryBytes: machine.memoryBytes,
      node: machine.node,
      playwright: machine.playwright,
      engine: machine.engine,
      engineVersion: machine.engineVersion,
      launchMode: machine.launchMode,
    },
    profiles: [...profileMix].map((ref) => `${ref.id}@${ref.revision}:${ref.resolvedHash}`).sort(),
    workloadHash,
  });
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

export interface UncalibratedCapacityParams {
  runId: string;
  requestedCeiling: number;
  machine: Machine;
  profileMix: ProfileRef[];
  now: Date;
}

/** `capacity.json` before any calibration: no tiers, one validated slot, one effective slot. */
export function createUncalibratedCapacity({ runId, requestedCeiling, machine, profileMix, now }: UncalibratedCapacityParams): CapacityResult {
  return CapacityResultSchema.parse({
    runId,
    measuredAt: now.toISOString(),
    requestedCeiling,
    hardCeiling: HARD_SLOT_CEILING,
    tiers: [],
    validatedSlots: 1,
    effectiveSlots: 1,
    machine,
    profileMix,
    fingerprint: computeCapacityFingerprint({ machine, profileMix, workloadHash: UNCALIBRATED_WORKLOAD.hash }),
    workload: UNCALIBRATED_WORKLOAD,
    topology: UNCALIBRATED_TOPOLOGY,
    budgets: PLACEHOLDER_BUDGETS,
    unsupportedTelemetry: [],
  });
}

export function validatedTierSlots({ capacity }: { capacity: CapacityResult }): number[] {
  return capacity.tiers.filter((tier) => tier.status === "validated").map((tier) => tier.slots).sort((left, right) => left - right);
}

/**
 * Admission limit a stored capacity artifact permits right now. A fingerprint that does not match the
 * current machine/engine/profile mix/workload reuses nothing (one slot), and requesting 50 never means 50.
 * Recomputed from the tiers, not read from the stored `effectiveSlots`.
 */
export function effectiveSlotsFor({
  capacity,
  currentFingerprint,
  requestedSlots,
}: {
  capacity: CapacityResult;
  currentFingerprint: string;
  requestedSlots: number;
}): number {
  if (capacity.fingerprint !== currentFingerprint) {
    return 1;
  }
  const validated = validatedTierSlots({ capacity });
  const highestValidated = validated.length > 0 ? Math.max(...validated) : 1;
  return Math.max(1, Math.min(requestedSlots, capacity.requestedCeiling, highestValidated, capacity.hardCeiling));
}

/** Standard tiers up to the ceiling, plus the ceiling itself when it is not a standard tier. */
export function planTierSlots({ requestedCeiling }: { requestedCeiling: number }): number[] {
  const ceiling = Math.max(1, Math.min(HARD_SLOT_CEILING, Math.floor(requestedCeiling)));
  const tiers = STANDARD_TIERS.filter((slots) => slots <= ceiling);
  return tiers.includes(ceiling) ? [...tiers] : [...tiers, ceiling];
}

export type TierVerdict = { status: "validated" } | { status: "failed"; reason: string };

/**
 * Pass/fail for one measured tier, against budgets fixed before the run. Mirrors the contract's
 * validation rules; unsupported telemetry never validates.
 */
export function evaluateTier({ measured, slots, budgets }: { measured: TierMeasurement; slots: number; budgets: CapacityBudgets }): TierVerdict {
  if (measured.peakContexts < slots) {
    return { status: "failed", reason: `only ${measured.peakContexts} contexts were open at once; the tier needs ${slots}` };
  }
  if (measured.executions < slots) {
    return { status: "failed", reason: `${measured.executions} executions ran; the tier needs at least ${slots}` };
  }
  if (measured.failed > 0 || measured.timeouts > 0 || measured.passed !== measured.executions) {
    return { status: "failed", reason: `${measured.failed} failed and ${measured.timeouts} timed out of ${measured.executions} executions` };
  }
  if (measured.sampleCount < MIN_TELEMETRY_SAMPLES) {
    return { status: "failed", reason: `only ${measured.sampleCount} telemetry samples; telemetry is insufficient to validate` };
  }
  if (measured.peakRssSumMiB === null || measured.meanCpuPercent === null) {
    return { status: "failed", reason: "resident-memory or CPU telemetry unavailable; a tier is never validated without it" };
  }
  if (measured.peakRssSumMiB > budgets.maxPeakRssSumMiB) {
    return { status: "failed", reason: `peak resident memory ${Math.round(measured.peakRssSumMiB)} MiB exceeds the ${budgets.maxPeakRssSumMiB} MiB budget` };
  }
  if (measured.meanCpuPercent > budgets.maxMeanCpuPercent) {
    return { status: "failed", reason: `mean CPU ${Math.round(measured.meanCpuPercent)}% exceeds the ${budgets.maxMeanCpuPercent}% budget` };
  }
  if (
    measured.swapUsedMiBBefore !== null &&
    measured.swapUsedMiBAfter !== null &&
    measured.swapUsedMiBAfter - measured.swapUsedMiBBefore > budgets.maxSwapGrowthMiB
  ) {
    return { status: "failed", reason: `swap grew by ${Math.round(measured.swapUsedMiBAfter - measured.swapUsedMiBBefore)} MiB, over the ${budgets.maxSwapGrowthMiB} MiB budget` };
  }
  return { status: "validated" };
}

export type TierAdmission = { admit: true } | { admit: false; reason: string };

/**
 * P0 admission rule: before a tier runs, project its peak RSS from the last two validated tiers
 * (previous peak + marginal MiB per added execution x added executions). Over the headroom fraction of
 * the budget means the tier stays untested. With fewer than two validated tiers there is nothing to
 * project from, so the tier runs.
 */
export function admitNextTier({
  validated,
  nextSlots,
  budgets,
}: {
  validated: Array<{ slots: number; measured: TierMeasurement }>;
  nextSlots: number;
  budgets: CapacityBudgets;
}): TierAdmission {
  const lastTwo = validated.slice(-2);
  const [earlier, latest] = lastTwo;
  if (earlier === undefined || latest === undefined) {
    return { admit: true };
  }
  const earlierPeak = earlier.measured.peakRssSumMiB;
  const latestPeak = latest.measured.peakRssSumMiB;
  if (earlierPeak === null || latestPeak === null) {
    return { admit: false, reason: "resident-memory telemetry missing; cannot project the next tier" };
  }
  const marginalPerExecution = (latestPeak - earlierPeak) / Math.max(1, latest.slots - earlier.slots);
  const projected = latestPeak + Math.max(0, marginalPerExecution) * (nextSlots - latest.slots);
  const limit = budgets.admissionRssHeadroom * budgets.maxPeakRssSumMiB;
  return projected > limit
    ? {
        admit: false,
        reason: `projected peak resident memory ${Math.round(projected)} MiB exceeds ${Math.round(limit)} MiB (${budgets.admissionRssHeadroom * 100}% of the budget); not run`,
      }
    : { admit: true };
}

export function assembleTiers({
  planned,
  measuredTiers,
  stoppedReason,
}: {
  planned: number[];
  measuredTiers: CapacityTier[];
  stoppedReason: string | null;
}): CapacityTier[] {
  const bySlots = new Map(measuredTiers.map((tier) => [tier.slots, tier]));
  return planned.map((slots): CapacityTier => {
    const measured = bySlots.get(slots);
    return measured ?? { status: "untested", slots, reason: stoppedReason ?? "not reached" };
  });
}

export interface AssembleCapacityParams {
  runId: string;
  requestedCeiling: number;
  /** Slots the run itself asked for; effective never exceeds it. */
  requestedBrowserSlots: number;
  tiers: CapacityTier[];
  machine: Machine;
  profileMix: ProfileRef[];
  workload: CapacityResult["workload"];
  topology: CapacityResult["topology"];
  budgets: CapacityBudgets;
  unsupportedTelemetry: CapacityResult["unsupportedTelemetry"];
  now: Date;
}

export function assembleCapacity({ requestedBrowserSlots, now, ...rest }: AssembleCapacityParams): CapacityResult {
  const validated = rest.tiers.filter((tier) => tier.status === "validated").map((tier) => tier.slots);
  const validatedSlots = validated.length > 0 ? Math.max(...validated) : 1;
  const fingerprint = computeCapacityFingerprint({ machine: rest.machine, profileMix: rest.profileMix, workloadHash: rest.workload.hash });
  return CapacityResultSchema.parse({
    ...rest,
    measuredAt: now.toISOString(),
    hardCeiling: HARD_SLOT_CEILING,
    validatedSlots,
    effectiveSlots: Math.max(1, Math.min(requestedBrowserSlots, rest.requestedCeiling, validatedSlots, HARD_SLOT_CEILING)),
    fingerprint,
  });
}

export function writeCapacityFile({ path, capacity }: { path: string; capacity: CapacityResult }): void {
  writeJsonAtomic({ path, value: capacity });
}
