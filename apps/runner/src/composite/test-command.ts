import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { HandTestFileSchema, RunnerRequestSchema, ScenarioPlanSchema } from "@sentra/contracts";
import type {
  CapacityBudgets,
  CapacityResult,
  FixtureDeclaration,
  HandTestFile,
  PlanPreview,
  RunnerCommand,
  RunnerRequest,
  TargetMode,
  VisionUnavailableReason,
  VisionUrl,
} from "@sentra/contracts";
import { describePlanPreview } from "../commands/plan-preview";
import { runPathsFor } from "../run/run-folder";
import { isOkResponseFor, postCommand, resolveDaemonPort, startDaemon } from "./daemon-client";
import type { OkResponse } from "./daemon-client";

const DEFAULT_START_COMMAND = "node server.mjs --port {port}";
const BASELINE_PROFILE_ID = "desktop-baseline";
const MAX_DEFERRED_ROUNDS = 5;
const DEFERRED_RETRY_DELAY_MS = 500;
const SAFE_RUN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FRONT_END_DEFAULT_PORT = "5180";
const TOTAL_STEPS = 12;
const DEFAULT_SLOTS = 4;
/** Visible windows are heavy and hard to watch; headed runs never ask for more than this. */
const HEADED_SLOT_CAP = 4;
const MAX_SLOTS = 50;
const IDENTITY_TIMEOUT_MS = 3000;
/** The composite asks for the preview state this often while the dashboard is deciding. */
const PREVIEW_POLL_MS = 250;
/** Budgets from the P0 capacity findings (docs/sentra-run/teams/team-a/p0-findings.md). */
const CALIBRATION_BUDGETS: CapacityBudgets = {
  maxPeakRssSumMiB: 6144,
  maxMeanCpuPercent: 600,
  stageDeadlineMs: 120_000,
  actionTimeoutMs: 10_000,
  maxSwapGrowthMiB: 256,
  admissionRssHeadroom: 0.9,
};
const TOTALS_LINE = /^Scenario executions: .*$/m;

const USAGE = `usage: sentra-runner test <files...> --app <url> --repo <path> [--name <name>] [--startCommand '<command with {port}>'] [--slots <n>] [--headed] [--recalibrate]`;

const BOOLEAN_FLAGS: readonly string[] = ["headed", "recalibrate"];
const VALUE_FLAGS: readonly string[] = ["app", "repo", "name", "startCommand", "slots"];

interface TestOptions {
  files: string[];
  appUrl: string;
  repoPath: string;
  name: string;
  startCommand: string;
  requestedSlots: number;
  headed: boolean;
  recalibrate: boolean;
}

type ParseTestArgsResult = { kind: "ok"; options: TestOptions } | { kind: "error"; message: string };

type LoadTestsResult = { kind: "ok"; tests: HandTestFile[] } | { kind: "error"; message: string };

/** One hand-test run as a function call: the same sequence as `sentra-runner test`, without argv parsing. */
export interface RunHandTestsParams {
  tests: HandTestFile[];
  appUrl: string;
  repoPath: string;
  name: string;
  startCommand: string;
  requestedSlots: number;
  headed: boolean;
  recalibrate: boolean;
  /** `public` targets are deployed sites: never probed for a disposable fixture. Absent means local. */
  targetMode?: TargetMode;
  /** Writes stay allowed on a public target; absent keeps the runner's read-only guard. */
  allowWrites?: boolean;
  /** The start command takes PORT from the environment; the runner proves it by starting the app. */
  declaresPortEnv?: boolean;
  /** Local vision server handed to the run for healing; absent or null records null (same as old runs). */
  visionUrl?: VisionUrl | null;
  /** Why there is no `visionUrl`; absent or null records null. The CLI decides this, not the runner. */
  visionUnavailableReason?: VisionUnavailableReason | null;
  /** Print the "npm test does not triage failures" hint; only the demo composite wants it. */
  printDemoHints: boolean;
  /** Printed as `Dashboard: <url>` after a successful run; null skips the line. */
  dashboardUrl: string | null;
  /** Cap on routes the map crawl visits; absent keeps the target's own limit. */
  maxPages?: number;
  /** Customer types the generated auto-checks may use; absent means both screens. */
  autoCheckProfiles?: Array<"desktop-baseline" | "mobile-layout">;
  /** Wait up to the preview's 5 s for a dashboard decision. Absent or false approves immediately. */
  waitForPreview?: boolean;
}

export type RunHandTestsResult =
  | { kind: "ok"; runId: string; runFolder: string; reportPath: string | null; totalsLine: string | null; effectiveSlots: number }
  | { kind: "failed"; code: string; message: string; runId: string | null }
  | {
      /** The dashboard cancelled the plan preview; the run stopped as cancelled and built no report. */
      kind: "cancelled";
      runId: string;
      runFolder: string;
      reportPath: null;
      totalsLine: null;
      effectiveSlots: number;
    };

/** A runner command that answered `ok: false`, or a precondition of the composite that failed. */
class CompositeError extends Error {
  readonly code: string;

  constructor({ code, message }: { code: string; message: string }) {
    super(message);
    this.code = code;
  }
}

function baseDirectory(): string {
  return process.env.INIT_CWD ?? process.cwd();
}

function defaultRunName(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `demo-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function parseTestArgs(argv: string[]): ParseTestArgsResult {
  const files: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index] ?? "";
    if (!word.startsWith("--")) {
      files.push(word);
      continue;
    }
    const [name = "", inlineValue] = word.slice(2).split("=", 2) as [string, string | undefined];
    if (BOOLEAN_FLAGS.includes(name) && inlineValue === undefined) {
      flags.set(name, "true");
      continue;
    }
    const value = inlineValue ?? argv[(index += 1)];
    if (value === undefined) {
      return { kind: "error", message: `--${name} needs a value` };
    }
    flags.set(name, value);
  }
  const unknown = [...flags.keys()].filter((name) => ![...VALUE_FLAGS, ...BOOLEAN_FLAGS].includes(name));
  if (unknown.length > 0) {
    return { kind: "error", message: `unknown option: --${unknown.join(", --")}` };
  }
  const appUrl = flags.get("app");
  const repo = flags.get("repo");
  if (files.length === 0 || appUrl === undefined || repo === undefined) {
    return { kind: "error", message: "needs at least one test file, --app and --repo" };
  }
  const name = flags.get("name") ?? defaultRunName();
  if (!SAFE_RUN_NAME.test(name) || name.includes("..")) {
    return { kind: "error", message: `--name must match ${SAFE_RUN_NAME.source} (no ".."), got: ${name}` };
  }
  const headed = flags.get("headed") === "true" || process.env.SENTRA_HEADED === "1";
  const slotsRaw = flags.get("slots") ?? process.env.SENTRA_SLOTS ?? String(DEFAULT_SLOTS);
  const slots = Number(slotsRaw);
  if (!Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS) {
    return { kind: "error", message: `--slots / SENTRA_SLOTS must be an integer 1-${MAX_SLOTS}, got: ${slotsRaw}` };
  }
  const base = baseDirectory();
  return {
    kind: "ok",
    options: {
      files: files.map((file) => resolve(base, file)),
      appUrl,
      repoPath: resolve(base, repo),
      name,
      startCommand: flags.get("startCommand") ?? DEFAULT_START_COMMAND,
      requestedSlots: headed ? Math.min(slots, HEADED_SLOT_CAP) : slots,
      headed,
      recalibrate: flags.get("recalibrate") === "true",
    },
  };
}

function loadTests({ files }: { files: string[] }): LoadTestsResult {
  const tests: HandTestFile[] = [];
  for (const file of files) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      return { kind: "error", message: `${file}: ${error instanceof Error ? error.message : String(error)}` };
    }
    const parsed = HandTestFileSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { kind: "error", message: `${file}: ${issue?.path.join(".") || "(root)"} ${issue?.message ?? "invalid test file"}` };
    }
    tests.push(parsed.data);
  }
  return { kind: "ok", tests };
}

/** Request fields of one command (everything but the `command` discriminator). */
interface CallParams<Command extends RunnerCommand> {
  command: Command;
  fields: Omit<Extract<RunnerRequest, { command: Command }>, "command">;
}

class TestRun {
  private step = 0;

  constructor(
    private readonly port: number,
    private readonly total: number,
  ) {}

  announce(text: string): void {
    this.step += 1;
    console.log(`[${this.step}/${this.total}] ${text}`);
  }

  /** One daemon request; `ok: false` becomes a CompositeError carrying the runner's code and message. */
  async call<Command extends RunnerCommand>({ command, fields }: CallParams<Command>): Promise<OkResponse<Command>["result"]> {
    const request = RunnerRequestSchema.parse({ ...fields, command });
    const response = await postCommand({ port: this.port, request });
    if (!isOkResponseFor(response, command)) {
      if (response.ok) {
        throw new CompositeError({ code: "unexpected-reply", message: `${command} answered as ${response.command}` });
      }
      throw new CompositeError({ code: response.error.code, message: `${command}: ${response.error.message}` });
    }
    // The guard proves `response` is the ok reply of `command`; TS cannot index that union by a generic key.
    return response.result as OkResponse<Command>["result"];
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

interface DecidePreviewParams {
  run: TestRun;
  runId: string;
  decision: "approve" | "cancel";
}

/** Applies a decision; `null` when the decision would keep no execution at all (the plan stays as compiled). */
async function decidePreview({ run, runId, decision }: DecidePreviewParams): Promise<string[] | null> {
  try {
    const decided = await run.call({ command: "plan decide", fields: { runId, decision } });
    return decided.keptExecutionKeys;
  } catch (error) {
    if (error instanceof CompositeError && error.code === "plan-decision-empty") {
      console.log(`      plan preview: ${error.message}`);
      return null;
    }
    throw error;
  }
}

interface SettlePlanPreviewParams {
  run: TestRun;
  runId: string;
  preview: PlanPreview;
  /** Never true for a terminal, `--once` or CI run. */
  waitForPreview: boolean;
  now?: () => number;
}

type PlanPreviewOutcome =
  | { kind: "approved"; keptExecutionKeys: string[] | null }
  | { kind: "cancelled" };

/**
 * The bounded pause after mapping: poll the preview until the dashboard decided, or approve everything when
 * the 5 s window expires. Repeating `plan decide` after a decision returns the recorded decision, so a slow
 * dashboard can never reopen a plan.
 */
async function settlePlanPreview({ run, runId, preview, waitForPreview, now = () => Date.now() }: SettlePlanPreviewParams): Promise<PlanPreviewOutcome> {
  if (!waitForPreview) {
    return { kind: "approved", keptExecutionKeys: await decidePreview({ run, runId, decision: "approve" }) };
  }
  let current = preview;
  while (current.state === "waiting" && now() < Date.parse(current.expiresAt)) {
    await sleep(PREVIEW_POLL_MS);
    current = (await run.call({ command: "plan preview", fields: { runId } })).preview;
  }
  if (current.state === "cancelled") {
    return { kind: "cancelled" };
  }
  if (current.state === "approved") {
    return { kind: "approved", keptExecutionKeys: current.approvedExecutionKeys };
  }
  return { kind: "approved", keptExecutionKeys: await decidePreview({ run, runId, decision: "approve" }) };
}

/** Submits keys, then resubmits the ones the runner deferred behind the baseline barrier until none remain. */
async function runUntilSettled({ run, runId, executionKeys }: { run: TestRun; runId: string; executionKeys: string[] }): Promise<void> {
  let remaining = executionKeys;
  for (let round = 1; remaining.length > 0; round += 1) {
    const result = await run.call({ command: "scenario run", fields: { runId, executionKeys: remaining } });
    remaining = result.deferred.map((entry) => entry.executionKey);
    if (remaining.length === 0) {
      return;
    }
    if (round >= MAX_DEFERRED_ROUNDS) {
      const pending = result.deferred[0]?.pending.join(", ") ?? "unknown";
      throw new CompositeError({
        code: "deferred-stuck",
        message: `${remaining.length} execution(s) still deferred behind the baseline barrier after ${MAX_DEFERRED_ROUNDS} submissions (${remaining.join(", ")}); baselines pending: ${pending}`,
      });
    }
    console.log(`      ${remaining.length} execution(s) deferred behind the baseline barrier, resubmitting (${round}/${MAX_DEFERRED_ROUNDS})`);
    await sleep(DEFERRED_RETRY_DELAY_MS);
  }
}

interface SplitKeys {
  baselineKeys: string[];
  otherKeys: string[];
}

function splitExecutionKeys({ planPath, executionKeys }: { planPath: string; executionKeys: string[] }): SplitKeys {
  const plan = ScenarioPlanSchema.parse(JSON.parse(readFileSync(planPath, "utf8")));
  const baselineKeys = new Set(plan.executions.filter((execution) => execution.profile.id === BASELINE_PROFILE_ID).map((execution) => execution.executionKey));
  return {
    baselineKeys: executionKeys.filter((key) => baselineKeys.has(key)),
    otherKeys: executionKeys.filter((key) => !baselineKeys.has(key)),
  };
}

interface IdentityBody {
  fixture?: unknown;
  seed?: unknown;
}

/**
 * Calibration only runs on a declared disposable fixture. The app declares itself through `/__identity`
 * (the verification fixture does); anything else stays undeclared and keeps one slot.
 */
async function declareFixtureFromIdentity({ appUrl }: { appUrl: string }): Promise<FixtureDeclaration> {
  try {
    const response = await fetch(new URL("/__identity", appUrl), { signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS) });
    if (!response.ok) {
      return { declared: false };
    }
    const body = (await response.json()) as IdentityBody;
    if (typeof body.fixture !== "string" || body.fixture === "") {
      return { declared: false };
    }
    return {
      declared: true,
      fixtureId: body.fixture,
      instanceOwnership: "run-owned-disposable",
      stateSeed: typeof body.seed === "string" && body.seed !== "" ? body.seed : "default",
      allowedMutations: [],
    };
  } catch {
    return { declared: false };
  }
}

interface CalibrateParams {
  run: TestRun;
  runId: string;
  fixture: FixtureDeclaration;
  targetMode: TargetMode;
  requestedSlots: number;
  recalibrate: boolean;
}

interface TargetInitFields {
  targetMode?: TargetMode;
  allowWrites?: boolean;
}

interface TargetInitParams {
  targetMode: TargetMode | undefined;
  allowWrites: boolean | undefined;
}

/**
 * `run init` target fields: a local run states them only when the caller did; a public run always
 * does, with the write guard on unless the caller allowed writes.
 */
function targetInitFields({ targetMode, allowWrites }: TargetInitParams): TargetInitFields {
  if (targetMode === "public") {
    return { targetMode, allowWrites: allowWrites ?? false };
  }
  if (targetMode === undefined) {
    return {};
  }
  return allowWrites === undefined ? { targetMode } : { targetMode, allowWrites };
}

/** Runs `capacity calibrate` and prints the effective slot count. Any failure falls back to the measured cap (1) and says why. */
async function calibrateCapacity({ run, runId, fixture, targetMode, requestedSlots, recalibrate }: CalibrateParams): Promise<number> {
  if (requestedSlots === 1) {
    console.log("      effective browser slots: 1 (1 requested, calibration not needed)");
    return 1;
  }
  // A public target declares no fixture; it is calibrated read-only against the live URL instead.
  const publicReadOnly = targetMode === "public" && !fixture.declared;
  if (!fixture.declared && !publicReadOnly) {
    console.log("      calibration skipped: the app does not declare a disposable fixture (/__identity), so capacity stays unmeasured");
    console.log("      effective browser slots: 1");
    return 1;
  }
  try {
    const { capacity } = await run.call({
      command: "capacity calibrate",
      fields: {
        runId,
        fixtureId: publicReadOnly ? "public-read-only" : (fixture as Extract<FixtureDeclaration, { declared: true }>).fixtureId,
        ...(publicReadOnly ? { target: "public-read-only" as const } : {}),
        requestedCeiling: requestedSlots,
        budgets: CALIBRATION_BUDGETS,
        ...(recalibrate ? { recalibrate: true } : {}),
      },
    });
    printCalibration({ capacity, requestedSlots });
    return capacity.effectiveSlots;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.log(`      calibration failed, using the measured cap of 1 slot: ${reason}`);
    console.log("      effective browser slots: 1");
    return 1;
  }
}

function printCalibration({ capacity, requestedSlots }: { capacity: CapacityResult; requestedSlots: number }): void {
  for (const tier of capacity.tiers) {
    if (tier.status !== "validated") {
      console.log(`      tier ${tier.slots}: ${tier.status}: ${tier.reason}`);
    }
  }
  const validated = capacity.tiers.filter((tier) => tier.status === "validated").map((tier) => tier.slots);
  console.log(`      validated tiers: ${validated.length > 0 ? validated.join(", ") : "none"}`);
  if (capacity.effectiveSlots < requestedSlots) {
    console.log(`      measured cap ${capacity.effectiveSlots} is below the ${requestedSlots} requested`);
  }
  console.log(`      effective browser slots: ${capacity.effectiveSlots} (requested ${requestedSlots})`);
  const source = capacity.reusedFrom === undefined ? "measured now" : `cached from ${capacity.reusedFrom.measuredAt}`;
  console.log(`      browser capacity: ${capacity.effectiveSlots} slots (${source})`);
}

interface ExecuteParams {
  run: TestRun;
  params: RunHandTestsParams;
  onRunInitialized: (runId: string) => void;
}

interface ExecuteResult {
  runId: string;
  reportPath: string | null;
  totalsLine: string | null;
  effectiveSlots: number;
  /** The dashboard cancelled the preview; no test, triage or report ran. */
  cancelled: boolean;
}

/** Runs the whole sequence; returns the run id, the absolute report path, the totals line and the measured slots. */
async function execute({ run, params, onRunInitialized }: ExecuteParams): Promise<ExecuteResult> {
  run.announce("runner daemon");
  const daemon = await startDaemon({ port: resolveDaemonPort(), foreground: false });
  if (!daemon.ok) {
    throw new CompositeError({ code: daemon.error.code, message: daemon.error.message });
  }
  run.announce("recover stale run resources");
  await run.call({ command: "run recover", fields: { repoPath: params.repoPath } });

  run.announce(`run init (${params.name}, report-only, ${params.headed ? "headed" : "headless"}, ${params.requestedSlots} slot(s) requested)`);
  const targetMode = params.targetMode ?? "local";
  // A live site is never ours to probe or start: no `/__identity` fetch, no fixture instance.
  const fixture: FixtureDeclaration =
    targetMode === "public" ? { declared: false } : await declareFixtureFromIdentity({ appUrl: params.appUrl });
  const init = await run.call({
    command: "run init",
    fields: {
      name: params.name,
      appUrl: params.appUrl,
      repoPath: params.repoPath,
      startCommand: params.startCommand,
      ...targetInitFields({ targetMode: params.targetMode, allowWrites: params.allowWrites }),
      scope: { kind: "all" },
      mode: "report-only",
      agents: ["functional", "chaos"],
      engines: ["chromium"],
      requestedBrowserSlots: params.requestedSlots,
      fixture,
      ...(params.declaresPortEnv ? { declaresPortEnv: true } : {}),
      ...(params.headed ? { headed: true } : {}),
      visionUrl: params.visionUrl ?? null,
      visionUnavailableReason: params.visionUnavailableReason ?? null,
      ...(params.maxPages === undefined ? {} : { maxPages: params.maxPages }),
      ...(params.autoCheckProfiles === undefined ? {} : { autoCheckProfiles: params.autoCheckProfiles }),
    },
  });
  const runId = init.record.config.runId;
  onRunInitialized(runId);
  console.log(`      run ${runId}`);

  run.announce("calibrate browser capacity");
  const effectiveSlots = await calibrateCapacity({ run, runId, fixture, targetMode, requestedSlots: params.requestedSlots, recalibrate: params.recalibrate });

  run.announce("map the app");
  await run.call({ command: "run phase", fields: { runId, phase: "mapping" } });
  await run.call({ command: "map", fields: { runId } });

  run.announce(
    params.tests.length === 0
      ? "compile auto-checks from the discovered routes (no hand-written tests)"
      : `compile ${params.tests.length} hand-written test(s) into the plan`,
  );
  const compiled = await run.call({ command: "plan compile", fields: { runId, tests: params.tests } });
  const validation = await run.call({ command: "plan validate", fields: { runId } });
  if (!validation.valid) {
    throw new CompositeError({ code: "plan-invalid", message: `plan validate: ${validation.issues.join("; ")}` });
  }
  await run.call({ command: "plan render", fields: { runId } });
  console.log(`      ${compiled.executionKeys.length} execution(s): ${compiled.executionKeys.join(", ")}`);

  // Bounded pause: the dashboard may drop pages or customer types, but a terminal/CI run approves at once.
  const { preview } = await run.call({ command: "plan preview", fields: { runId } });
  console.log(`      ${describePlanPreview({ preview })}`);
  const outcome = await settlePlanPreview({ run, runId, preview, waitForPreview: params.waitForPreview === true });
  if (outcome.kind === "cancelled") {
    const reason = "plan preview cancelled in the dashboard";
    await run.call({ command: "run stop", fields: { runId, reason } });
    await run.call({ command: "run end", fields: { runId, state: "cancelled", reason } }).catch((error: unknown) => {
      console.error(`could not end run ${runId}: ${error instanceof Error ? error.message : String(error)}`);
    });
    console.log(`      run cancelled before testing; ${runPathsFor({ repoPath: params.repoPath, runId }).runFolder}`);
    return { runId, reportPath: null, totalsLine: null, effectiveSlots, cancelled: true };
  }
  const plannedKeys = outcome.keptExecutionKeys ?? compiled.executionKeys;

  run.announce("test: baseline executions first");
  await run.call({ command: "run phase", fields: { runId, phase: "testing" } });
  const { baselineKeys, otherKeys } = splitExecutionKeys({
    planPath: isAbsolute(compiled.planPath) ? compiled.planPath : resolve(params.repoPath, compiled.planPath),
    executionKeys: plannedKeys,
  });
  await runUntilSettled({ run, runId, executionKeys: baselineKeys });
  run.announce(`test: remaining profiles (up to ${effectiveSlots} in parallel)`);
  await runUntilSettled({ run, runId, executionKeys: otherKeys });

  run.announce("route coverage");
  await run.call({ command: "scenario visited", fields: { runId } });
  const testTable = await run.call({ command: "table", fields: { runId, phase: "test" } });
  console.log(`\n${testTable.markdown}\n`);

  run.announce("close phases (report-only: no model triage, no fixes)");
  await run.call({ command: "run phase", fields: { runId, phase: "triage" } });
  await run.call({ command: "run phase", fields: { runId, phase: "reproducing" } });
  await run.call({ command: "run phase", fields: { runId, phase: "reporting" } });

  run.announce("metrics and report");
  await run.call({ command: "metrics", fields: { runId } });
  let reportPath: string | null = null;
  try {
    const report = await run.call({ command: "report", fields: { runId, open: false } });
    reportPath = report.reportPath;
  } catch (error) {
    if (!(error instanceof CompositeError) || error.code !== "python-missing") {
      throw error;
    }
    console.error(`Report not built: ${error.message}`);
  }
  const finalTable = await run.call({ command: "table", fields: { runId, phase: "final" } });
  console.log(`\n${finalTable.markdown}\n`);
  const totals = TOTALS_LINE.exec(finalTable.markdown)?.[0];
  if (totals !== undefined) {
    console.log(totals);
  }
  console.log(`Browser slots: effective ${effectiveSlots}, requested ${params.requestedSlots}, ${params.headed ? "headed" : "headless"}`);
  if (params.printDemoHints) {
    console.log("npm test does not triage failures (no model). FAIL rows stay failed; npm run demo:verify triages, reproduces, fixes and verifies the coupon bug.");
  }

  run.announce("end run");
  await run.call({ command: "run end", fields: { runId, state: "finished" } });
  return { runId, reportPath: reportPath === null ? null : resolve(reportPath), totalsLine: totals ?? null, effectiveSlots, cancelled: false };
}

async function failRun({ run, runId, error }: { run: TestRun; runId: string | null; error: CompositeError }): Promise<void> {
  console.error(`FAILED [${error.code}] ${error.message}`);
  if (runId === null) {
    return;
  }
  try {
    await run.call({ command: "run end", fields: { runId, state: "failed", reason: `test composite: ${error.code}: ${error.message}`.slice(0, 500) } });
    console.error(`run ${runId} ended as failed`);
  } catch (endError) {
    console.error(`could not end run ${runId}: ${endError instanceof Error ? endError.message : String(endError)}`);
  }
}

/**
 * Runs hand-written tests end to end and returns a typed result instead of exiting. The argv command
 * (`runTestCommand`) and other workspaces (the CLI) share this sequence; it still prints its progress lines.
 */
export async function runHandTests(params: RunHandTestsParams): Promise<RunHandTestsResult> {
  if (!SAFE_RUN_NAME.test(params.name) || params.name.includes("..")) {
    return { kind: "failed", code: "invalid-request", message: `name must match ${SAFE_RUN_NAME.source} (no ".."), got: ${params.name}`, runId: null };
  }
  if (!Number.isInteger(params.requestedSlots) || params.requestedSlots < 1 || params.requestedSlots > MAX_SLOTS) {
    return { kind: "failed", code: "invalid-request", message: `requestedSlots must be an integer 1-${MAX_SLOTS}, got: ${params.requestedSlots}`, runId: null };
  }
  const run = new TestRun(resolveDaemonPort(), TOTAL_STEPS);
  let runId: string | null = null;
  try {
    const executed = await execute({
      run,
      params,
      onRunInitialized: (initialized) => {
        runId = initialized;
      },
    });
    if (executed.cancelled) {
      return {
        kind: "cancelled",
        runId: executed.runId,
        runFolder: runPathsFor({ repoPath: params.repoPath, runId: executed.runId }).runFolder,
        reportPath: null,
        totalsLine: null,
        effectiveSlots: executed.effectiveSlots,
      };
    }
    if (params.dashboardUrl !== null) {
      console.log(`Dashboard: ${params.dashboardUrl}`);
    }
    return {
      kind: "ok",
      runId: executed.runId,
      runFolder: runPathsFor({ repoPath: params.repoPath, runId: executed.runId }).runFolder,
      reportPath: executed.reportPath,
      totalsLine: executed.totalsLine,
      effectiveSlots: executed.effectiveSlots,
    };
  } catch (error) {
    const failure = error instanceof CompositeError ? error : new CompositeError({ code: "transport-error", message: error instanceof Error ? error.message : String(error) });
    await failRun({ run, runId, error: failure });
    return { kind: "failed", code: failure.code, message: failure.message, runId };
  }
}

export async function runTestCommand(argv: string[]): Promise<number> {
  const parsed = parseTestArgs(argv);
  if (parsed.kind === "error") {
    console.error(`${parsed.message}\n${USAGE}`);
    return 2;
  }
  const loaded = loadTests({ files: parsed.options.files });
  if (loaded.kind === "error") {
    console.error(`invalid test file: ${loaded.message}`);
    return 2;
  }
  const result = await runHandTests({
    tests: loaded.tests,
    appUrl: parsed.options.appUrl,
    repoPath: parsed.options.repoPath,
    name: parsed.options.name,
    startCommand: parsed.options.startCommand,
    requestedSlots: parsed.options.requestedSlots,
    headed: parsed.options.headed,
    recalibrate: parsed.options.recalibrate,
    printDemoHints: true,
    dashboardUrl: `http://localhost:${process.env.FE_PORT ?? FRONT_END_DEFAULT_PORT}/`,
  });
  if (result.kind === "failed") {
    return 1;
  }
  if (result.kind === "cancelled") {
    console.log("Run cancelled from the dashboard before testing.");
    return 0;
  }
  console.log(result.reportPath === null ? "Report: not built (Python 3 missing); results are in the run folder above" : `Report: ${result.reportPath}`);
  return 0;
}
