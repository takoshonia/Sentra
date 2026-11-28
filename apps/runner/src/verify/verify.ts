import { existsSync } from "node:fs";
import { readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { BaselineFileSchema, ReplayRecordSchema, ReproResultSchema, VerifyResultSchema } from "@sentra/contracts";
import type { BaselineResult, ConditionEvent, ImpactedScenario, PlanExecution, ReplayRecord, ReproResult, ScenarioAction, StepLogEntry, VerifyResult } from "@sentra/contracts";
import { parseBugNote } from "../counting/bug-notes";
import { checkAppInstance, startRunInstance, stopAppInstance } from "../instances/app-instance";
import type { AppInstanceHandle } from "../instances/app-instance";
import { computePatchFingerprint } from "../instances/patch-fingerprint";
import { createWorktree, findWorktreeEntry, removeDisposableWorktree } from "../instances/worktree";
import { readReproInputs } from "../repro/repro-inputs";
import type { ActiveRunView } from "../run/run-manager";
import { writeJsonAtomic } from "../run/run-folder";
import { readConditionEvents, readStepLog } from "../run/step-log";
import { attemptEvidenceIssues, conditionEvidenceIssues, contentHash, executeFreshRepro, fileHash, freezeInputs, inputDriftReasons, InstanceCleanupError, sameData } from "./baseline";
import type { FrozenInputs, VerificationDeps } from "./baseline";
import { selectImpactedScenarios } from "./impact";
import { geometryEvidencePath, readGeometryEvidence } from "../visual/geometry-evidence";

interface PendingVerification {
  run: ActiveRunView;
  result: VerifyResult;
  frozen: FrozenInputs;
  baseline: BaselineResult;
  baselineHash: string;
  baselinePath: string;
  before: AppInstanceHandle | null;
  after: AppInstanceHandle | null;
  evidenceHashes: Map<string, string>;
  frozenSteps: Map<string, string>;
  conditionHashes: Map<string, string>;
  replayFloor: number;
  owner: string;
  cleanup: Promise<string[]> | null;
  /** A repro attempt instance on the unpatched worktree could not be stopped; that worktree must stay journaled. */
  attemptInstanceLeaked: boolean;
  onAbort: () => void;
  processing: boolean;
  cancelled: boolean;
}
interface VerifyParams { runId: string; bugId: string }
interface InvalidationReason { reason: string }
interface RecordScenariosParams extends VerifyParams { replays: ReplayRecord[] }
interface ReproPairParams { before: ReproResult[]; after: ReproResult[]; bugId: string; own: boolean }
interface ReplayValidationParams { pending: PendingVerification; record: ReplayRecord; execution: PlanExecution; steps: StepLogEntry[]; events: ConditionEvent[] }
interface CheckedReplay { issues: string[]; failureFingerprint: string | null }
const now = (): Date => new Date();
const stepKey = (entry: StepLogEntry): string => `${entry.sessionId}:${entry.stepIndex}`;

/** Equal errors are not equality of valid observations. Each side needs two fresh, stable results. */
export function reproPairIssues({ before, after, bugId, own }: ReproPairParams): string[] {
  const all = [...before, ...after];
  const issues: string[] = [];
  if (before.length !== 2 || after.length !== 2) issues.push(`${bugId}: two attempts per side are required`);
  if (new Set(all.map((attempt) => attempt.attemptId)).size !== all.length) issues.push(`${bugId}: attempts are not independent`);
  if (all.some((attempt) => !ReproResultSchema.safeParse(attempt).success)) issues.push(`${bugId}: malformed repro evidence`);
  if (all.some((attempt) => attempt.bugId !== bugId || !["bug-present", "bug-absent"].includes(attempt.outcome) || attempt.executionErrorReason !== null || attempt.completionMarker.status !== "valid" || attempt.setupState !== "ready")) issues.push(`${bugId}: invalid, blocked or error repro outcome`);
  if (before.some((attempt) => attempt.target !== "worktree-before") || after.some((attempt) => attempt.target !== "worktree-after")) issues.push(`${bugId}: wrong repro side`);
  const fixtures = all.flatMap((attempt) => attempt.fixture === null ? [] : [attempt.fixture]);
  if (fixtures.length > 0 && (fixtures.length !== all.length || new Set(fixtures.map((fixture) => fixture.resetId)).size !== fixtures.length || fixtures.some((fixture) => fixture.fixtureId !== fixtures[0]?.fixtureId || fixture.stateSeed !== fixtures[0]?.stateSeed))) issues.push(`${bugId}: missing or reused fixture reset/seed identity`);
  const first = all[0];
  if (first !== undefined && all.some((attempt) => attempt.reproHash !== first.reproHash || attempt.engine !== first.engine || !sameData(attempt.profile, first.profile) || !sameData(attempt.faultSelectors, first.faultSelectors) || attempt.defectSignature !== first.defectSignature || attempt.expectedObservation !== first.expectedObservation || attempt.defectSignature === null || attempt.expectedObservation === null)) issues.push(`${bugId}: unstable hash/engine/profile/fault/signature/expectation`);
  if (own) {
    if (before.some((attempt) => attempt.outcome !== "bug-present") || after.some((attempt) => attempt.outcome !== "bug-absent")) issues.push(`${bugId}: own repro must demonstrate defect before and expected behavior after`);
  } else if (first !== undefined && all.some((attempt) => attempt.outcome !== first.outcome)) issues.push(`${bugId}: another authored repro changed outcome`);
  return issues;
}

/** Pure final inventory check; runtime checks add source/patch/evidence integrity before using it. */
export function verificationIssues(result: VerifyResult): string[] {
  const issues = [...result.incompleteReasons];
  if (result.reproBefore.status !== "recorded" || result.reproAfter.status !== "recorded") issues.push("Own repro evidence missing");
  else issues.push(...reproPairIssues({ before: result.reproBefore.attempts, after: result.reproAfter.attempts, bugId: result.bugId, own: true }));
  for (const bugId of result.otherRepros.requiredBugIds) {
    const checks = result.otherRepros.results.filter((entry) => entry.bugId === bugId);
    if (checks.length !== 1 || checks[0] === undefined) issues.push(`${bugId}: missing or duplicate other-repro result`);
    else issues.push(...reproPairIssues({ before: checks[0].before, after: checks[0].after, bugId, own: false }));
  }
  if (result.otherRepros.results.some((entry) => !result.otherRepros.requiredBugIds.includes(entry.bugId))) issues.push("Unexpected other-repro result");
  if (result.impactedScenarios.length === 0 || !result.impactedScenarios.some((entry) => entry.ownScenario)) issues.push("Required inventory omits the bug's own scenarios");
  if (new Set(result.impactedScenarios.map((entry) => entry.executionKey)).size !== result.impactedScenarios.length) issues.push("Duplicate required scenario key");
  for (const scenario of result.impactedScenarios) {
    if (scenario.ownScenario) {
      if (scenario.baselineStatus !== "FAIL" || scenario.patchedStatus !== "PASS" || scenario.baselineDefectSignature === null) issues.push(`${scenario.executionKey}: own scenario needs valid FAIL/PASS`);
    } else if (!(scenario.baselineStatus === "PASS" && scenario.patchedStatus === "PASS") && !(scenario.baselineStatus === "FAIL" && scenario.patchedStatus === "FAIL" && scenario.baselineDefectSignature !== null && scenario.baselineDefectSignature === scenario.patchedDefectSignature)) issues.push(`${scenario.executionKey}: missing, blocked, skipped or regressed scenario replay`);
  }
  return [...new Set(issues)];
}

async function captureStepEvidence(pending: PendingVerification, entries: StepLogEntry[]): Promise<string[]> {
  const issues: string[] = [];
  const root = await realpath(pending.run.paths.runFolder);
  for (const entry of entries) {
    const key = stepKey(entry);
    const hash = contentHash(JSON.stringify(entry));
    const previous = pending.frozenSteps.get(key);
    if (previous !== undefined && previous !== hash) issues.push(`Step evidence changed: ${key}`);
    pending.frozenSteps.set(key, hash);
    if (entry.screenshot.status !== "captured") { issues.push(`Screenshot missing: ${key}`); continue; }
    try {
      const path = await realpath(entry.screenshot.path);
      const local = relative(root, path);
      if (isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) throw new Error("Screenshot is outside run evidence");
      const bytesHash = await fileHash(path);
      const old = pending.evidenceHashes.get(path);
      if (old !== undefined && old !== bytesHash) issues.push(`Screenshot changed: ${path}`);
      pending.evidenceHashes.set(path, bytesHash);
    } catch (error) { issues.push(`Screenshot unavailable: ${String(error)}`); }
  }
  return issues;
}

function plannedActions(execution: PlanExecution): ScenarioAction[] {
  return [...execution.setup, ...execution.actions, ...execution.checks.map((check): ScenarioAction => ({ kind: "check", instruction: check.description, expectation: check.expectation }))];
}

interface PlanSequenceParams { executionKey: string; entries: StepLogEntry[]; expected: ScenarioAction[]; status: ReplayRecord["status"] }
/** Replayed steps must be the plan's own setup/actions/checks in order; a PASS needs every planned expectation met (null is not met). */
function planSequenceIssues({ executionKey, entries, expected, status }: PlanSequenceParams): string[] {
  const issues: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const action = expected[index];
    if (action === undefined || action.kind !== entry.actionKind || action.instruction !== entry.instruction || !sameData(action.expectation, entry.expectation)) issues.push(`${executionKey}: setup/action/check sequence differs from plan`);
    else if (status === "PASS" && action.expectation !== undefined && entry.expectationMet !== true) issues.push(`${executionKey}: planned expectation at step ${index} is not met`);
  }
  return issues;
}

async function validateReplay({ pending, record, execution, steps, events }: ReplayValidationParams): Promise<CheckedReplay> {
  const issues: string[] = [];
  if (!["PASS", "FAIL"].includes(record.status) || execution.support.status !== "supported") issues.push(`${record.executionKey}: blocked/skipped/unsupported replay`);
  const target = record.side === "baseline" ? "worktree-before" : "worktree-after";
  const handle = record.side === "baseline" ? pending.before : pending.after;
  const entries = steps.filter((entry) => entry.attemptId === record.attemptId && entry.executionKey === record.executionKey);
  if (entries.length === 0 || handle === null) return { issues: [`${record.executionKey}: missing step evidence or owned replay instance`], failureFingerprint: null };
  const afterStart = new Set(steps.slice(pending.replayFloor).map(stepKey));
  const sessions = new Set(entries.map((entry) => entry.sessionId));
  if (sessions.size !== 1) issues.push(`${record.executionKey}: attempt spans multiple contexts`);
  for (const [index, entry] of entries.entries()) {
    if (!afterStart.has(stepKey(entry)) || entry.stepIndex !== index || entry.runId !== pending.run.config.runId || entry.targetInstance !== target || entry.purpose !== "test" || entry.inRepro || entry.scenarioKey !== execution.executionKey || entry.scenarioId !== execution.scenarioId || entry.engine !== execution.engine || !sameData(entry.profile, { id: execution.profile.id, revision: execution.profile.revision, resolvedHash: execution.profile.resolvedHash })) issues.push(`${record.executionKey}: stale/mismatched replay identity`);
    try {
      if (entry.transportUrl === null || new URL(entry.transportUrl).origin !== new URL(handle.baseUrl).origin) issues.push(`${record.executionKey}: replay did not use the owned ${record.side} instance`);
    } catch { issues.push(`${record.executionKey}: invalid transport URL`); }
    if (!sameData(entry.viewport, execution.profile.screen.viewport)) issues.push(`${record.executionKey}: replay viewport differs from frozen profile`);
    if (entry.errorText !== null) issues.push(`${record.executionKey}: action/screenshot error is not valid regression evidence`);
    if (entry.errors.some((error) => !error.injected && /blocked by origin policy|unshaped page/i.test(error.text))) issues.push(`${record.executionKey}: blocked navigation or unshaped page`);
    for (const axis of ["screen", "network", "api", "cpu", "cache"] as const) if (!entry.conditions.some((condition) => condition.axis === axis && condition.applied !== null && condition.status !== "not-applied" && condition.status !== "armed")) issues.push(`${record.executionKey}: missing applied ${axis} settings`);
  }
  const last = entries.at(-1);
  if (last === undefined || !last.conditions.some((condition) => condition.axis === "user" && condition.applied !== null && condition.status !== "armed" && condition.status !== "not-applied")) issues.push(`${record.executionKey}: user behavior was not applied`);
  const conditions = events.filter((event) => event.attemptId === record.attemptId);
  for (const event of conditions) pending.conditionHashes.set(event.id, contentHash(JSON.stringify(event)));
  issues.push(...conditionEvidenceIssues({ events: conditions, execution, attemptId: record.attemptId, executionKey: execution.executionKey }));
  const context = pending.run.journal.snapshot().contexts.find((entry) => entry.id === entries[0]?.sessionId || entry.attemptId === record.attemptId);
  if (context === undefined || context.closedAt === null) issues.push(`${record.executionKey}: fresh closed replay context is unproven`);
  if (execution.fixture.required) {
    const fixture = execution.fixture;
    const fixtures = pending.run.journal.snapshot().fixtureInstances.filter((entry) => entry.attemptId === record.attemptId && entry.stateSeed === fixture.stateSeed && entry.port === handle.port);
    if (fixtures.length !== 1) issues.push(`${record.executionKey}: independent seeded fixture state is unproven`);
  }
  const failures = entries.filter((entry) => entry.expectationMet === false);
  if (entries.some((entry) => entry.agent !== execution.agent)) issues.push(`${record.executionKey}: step agent differs from the planned execution agent`);
  if (execution.agent === "visual") {
    const planned = [...execution.setup, ...execution.actions];
    const geometry = entries.at(-1);
    const preparation = entries.slice(0, -1);
    issues.push(...planSequenceIssues({ executionKey: record.executionKey, entries: preparation, expected: planned, status: record.status }));
    if (preparation.length !== planned.length) issues.push(`${record.executionKey}: incomplete scenario step inventory`);
    if (geometry === undefined || geometry.actionKind !== "snapshot" || !geometry.instruction.startsWith("Visual geometry check at ")) issues.push(`${record.executionKey}: missing deterministic target-side geometry evidence`);
    else {
      const marker = readGeometryEvidence({ path: geometryEvidencePath({ visualDir: pending.run.paths.visualDir }) }).filter((entry) => entry.runId === pending.run.config.runId && entry.executionKey === record.executionKey && entry.attemptId === record.attemptId && entry.sessionId === geometry.sessionId && entry.stepIndex === geometry.stepIndex);
      const marked = marker[0];
      if (marker.length !== 1 || marked === undefined) issues.push(`${record.executionKey}: geometry step was not written by the visual executor`);
      else {
        let sameOrigin = false;
        try { sameOrigin = marked.targetOrigin === new URL(handle.baseUrl).origin; } catch { sameOrigin = false; }
        if (marked.targetInstance !== target || !sameOrigin) issues.push(`${record.executionKey}: geometry evidence is not from the owned ${record.side} instance`);
        if (marked.profileHash !== execution.profile.resolvedHash || marked.viewportWidth !== execution.profile.screen.viewport.width) issues.push(`${record.executionKey}: geometry viewport/profile differs from the plan`);
        if (!geometry.instruction.startsWith(`Visual geometry check at ${marked.viewportWidth}px (layout ${marked.layoutWidth}px): `)) issues.push(`${record.executionKey}: geometry step does not match its evidence record`);
        const clean = marked.issueCount === 0;
        if (clean !== geometry.instruction.endsWith(": no issues")) issues.push(`${record.executionKey}: geometry step disagrees with its evidence record`);
        if ((record.status === "PASS") !== clean) issues.push(`${record.executionKey}: geometry verdict disagrees with replay claim`);
      }
    }
  } else {
    const expected = plannedActions(execution);
    issues.push(...planSequenceIssues({ executionKey: record.executionKey, entries, expected, status: record.status }));
    const failedAction = entries.findIndex((entry) => entry.expectationMet === false && entry.actionKind !== "check");
    const expectedCount = failedAction >= 0 ? failedAction + 1 : expected.length;
    if (entries.length !== expectedCount) issues.push(`${record.executionKey}: incomplete scenario step inventory`);
    if ((record.status === "PASS") !== (failures.length === 0)) issues.push(`${record.executionKey}: assertion evidence disagrees with replay claim`);
  }
  if (record.status === "FAIL") {
    const known = pending.frozen.triage.results.filter((entry) => entry.outcome === "confirmed" && entry.executionKey === record.executionKey && entry.defectSignature === record.defectSignature);
    if (record.defectSignature === null || known.length === 0) issues.push(`${record.executionKey}: FAIL has no matching frozen defect signature`);
  } else if (record.defectSignature !== null) issues.push(`${record.executionKey}: PASS must not claim a defect`);
  issues.push(...await captureStepEvidence(pending, entries));
  const fingerprintOf = (entries: StepLogEntry[]): string => contentHash(JSON.stringify(execution.agent === "visual" ? entries.filter((entry) => entry.instruction.startsWith("Visual geometry check at ")).map((entry) => entry.instruction) : entries.filter((entry) => entry.expectationMet === false).map((entry) => ({ kind: entry.actionKind, instruction: entry.instruction, expectation: entry.expectation }))));
  const fingerprint = record.status === "FAIL" ? fingerprintOf(entries) : null;
  if (record.status === "FAIL") {
    const initial = steps.filter((entry) => entry.executionKey === execution.executionKey && entry.purpose === "test" && entry.targetInstance === "dev" && !entry.inRepro && pending.frozenSteps.has(stepKey(entry)));
    const firstAttempt = initial[0]?.attemptId;
    const original = initial.filter((entry) => entry.attemptId === firstAttempt);
    if (original.length === 0 || fingerprintOf(original) !== fingerprint) issues.push(`${record.executionKey}: failure does not match frozen initial assertion/geometry evidence`);
  }
  return { issues, failureFingerprint: fingerprint };
}

export interface FrozenEvidenceCheckParams { stepHashes: Map<string, string>; screenshotHashes: Map<string, string>; steps: StepLogEntry[] }
export async function frozenEvidenceIssues({ stepHashes, screenshotHashes, steps }: FrozenEvidenceCheckParams): Promise<string[]> {
  const issues: string[] = [];
  for (const [key, hash] of stepHashes) {
    const matching = steps.filter((entry) => stepKey(entry) === key);
    if (matching.length !== 1 || contentHash(JSON.stringify(matching[0])) !== hash) issues.push(`Frozen step evidence changed/missing: ${key}`);
  }
  for (const [path, hash] of screenshotHashes) if (await fileHash(path).catch(() => "missing") !== hash) issues.push(`Frozen screenshot changed/missing: ${path}`);
  return issues;
}

interface BugStatusParams { path: string; bugId: string; status: "fixed" | "unverified" }
async function updateBugStatus({ path, bugId, status }: BugStatusParams): Promise<void> {
  const text = await readFile(path, "utf8");
  const parsed = parseBugNote({ text });
  if (parsed.kind !== "bug" || parsed.frontmatter.id !== bugId) throw new Error("Bug note identity changed");
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text.replace(/^status: (open|fixed|unverified)$/m, `status: ${status}`), "utf8");
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => undefined); }
}

/** One instance shared by both verify handlers. Only this coordinator may finalize the frozen inventory. */
export class VerificationCoordinator {
  private pending: PendingVerification | null = null;
  constructor(private readonly deps: VerificationDeps) {}

  private path(run: ActiveRunView, bugId: string): string { return join(run.paths.verifyDir, `${bugId}.json`); }
  private persist(pending: PendingVerification): void { writeJsonAtomic({ path: this.path(pending.run, pending.result.bugId), value: VerifyResultSchema.parse(pending.result) }); }

  private async integrity(pending: PendingVerification): Promise<string[]> {
    const issues = await inputDriftReasons(pending.run, pending.frozen);
    const baselineHash = await fileHash(pending.run.paths.baselineJson).catch(() => "missing");
    if (baselineHash !== pending.baselineHash) issues.push("Frozen baseline artifact changed");
    const drift = await this.deps.runs.checkSourceDrift({ runId: pending.run.config.runId });
    if (!drift.ok || drift.result.drifted) issues.push("Developer source changed since preflight");
    const patch = await computePatchFingerprint({ worktreePath: pending.result.worktreePath, recordedCommit: pending.run.config.commitSha });
    if (!patch.ok || patch.patch.headMoved || patch.patch.fingerprint !== pending.result.patchFingerprint) issues.push("Patch/HEAD changed while verification was running");
    if (pending.baselinePath !== "") {
      const clean = await computePatchFingerprint({ worktreePath: pending.baselinePath, recordedCommit: pending.run.config.commitSha });
      if (!clean.ok || !clean.patch.empty || clean.patch.headMoved) issues.push("Unpatched verification worktree changed");
    }
    if (!pending.run.limits.admitWork().admitted || pending.cancelled) issues.push("Run stopped or verification deadline exceeded");
    return issues;
  }

  private cleanup(pending: PendingVerification): Promise<string[]> {
    if (pending.cleanup !== null) return pending.cleanup;
    pending.cleanup = (async (): Promise<string[]> => {
      const issues: string[] = [];
      let beforeStopped = !pending.attemptInstanceLeaked;
      for (const handle of [pending.before, pending.after]) {
        if (handle === null) continue;
        try {
          const stopped = await stopAppInstance({ journal: pending.run.journal, handle, now });
          if (!stopped.stopped) { issues.push(`Instance cleanup failed: ${stopped.reason}`); if (handle === pending.before) beforeStopped = false; }
        } catch (error) { issues.push(`Instance cleanup failed: ${String(error)}`); if (handle === pending.before) beforeStopped = false; }
      }
      if (pending.baselinePath !== "" && beforeStopped) {
        try {
          const removed = await removeDisposableWorktree({ journal: pending.run.journal, repoPath: pending.run.config.repoPath, runId: pending.run.config.runId, path: pending.baselinePath });
          if (!removed.removed) issues.push(`Disposable worktree cleanup failed: ${removed.reason}`);
          else pending.baselinePath = "";
        } catch (error) { issues.push(`Disposable worktree cleanup failed: ${String(error)}`); }
      } else if (!beforeStopped) issues.push("Disposable worktree remains journaled because its process could not be stopped safely");
      return issues;
    })();
    return pending.cleanup;
  }

  private async finish(pending: PendingVerification, reasons: string[]): Promise<VerifyResult> {
    pending.run.limits.signal.removeEventListener("abort", pending.onAbort);
    reasons.push(...await this.cleanup(pending));
    try {
      const steps = await readStepLog({ path: pending.run.paths.stepsJsonl });
      reasons.push(...await frozenEvidenceIssues({ stepHashes: pending.frozenSteps, screenshotHashes: pending.evidenceHashes, steps }));
      const events = await readConditionEvents({ path: pending.run.paths.conditionsJsonl });
      for (const [id, hash] of pending.conditionHashes) {
        const matches = events.filter((event) => event.id === id);
        if (matches.length !== 1 || contentHash(JSON.stringify(matches[0])) !== hash) reasons.push(`Frozen condition evidence changed/missing: ${id}`);
      }
    } catch (error) { reasons.push(`Final evidence check failed: ${String(error)}`); }
    try { reasons.push(...await this.integrity(pending)); }
    catch (error) { reasons.push(`Final integrity check failed: ${String(error)}`); }
    if (pending.result.reproBefore.status === "recorded" && pending.result.reproBefore.attempts.length === 0) pending.result.reproBefore = { status: "missing", reason: "No completed before attempt" };
    if (pending.result.reproAfter.status === "recorded" && pending.result.reproAfter.attempts.length === 0) pending.result.reproAfter = { status: "missing", reason: "No completed after attempt" };
    if (pending.cancelled || !pending.run.limits.admitWork().admitted) reasons.push("Run cancelled/deadline exceeded");
    pending.result.incompleteReasons = [...new Set([...pending.result.incompleteReasons, ...reasons])];
    if (pending.result.incompleteReasons.length === 0) {
      const candidate: VerifyResult = { ...pending.result, state: { status: "verified" } };
      const parsed = VerifyResultSchema.safeParse(candidate);
      if (!parsed.success) pending.result.incompleteReasons.push(...parsed.error.issues.map((issue) => issue.message));
    }
    pending.result.state = pending.result.incompleteReasons.length === 0 ? { status: "verified" } : { status: "unverified", reason: pending.result.incompleteReasons.join("; ") };
    try {
      const note = pending.frozen.notes.get(pending.result.bugId);
      if (note === undefined) throw new Error("Bug note missing");
      await updateBugStatus({ path: note.path, bugId: pending.result.bugId, status: pending.result.state.status === "verified" ? "fixed" : "unverified" });
    } catch (error) {
      pending.result.incompleteReasons.push(`Bug status update failed: ${String(error)}`);
      pending.result.state = { status: "unverified", reason: pending.result.incompleteReasons.join("; ") };
    }
    try { this.persist(pending); }
    finally { if (this.pending === pending) this.pending = null; this.deps.gate.release(pending.owner); }
    return pending.result;
  }

  private async invalidateSaved({ runId, bugId, reason }: VerifyParams & InvalidationReason): Promise<VerifyResult | null> {
    if (!/^SN-[1-9]\d*$/.test(bugId)) return null;
    const location = this.deps.runs.locateRun({ runId });
    if (location === null) return null;
    const path = join(location.paths.verifyDir, `${bugId}.json`);
    if (!existsSync(path)) return null;
    const result = VerifyResultSchema.parse(JSON.parse(await readFile(path, "utf8")));
    // Only an abandoned awaiting-scenarios checkpoint may be downgraded; a final verdict is never rewritten by a repeat or rejected call.
    if (result.state.status !== "awaiting-scenarios") return null;
    result.incompleteReasons = [...new Set([...result.incompleteReasons, reason])];
    result.state = { status: "unverified", reason: result.incompleteReasons.join("; ") };
    writeJsonAtomic({ path, value: VerifyResultSchema.parse(result) });
    for (const name of await readdir(location.paths.bugsDir)) {
      if (!name.endsWith(".md")) continue;
      const notePath = join(location.paths.bugsDir, name);
      const note = parseBugNote({ text: await readFile(notePath, "utf8") });
      if (note.kind === "bug" && note.frontmatter.id === bugId) await updateBugStatus({ path: notePath, bugId, status: "unverified" });
    }
    return result;
  }

  async start({ runId, bugId }: VerifyParams): Promise<VerifyResult> {
    if (!/^SN-[1-9]\d*$/.test(bugId)) throw new Error("Invalid bug id");
    if (this.pending?.run.config.runId === runId && this.pending.result.bugId === bugId && !this.pending.processing) return this.pending.result;
    const owner = `verify-${runId}-${bugId}`;
    if (!this.deps.gate.acquire(owner)) throw new Error("Baseline/verification is already active");
    let pending: PendingVerification | null = null;
    try {
      const admission = this.deps.runs.admitWork({ runId });
      if (!admission.ok) throw new Error(admission.error.message);
      const run = this.deps.runs.activeRunView({ runId });
      if (run === null) throw new Error("Run is not active");
      const savedPath = this.path(run, bugId);
      if (existsSync(savedPath) && VerifyResultSchema.parse(JSON.parse(await readFile(savedPath, "utf8"))).state.status === "verified") throw new Error(`${bugId} already has a Verified verdict; it is not re-run or downgraded`);
      const fix = findWorktreeEntry({ journal: run.journal, bugId, kind: "fix" });
      if (fix === undefined) throw new Error("No owned retained fix worktree; use worktree create after baseline eligibility");
      const baselineFile = BaselineFileSchema.parse(JSON.parse(await readFile(run.paths.baselineJson, "utf8")));
      const baseline = baselineFile.results.find((entry) => entry.bugId === bugId);
      if (baselineFile.runId !== runId || baseline === undefined) throw new Error("Baseline result missing or belongs to another run");
      const frozen = this.deps.gate.frozen(runId);
      if (frozen === undefined) throw new Error("Frozen baseline checkpoint unavailable after restart; rerun eligibility before allocating fixes");
      const baselineEvidence = this.deps.gate.frozenEvidence(runId);
      if (baselineEvidence === undefined) throw new Error("Frozen baseline evidence checkpoint is missing");
      const patch = await computePatchFingerprint({ worktreePath: fix.path, recordedCommit: run.config.commitSha });
      if (!patch.ok) throw new Error(patch.reason);
      const result: VerifyResult = { bugId, worktreePath: fix.path, patchFingerprint: patch.patch.fingerprint, changedFiles: patch.patch.changedFiles, reproBefore: { status: "missing", reason: "Checks not completed" }, reproAfter: { status: "missing", reason: "Checks not completed" }, otherRepros: { requiredBugIds: [...frozen.reproHashes.keys()].filter((id) => id !== bugId).sort(), results: [] }, impactedScenarios: [], incompleteReasons: [], state: { status: "unverified", reason: "Verification checks in progress" } };
      pending = { run, result, frozen, baseline, baselineHash: await fileHash(run.paths.baselineJson), baselinePath: "", before: null, after: null, evidenceHashes: new Map(baselineEvidence.screenshotHashes), frozenSteps: new Map(baselineEvidence.stepHashes), conditionHashes: new Map(), replayFloor: 0, owner, cleanup: null, attemptInstanceLeaked: false, onAbort: () => undefined, processing: true, cancelled: false };
      this.pending = pending;
      this.persist(pending);
      if (!baseline.eligibility.eligible) throw new Error(`Baseline ineligible: ${baseline.eligibility.reason}`);
      if (pending.baselineHash !== this.deps.gate.baselineHash(runId)) throw new Error("Baseline artifact changed since eligibility was frozen");
      if (baseline.recordedCommit !== run.config.commitSha || baseline.sourceFingerprint !== run.config.sourceFingerprint.hash || baseline.planHash !== frozen.planHash || baseline.reproHash !== frozen.reproHashes.get(bugId)) throw new Error("Baseline commit/source/plan/repro identity is stale");
      if (patch.patch.empty || patch.patch.headMoved) throw new Error("Patch is empty or worktree HEAD moved");
      const own = frozen.notes.get(bugId)?.note.frontmatter.scenarioRefs;
      if (own === undefined) throw new Error("Bug note missing");
      const ownRefs = [...new Set([...own, ...frozen.triage.results.flatMap((entry) => entry.outcome === "confirmed" && entry.bugId === bugId ? [entry.executionKey] : [])])];
      result.impactedScenarios = selectImpactedScenarios({ plan: frozen.plan, routeMap: frozen.routeMap, changedFiles: result.changedFiles, ownExecutionKeys: ownRefs, canonicalBaseUrl: run.config.appUrl }).impactedScenarios;
      this.persist(pending);
      const initialSteps = (await readStepLog({ path: run.paths.stepsJsonl })).filter((entry) => entry.purpose === "test" && entry.targetInstance === "dev" && !entry.inRepro && result.impactedScenarios.some((selected) => selected.executionKey === entry.executionKey));
      const initialEvidenceIssues = await captureStepEvidence(pending, initialSteps);
      if (initialEvidenceIssues.length > 0) throw new Error(initialEvidenceIssues.join("; "));
      const initialIntegrity = await this.integrity(pending);
      initialIntegrity.push(...await frozenEvidenceIssues({ stepHashes: pending.frozenSteps, screenshotHashes: pending.evidenceHashes, steps: await readStepLog({ path: run.paths.stepsJsonl }) }));
      if (initialIntegrity.length > 0) throw new Error(initialIntegrity.join("; "));
      const created = await createWorktree({ journal: run.journal, repoPath: run.config.repoPath, runId, name: `verify-${bugId}-${randomUUID().slice(0, 8)}`, kind: "baseline-disposable", bugId, commitSha: run.config.commitSha, now });
      if (!created.ok) throw new Error(created.reason);
      pending.baselinePath = created.path;
      if (created.dependencies.status === "incompatible") throw new Error(`Dependencies incompatible: ${created.dependencies.reason}`);
      for (const currentBugId of [bugId, ...result.otherRepros.requiredBugIds]) {
        const read = readReproInputs({ paths: run.paths, bugId: currentBugId });
        if (!read.ok) throw new Error(read.error.message);
        const before: ReproResult[] = [];
        const after: ReproResult[] = [];
        if (currentBugId === bugId) { result.reproBefore = { status: "recorded", attempts: before }; result.reproAfter = { status: "recorded", attempts: after }; }
        else result.otherRepros.results.push({ bugId: currentBugId, before, after });
        for (const side of ["worktree-before", "worktree-after"] as const) {
          for (let index = 0; index < 2; index++) {
            if (!run.limits.admitWork().admitted) throw new Error("Run stopped/deadline exceeded");
            let attempt: ReproResult;
            try { attempt = await executeFreshRepro({ run, sessions: this.deps.sessions, executor: this.deps.executor, bugId: currentBugId, target: side, worktreePath: side === "worktree-before" ? created.path : fix.path }); }
            catch (error) { if (error instanceof InstanceCleanupError && side === "worktree-before") pending.attemptInstanceLeaked = true; throw error; }
            (side === "worktree-before" ? before : after).push(attempt);
            const issues = attemptEvidenceIssues({ attempt, execution: read.inputs.execution, bugId: currentBugId, reproHash: frozen.reproHashes.get(currentBugId) ?? "missing", target: side, signature: read.inputs.defectSignature });
            if (issues.length > 0) throw new Error(issues.join("; "));
            const steps = (await readStepLog({ path: run.paths.stepsJsonl })).filter((entry) => entry.attemptId === attempt.attemptId && entry.bugId === currentBugId);
            const evidenceIssues = await captureStepEvidence(pending, steps);
            if (steps.length === 0 || steps.some((entry) => entry.errorText !== null)) evidenceIssues.push("Repro action/evidence error or no steps");
            evidenceIssues.push(...await this.integrity(pending));
            if (evidenceIssues.length > 0) throw new Error(evidenceIssues.join("; "));
          }
        }
        const pairIssues = reproPairIssues({ before, after, bugId: currentBugId, own: currentBugId === bugId });
        if (currentBugId === bugId && (before[0]?.defectSignature !== baseline.devAttempts[0]?.defectSignature || before[0]?.expectedObservation !== baseline.devAttempts[0]?.expectedObservation)) pairIssues.push("Own verification repro differs from frozen eligibility observation");
        if (pairIssues.length > 0) throw new Error(pairIssues.join("; "));
      }
      const before = await startRunInstance({ view: run, worktreePath: created.path, role: "baseline", label: `before-${bugId}`, bugId, fixture: null });
      if (!before.ok) throw new Error(before.reason);
      pending.before = before.handle;
      const after = await startRunInstance({ view: run, worktreePath: fix.path, role: "patched", label: `after-${bugId}`, bugId, fixture: null });
      if (!after.ok) throw new Error(after.reason);
      pending.after = after.handle;
      const finalIntegrity = await this.integrity(pending);
      if (finalIntegrity.length > 0) throw new Error(finalIntegrity.join("; "));
      pending.replayFloor = (await readStepLog({ path: run.paths.stepsJsonl })).length;
      result.state = { status: "awaiting-scenarios", baselinePort: before.handle.port, patchedPort: after.handle.port };
      pending.processing = false;
      const checkpoint = pending;
      pending.onAbort = (): void => {
        checkpoint.cancelled = true;
        if (!checkpoint.processing) {
          checkpoint.processing = true;
          void this.finish(checkpoint, ["Run stopped/deadline exceeded while awaiting scenarios"]).catch(() => undefined);
        }
      };
      run.limits.signal.addEventListener("abort", pending.onAbort, { once: true });
      this.persist(pending);
      if (run.limits.signal.aborted) pending.onAbort();
      // Replay start: the patch/HEAD/source/baseline identity must still match what was frozen when the instances were started.
      const replayStartIssues = await this.integrity(pending);
      if (replayStartIssues.length > 0 && !pending.processing) {
        pending.processing = true;
        return this.finish(pending, replayStartIssues);
      }
      return result;
    } catch (error) {
      if (pending !== null) return this.finish(pending, [error instanceof Error ? error.message : String(error)]);
      this.deps.gate.release(owner);
      const saved = await this.invalidateSaved({ runId, bugId, reason: error instanceof Error ? error.message : String(error) });
      if (saved !== null) return saved;
      throw error;
    }
  }

  async record({ runId, bugId, replays }: RecordScenariosParams): Promise<VerifyResult> {
    const pending = this.pending;
    if (pending === null || pending.run.config.runId !== runId || pending.result.bugId !== bugId) {
      // A persisted awaiting state without its frozen in-daemon checkpoint cannot become Verified.
      const saved = await this.invalidateSaved({ runId, bugId, reason: "No live frozen verification checkpoint; restart/missing state cannot establish verification" });
      if (saved !== null) return saved;
      throw new Error("No live verification checkpoint; missing/restarted checkpoints cannot finalize verification");
    }
    if (pending.processing) throw new Error("Verification is already processing");
    pending.processing = true;
    const issues: string[] = [];
    try {
      const saved = VerifyResultSchema.parse(JSON.parse(await readFile(this.path(pending.run, bugId), "utf8")));
      if (!sameData(saved, pending.result)) issues.push("Persisted required inventory or evidence was edited");
      issues.push(...await this.integrity(pending));
      for (const handle of [pending.before, pending.after]) {
        if (handle === null) issues.push("Owned replay instance missing");
        else { const health = await checkAppInstance({ journal: pending.run.journal, handle }); if (!health.healthy) issues.push(...health.reasons); }
      }
      const records = replays.map((record) => ReplayRecordSchema.parse(record));
      const required = new Set(pending.result.impactedScenarios.map((entry) => entry.executionKey));
      if (records.length !== required.size * 2 || new Set(records.map((entry) => `${entry.executionKey}/${entry.side}`)).size !== records.length) issues.push("Replay inventory is missing/duplicate; every required key needs both sides");
      if (records.some((entry) => !required.has(entry.executionKey))) issues.push("Unexpected replay key");
      if (new Set(records.map((entry) => entry.attemptId)).size !== records.length) issues.push("Replay attempts were reused");
      const [steps, events] = await Promise.all([readStepLog({ path: pending.run.paths.stepsJsonl }), readConditionEvents({ path: pending.run.paths.conditionsJsonl })]);
      const fingerprints = new Map<string, string | null>();
      for (const record of records) {
        const execution = pending.frozen.plan.executions.find((entry) => entry.executionKey === record.executionKey);
        if (execution === undefined) { issues.push("Replay execution missing from frozen plan"); continue; }
        const checked = await validateReplay({ pending, record, execution, steps, events });
        issues.push(...checked.issues);
        fingerprints.set(`${record.executionKey}/${record.side}`, checked.failureFingerprint);
        const selected = pending.result.impactedScenarios.find((entry) => entry.executionKey === record.executionKey);
        if (selected !== undefined) {
          if (record.side === "baseline") { selected.baselineStatus = record.status; selected.baselineDefectSignature = record.defectSignature; }
          else { selected.patchedStatus = record.status; selected.patchedDefectSignature = record.defectSignature; }
          if (selected.ownScenario && record.side === "baseline" && record.defectSignature !== pending.baseline.devAttempts[0]?.defectSignature) issues.push("Own scenario does not demonstrate the frozen original defect");
        }
      }
      for (const selected of pending.result.impactedScenarios) if (!selected.ownScenario && selected.baselineStatus === "FAIL" && fingerprints.get(`${selected.executionKey}/baseline`) !== fingerprints.get(`${selected.executionKey}/patched`)) issues.push(`${selected.executionKey}: known failure assertion/geometry changed`);
      issues.push(...await frozenEvidenceIssues({ stepHashes: pending.frozenSteps, screenshotHashes: pending.evidenceHashes, steps }));
      issues.push(...await this.integrity(pending));
      issues.push(...verificationIssues(pending.result));
    } catch (error) { issues.push(error instanceof Error ? error.message : String(error)); }
    return this.finish(pending, issues);
  }
}
