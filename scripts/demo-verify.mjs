#!/usr/bin/env node
// demo:verify. Two fix-mode runs against the demo app: the good patch and the regression patch.
// Deterministic triage (no model), hand-written repro, every other step is a plain runner command.
// Node built-ins only. Usage: node scripts/demo-verify.mjs [--app <url>] [--repo <path>]

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TESTS_DIR = join(ROOT, "demo", "tests");
const ASSETS_DIR = join(ROOT, "scripts", "demo-verify");
const START_COMMAND = "node server.mjs --port {port}";
const DEFECT_SIGNATURE = "SAVE10 coupon takes off 10 cents flat instead of 10 percent of the subtotal";
const FAILING_EXECUTION_KEY = "FN-CPN-DB";
const BASELINE_PROFILE_ID = "desktop-baseline";
const MAX_DEFERRED_ROUNDS = 5;

function readFlag(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const base = process.env.INIT_CWD ?? process.cwd();
const APP_URL = readFlag("app") ?? `http://127.0.0.1:${process.env.DEMO_APP_PORT ?? 5190}`;
const REPO_PATH = resolve(readFlag("repo") ? resolve(base, readFlag("repo")) : join(ROOT, ".demo", "app"));
const DAEMON_PORT = Number(process.env.SENTRA_RUNNER_PORT ?? process.env.RUNNER_PORT ?? process.env.PORT ?? 5182);

class StepError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function log(text) {
  console.log(`  ${text}`);
}

async function health() {
  try {
    const response = await fetch(`http://127.0.0.1:${DAEMON_PORT}/health`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}

async function ensureDaemon() {
  if (await health()) return;
  const started = spawnSync(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), join(ROOT, "apps", "runner", "src", "cli.ts"), "daemon", "start"],
    { cwd: ROOT, env: { ...process.env, SENTRA_RUNNER_PORT: String(DAEMON_PORT), PORT: String(DAEMON_PORT) }, encoding: "utf8" },
  );
  if (started.status !== 0 || !(await health())) {
    throw new StepError("daemon-start-failed", `runner did not start on ${DAEMON_PORT}: ${started.stdout}${started.stderr}`);
  }
}

/** One daemon request; throws StepError on ok:false. */
async function call(command, fields = {}) {
  const response = await fetch(`http://127.0.0.1:${DAEMON_PORT}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...fields, command }),
  });
  const body = await response.json();
  if (body.ok !== true) {
    throw new StepError(body.error?.code ?? "transport", `${command}: ${body.error?.message ?? JSON.stringify(body)}`);
  }
  return body.result;
}

function loadHandTests() {
  return readdirSync(TESTS_DIR)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => JSON.parse(readFileSync(join(TESTS_DIR, file), "utf8")));
}

function stamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** Submit keys, resubmitting the ones the runner deferred behind the baseline barrier. Returns every outcome seen last per key. */
async function scenarioRunSettled({ runId, executionKeys }) {
  const outcomes = new Map();
  let remaining = executionKeys;
  for (let round = 1; remaining.length > 0; round += 1) {
    const result = await call("scenario run", { runId, executionKeys: remaining });
    for (const outcome of result.outcomes) outcomes.set(outcome.executionKey, outcome);
    remaining = result.deferred.map((entry) => entry.executionKey);
    if (remaining.length === 0) break;
    if (round >= MAX_DEFERRED_ROUNDS) {
      throw new StepError("deferred-stuck", `still deferred after ${MAX_DEFERRED_ROUNDS} submissions: ${remaining.join(", ")}`);
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  return outcomes;
}

/** Deterministic triage: one fresh retry `<key>-t1` through the runner, same profile and steps, then `triage record`. */
async function triageConfirm({ runId, execution, initialOutcome }) {
  const key = execution.executionKey;
  const attemptId = `${key}-t1`;
  const session = await call("session open", { runId, attemptId, executionKey: key, targetInstance: "dev", profile: execution.profile });
  const steps = [
    ...execution.setup.map((action) => ({ phase: "setup", action })),
    ...execution.actions.map((action) => ({ phase: "action", action })),
    ...execution.checks.map((check) => ({ phase: "check", action: { kind: "check", instruction: check.description, expectation: check.expectation } })),
  ];
  const failures = [];
  let screenshotPath = null;
  try {
    for (const step of steps) {
      const result = await call("step", {
        runId,
        sessionId: session.sessionId,
        attemptId,
        purpose: "triage",
        scenarioKey: key,
        targetInstance: "dev",
        action: step.action,
        modelLabel: null,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
      });
      const { entry } = result;
      if (entry.screenshot?.status === "captured") screenshotPath = entry.screenshot.path;
      const label = `step ${entry.stepIndex} (${entry.actionKind}: ${entry.instruction})`;
      if (entry.errorText !== null) {
        failures.push(`${label}: ${entry.errorText}`);
        if (step.phase !== "check") break;
      } else if (entry.expectationMet === false) {
        failures.push(`${label}: expectation not met`);
        if (step.phase !== "check") break;
      }
    }
  } finally {
    await call("session close", { runId, sessionId: session.sessionId }).catch(() => undefined);
  }
  if (failures.length === 0) {
    throw new StepError("triage-not-confirmed", `${key} passed on retry; the demo defect should fail every time`);
  }
  const profile = { id: execution.profile.id, revision: execution.profile.revision, resolvedHash: execution.profile.resolvedHash };
  const recorded = await call("triage record", {
    runId,
    result: {
      outcome: "confirmed",
      runId,
      executionKey: key,
      scenarioId: execution.scenarioId,
      engine: execution.engine,
      profile,
      conditionEvidence: [],
      initialObservation: { observed: initialOutcome.observed, screenshotPath: null },
      reason: "Fresh retry failed on the same expectation as the first run.",
      retry: { status: "fail", attemptId, evidence: failures.join("; "), screenshotPath },
      defectSignature: DEFECT_SIGNATURE,
    },
    bugNote: {
      title: "Cart total after SAVE10 is $0.10 off instead of 10 percent off",
      agent: execution.agent,
      location: "/flow-a",
      defectSignature: DEFECT_SIGNATURE,
      expected: "Apply SAVE10 on a $20.49 subtotal shows a total of $18.44",
      actual: "The total shows $20.39: only 10 cents are taken off",
      setupSteps: [],
      reproSteps: ["Open /flow-a", "Load catalog", "Add Widget and Gadget (subtotal $20.49)", "Click Apply SAVE10"],
      profiles: [profile],
      faultEvidence: [],
      fixture: null,
      screenshotPaths: screenshotPath === null ? [] : [screenshotPath],
      severity: "high",
      area: "cart",
    },
  });
  if (recorded.result.bugId === undefined) {
    throw new StepError("triage-no-bug-id", "triage record answered without a bug id");
  }
  return recorded.result.bugId;
}

/** Replays every impacted key on both targets and records them. Returns the keys that never started. */
async function replayImpacted({ runId, bugId, state, impactedKeys, signatureByKey }) {
  const targets = {
    baseline: { targetInstance: "worktree-before", baseUrl: `http://127.0.0.1:${state.baselinePort}/`, instanceId: `before-${bugId}` },
    patched: { targetInstance: "worktree-after", baseUrl: `http://127.0.0.1:${state.patchedPort}/`, instanceId: `after-${bugId}` },
  };
  const replays = [];
  const unstarted = [];
  for (const side of ["baseline", "patched"]) {
    const target = targets[side];
    const visualKeys = impactedKeys.filter((key) => key.startsWith("VS-"));
    const typedKeys = impactedKeys.filter((key) => !key.startsWith("VS-"));
    const results = [];
    if (typedKeys.length > 0) {
      const reply = await call("scenario run", { runId, executionKeys: typedKeys, target });
      results.push(...reply.outcomes.map((outcome) => ({ executionKey: outcome.executionKey, status: outcome.status, attemptId: outcome.attemptId })));
    }
    if (visualKeys.length > 0) {
      const reply = await call("visual check", { runId, executionKeys: visualKeys, target });
      results.push(...reply.executions.map((execution) => ({ executionKey: execution.executionKey, status: execution.status, attemptId: execution.attemptId })));
    }
    for (const key of impactedKeys) {
      const result = results.find((candidate) => candidate.executionKey === key);
      if (result === undefined || result.attemptId === null) {
        unstarted.push(`${key} (${side})`);
        continue;
      }
      replays.push({
        executionKey: key,
        side,
        status: result.status,
        defectSignature: result.status === "FAIL" ? (signatureByKey.get(key) ?? null) : null,
        attemptId: result.attemptId,
      });
    }
  }
  const recorded = await call("verify record-scenarios", { runId, bugId, replays });
  return { verify: recorded.verify, unstarted };
}

async function runPipeline({ label, diffFile }) {
  console.log(`\n== ${label} ==`);
  const name = `demo-verify-${label}-${stamp()}`;
  const init = await call("run init", {
    name,
    appUrl: APP_URL,
    repoPath: REPO_PATH,
    startCommand: START_COMMAND,
    scope: { kind: "all" },
    mode: "fix",
    agents: ["functional", "chaos"],
    engines: ["chromium"],
  });
  const runId = init.record.config.runId;
  const runFolder = init.runFolder;
  log(`run ${runId}`);
  try {
    await call("run phase", { runId, phase: "mapping" });
    await call("map", { runId });
    const compiled = await call("plan compile", { runId, tests: loadHandTests() });
    const validation = await call("plan validate", { runId });
    if (!validation.valid) throw new StepError("plan-invalid", validation.issues.join("; "));
    await call("plan render", { runId });
    log(`${compiled.executionKeys.length} executions compiled`);

    await call("run phase", { runId, phase: "testing" });
    const plan = JSON.parse(readFileSync(isAbsolute(compiled.planPath) ? compiled.planPath : resolve(REPO_PATH, compiled.planPath), "utf8"));
    const baselineKeys = plan.executions.filter((e) => e.profile.id === BASELINE_PROFILE_ID).map((e) => e.executionKey);
    const otherKeys = plan.executions.filter((e) => e.profile.id !== BASELINE_PROFILE_ID).map((e) => e.executionKey);
    const outcomes = await scenarioRunSettled({ runId, executionKeys: baselineKeys });
    for (const [key, outcome] of await scenarioRunSettled({ runId, executionKeys: otherKeys })) outcomes.set(key, outcome);
    await call("scenario visited", { runId });
    log("scenarios run");

    const initial = outcomes.get(FAILING_EXECUTION_KEY);
    if (initial === undefined || initial.status !== "FAIL") {
      throw new StepError("planted-bug-missing", `${FAILING_EXECUTION_KEY} should FAIL at baseline, got ${initial?.status ?? "no outcome"}`);
    }
    await call("run phase", { runId, phase: "triage" });
    const execution = plan.executions.find((e) => e.executionKey === FAILING_EXECUTION_KEY);
    const bugId = await triageConfirm({ runId, execution, initialOutcome: initial });
    log(`triage confirmed ${bugId}`);

    await call("run phase", { runId, phase: "reproducing" });
    mkdirSync(join(runFolder, "repro"), { recursive: true });
    copyFileSync(join(ASSETS_DIR, "SN-1.mjs"), join(runFolder, "repro", `${bugId}.mjs`));
    const repro = await call("repro check", { runId, bugId });
    if (repro.verdict !== "reproduced") throw new StepError("repro-not-reproduced", `repro check verdict: ${repro.verdict}`);
    log("repro reproduced");

    await call("run phase", { runId, phase: "fixing" });
    const baseline = await call("baseline check", { runId, bugIds: [bugId] });
    const eligibility = baseline.results[0]?.eligibility;
    if (eligibility?.eligible !== true) throw new StepError("bug-ineligible", `baseline check: ${eligibility?.reason ?? "no result"}`);
    const worktree = await call("worktree create", { runId, bugId });
    // Windows checkouts may be CRLF (core.autocrlf) in the patch and in the worktree: feed the patch as LF on stdin and ignore whitespace differences.
    const patch = readFileSync(join(ASSETS_DIR, diffFile), "utf8").replace(/\r\n/g, "\n");
    const applied = spawnSync("git", ["apply", "--ignore-whitespace", "-"], { cwd: worktree.worktreePath, input: patch, encoding: "utf8" });
    if (applied.status !== 0) throw new StepError("patch-apply-failed", `git apply ${diffFile}: ${applied.stderr}`);
    await call("fix record", { runId, bugId, outcome: "patch-ready", worktreePath: worktree.worktreePath });
    log(`patch ${diffFile} applied in ${worktree.worktreePath}`);

    await call("run phase", { runId, phase: "verifying" });
    let { verify } = await call("verify", { runId, bugId });
    let unstarted = [];
    if (verify.state.status === "awaiting-scenarios") {
      const signatureByKey = new Map([[FAILING_EXECUTION_KEY, DEFECT_SIGNATURE]]);
      const replayed = await replayImpacted({
        runId,
        bugId,
        state: verify.state,
        impactedKeys: verify.impactedScenarios.map((scenario) => scenario.executionKey),
        signatureByKey,
      });
      verify = replayed.verify;
      unstarted = replayed.unstarted;
    }
    const verdict = verify.state.status === "verified" ? "verified" : verify.state.status === "unverified" ? `unverified: ${verify.state.reason}` : "unverified: replays incomplete";
    const note = unstarted.length > 0 && verify.state.status !== "verified" ? ` (replay did not start: ${unstarted.join(", ")})` : "";
    log(`verdict ${verdict}`);

    await call("run phase", { runId, phase: "reporting" });
    await call("metrics", { runId });
    const report = await call("report", { runId, open: false });
    await call("table", { runId, phase: "final" });
    await call("run end", { runId, state: "finished" });
    return { patch: diffFile, verdict: `${verdict}${note}`, reportPath: report.reportPath === null ? "(no report)" : resolve(report.reportPath) };
  } catch (error) {
    await call("run end", { runId, state: "failed", reason: `demo:verify ${label}: ${error.message}`.slice(0, 500) }).catch(() => undefined);
    throw error;
  }
}

async function main() {
  console.log(`demo:verify  app ${APP_URL}  repo ${REPO_PATH}  runner :${DAEMON_PORT}`);
  await ensureDaemon();
  await call("run recover", { repoPath: REPO_PATH });
  const rows = [];
  rows.push(await runPipeline({ label: "good", diffFile: "good.diff" }));
  rows.push(await runPipeline({ label: "regression", diffFile: "regression.diff" }));
  console.log("\n| patch | verdict | report |\n| --- | --- | --- |");
  for (const row of rows) console.log(`| ${row.patch} | ${row.verdict} | ${row.reportPath} |`);
  const expected = rows[0].verdict === "verified" && rows[1].verdict.startsWith("unverified");
  if (!expected) {
    console.error("\nUnexpected result: the good patch should be verified and the regression patch unverified.");
    return 1;
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`demo:verify failed [${error.code ?? "error"}] ${error.message}`);
    process.exit(1);
  },
);
