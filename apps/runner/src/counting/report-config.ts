import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Agent, BugNoteFrontmatter, RunMetrics } from "@sentra/contracts";
import { AGENT_FOLDER, absoluteEvidencePath } from "./read-run";
import { PRIORITY_BY_SEVERITY, bugNoteFileName, serializeBugNote } from "./bug-notes";
import { createFsLinkSync } from "../instances/fs-paths";
import { countExecutions } from "./summary";
import type { ConfirmedBug, RunSummary } from "./summary";

/** `report.config.json` as the qa-run-report script reads it (fields from its example config). */
export interface ReportKpi {
  value: string;
  label: string;
}

export interface ReportDocConfig {
  id: string;
  name: string;
}

export interface ReportConfig {
  title: string;
  meta: string;
  verdict: { title: string; tone: "good" | "bad"; points: string[] };
  scope: string;
  bugsNote: string;
  extraKpis: ReportKpi[];
  runDir: string;
  out: string;
  imageWidth: number;
  docs: ReportDocConfig[];
  bugsDir: string;
  bugIdPrefix: string;
}

const DOC_NAMES: Record<Agent, string> = { functional: "Functional", chaos: "Chaos", visual: "Visual" };
const PROJECTION_DIR = "run-projection";
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp"];

export interface ReportLocations {
  reportDir: string;
  configPath: string;
  htmlPath: string;
  projectedRunDir: string;
  projectedBugsDir: string;
}

export function reportLocations({ reportDir }: { reportDir: string }): ReportLocations {
  return {
    reportDir,
    configPath: join(reportDir, "report.config.json"),
    htmlPath: join(reportDir, "report.html"),
    projectedRunDir: join(reportDir, PROJECTION_DIR),
    projectedBugsDir: join(reportDir, "bugs"),
  };
}

function formatElapsed({ startedAt, endedAt }: { startedAt: string; endedAt: string }): string {
  const seconds = Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

function formatCost({ metrics }: { metrics: RunMetrics }): string | null {
  const { cost } = metrics;
  if (cost.recordedCostUsd === null) {
    return null;
  }
  return `$${cost.recordedCostUsd.toFixed(2)} recorded (${cost.stepsWithRecordedCost}/${cost.totalSteps} steps; not total run cost)`;
}

function scopeLine({ summary, metrics }: { summary: RunSummary; metrics: RunMetrics }): string {
  const { model } = summary;
  const config = model.record.config;
  const parts: string[] = [];
  parts.push("**Scope:** desktop/mobile web under simulated conditions (headless local engines; screen and touch settings are emulated, host OS is diagnostic only). Not real Windows, Linux, Android or iOS coverage; WebKit is not iPhone Safari.");
  const offAgents = (["functional", "chaos", "visual"] as const).filter((agent) => !config.agents.includes(agent));
  parts.push(`Roles off: ${offAgents.length === 0 ? "none" : offAgents.join(", ")}.`);
  const engines = [...new Set(summary.executions.map((execution) => `${execution.engine}/${execution.profile.id}`))];
  parts.push(`Engine/profile combinations run: ${engines.length === 0 ? "none recorded" : engines.join(", ")}; a selected set of bundles, not a full engine x screen x network matrix.`);
  const unvisited = summary.executions.filter((execution) => execution.status === "BLOCKED" || execution.status === "SKIPPED");
  if (unvisited.length > 0) {
    parts.push(`Not tested (${unvisited.length}): ${unvisited.map((execution) => `${execution.executionKey} (${execution.observed})`).join("; ")}.`);
  }
  if (model.routes.status === "ok") {
    const routes = model.routes.value;
    const unknown = routes.routes.filter((route) => route.mapping.status === "unknown").length;
    parts.push(
      `Route discovery visited ${routes.discoveryLimits.pagesVisited}/${routes.discoveryLimits.maxPages} pages${routes.discoveryLimits.truncated ? " (truncated at the cap)" : ""}; ${unknown} route(s) with unknown source impact fall back to all scoped scenarios.${routes.unsupportedRouterDetails.length > 0 ? ` Unsupported router details: ${routes.unsupportedRouterDetails.join("; ")}.` : ""}`,
    );
  } else {
    parts.push("Route map unavailable.");
  }
  const gaps = new Set<string>();
  for (const execution of summary.planExecutions) {
    for (const gap of execution.profile.capabilityGaps) {
      gaps.add(`${execution.engine}/${execution.profile.id}: ${gap.capability} ${gap.status} (${gap.reason})`);
    }
  }
  if (gaps.size > 0) {
    parts.push(`Capability gaps: ${[...gaps].join("; ")}.`);
  }
  if (model.capacity.status === "ok") {
    const capacity = model.capacity.value;
    const tiers = capacity.tiers.map((tier) => `${tier.slots} ${tier.status}`).join(", ");
    parts.push(
      `Capacity (workload ${capacity.workload.id}, ${capacity.machine.cpuModel} ${capacity.machine.os} ${capacity.machine.osVersion}, ${capacity.machine.engine} ${capacity.machine.engineVersion}, mix ${capacity.profileMix.map((profile) => profile.id).join("/")}): requested ${metrics.concurrency.requested}, tested tiers ${tiers}, validated ${capacity.validatedSlots}, effective ${metrics.concurrency.effective}. 10-50 is a target unless that tier was measured; peaks ${metrics.concurrency.peakProcesses} process(es), ${metrics.concurrency.peakContexts} context(s), ${metrics.concurrency.peakPages} page(s).`,
    );
  } else {
    parts.push("Capacity unavailable: limit stays at one slot.");
  }
  parts.push("Each fix is verified alone; combinations of patches were not checked. Controlled-fixture and capacity evidence is separate from real-app bug counts.");
  return parts.join(" ");
}

function verdictOf({ summary, metrics }: { summary: RunSummary; metrics: RunMetrics }): ReportConfig["verdict"] {
  const counts = countExecutions({ executions: summary.executions });
  const partial = metrics.terminalState !== "finished";
  const bugIds = summary.confirmed.map((bug) => bug.bugId);
  const points: string[] = [
    `**${counts.planned}** initial executions planned: ${counts.passed} passed, ${counts.failed} failed, ${counts.blocked} blocked, ${counts.skipped} skipped (${counts.run} run; ${metrics.distinctLogicalScenarios} distinct scenarios).`,
    summary.confirmed.length === 0
      ? `**No confirmed bugs.** ${counts.failed} failed execution(s) remain counted as failed; flaky ${metrics.flakyFailures}, inconclusive ${metrics.inconclusiveRetries}.`
      : `**${summary.confirmed.length}** confirmed bug(s): ${bugIds.join(", ")}. Flaky failures ${metrics.flakyFailures} and inconclusive retries ${metrics.inconclusiveRetries} stay in the failed count, never in bug cards.`,
    `Repros failing as expected: ${metrics.reprosFailedAsExpected}/${summary.confirmed.length}; fixes verified: ${metrics.fixesVerified}/${summary.confirmed.length} (each patch verified alone).`,
    `Concurrency: requested ${metrics.concurrency.requested}, validated ${metrics.concurrency.validated}, effective ${metrics.concurrency.effective}; peak ${metrics.concurrency.peakContexts} contexts, ${metrics.concurrency.peakPages} pages, ${metrics.concurrency.peakProcesses} browser process(es).`,
  ];
  if (partial) {
    points.push(`**Partial run (${metrics.terminalState}):** ${metrics.terminalReason ?? "no reason recorded"}. Missing executions are counted BLOCKED.`);
  } else if (summary.problems.length > 0) {
    points.push(`${summary.problems.length} artifact problem(s) recorded: ${summary.problems.slice(0, 2).map((problem) => problem.message).join("; ")}.`);
  } else {
    const cost = formatCost({ metrics });
    points.push(cost === null ? "Model cost not recorded for this run." : `Model cost: ${cost}.`);
  }
  const good = !partial && summary.confirmed.length === 0 && counts.failed === 0 && summary.problems.length === 0;
  const title = partial
    ? `Partial run (${metrics.terminalState}): ${summary.confirmed.length} confirmed bug(s) so far`
    : summary.confirmed.length === 0
      ? "No confirmed bugs"
      : `${summary.confirmed.length} confirmed bug(s), ${metrics.fixesVerified} fix(es) verified`;
  return { title, tone: good ? "good" : "bad", points };
}

export interface BuildReportConfigParams {
  summary: RunSummary;
  metrics: RunMetrics;
  locations: ReportLocations;
}

export function buildReportConfig({ summary, metrics, locations }: BuildReportConfigParams): ReportConfig {
  const config = summary.model.record.config;
  const cost = formatCost({ metrics });
  const extraKpis: ReportKpi[] = [
    { value: String(metrics.confirmedBugs), label: "bugs found (confirmed)" },
    { value: `${metrics.fixesVerified} / ${metrics.confirmedBugs}`, label: "fixes verified" },
    { value: formatElapsed({ startedAt: metrics.startedAt, endedAt: metrics.endedAt }), label: "elapsed" },
  ];
  if (cost !== null) {
    extraKpis.push({ value: `$${(metrics.cost.recordedCostUsd ?? 0).toFixed(2)}`, label: `recorded cost, ${metrics.cost.stepsWithRecordedCost}/${metrics.cost.totalSteps} steps` });
  }
  return {
    title: `Sentra run ${config.runId}`,
    meta: `Target \`${config.appUrl}\` (repo \`${config.repoPath}\`), commit \`${config.commitSha.slice(0, 7)}\`; local headless engines ${config.engines.join(", ")}, driven by the Sentra runner (${metrics.terminalState}).`,
    verdict: verdictOf({ summary, metrics }),
    scope: scopeLine({ summary, metrics }),
    bugsNote: "Bug cards are deduplicated confirmed defects (SN-n). Flaky and inconclusive observations stay in triage.json and never become bug cards; a failed scenario without a card is flaky, inconclusive or not yet triaged.",
    extraKpis,
    runDir: locations.projectedRunDir,
    out: "report.html",
    imageWidth: 1440,
    docs: config.agents.map((agent) => ({ id: AGENT_FOLDER[agent], name: DOC_NAMES[agent] })),
    bugsDir: locations.projectedBugsDir,
    bugIdPrefix: "SN-",
  };
}

function cellText({ value }: { value: string }): string {
  return value.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();
}

function symlinkImages({ source, target }: { source: string; target: string }): void {
  if (!existsSync(source)) {
    return;
  }
  for (const entry of readdirSync(source)) {
    const full = join(source, entry);
    if (statSync(full).isDirectory()) {
      symlinkImages({ source: full, target: join(target, entry) });
    } else if (IMAGE_EXTENSIONS.some((extension) => entry.toLowerCase().endsWith(extension))) {
      mkdirSync(target, { recursive: true });
      const link = join(target, entry);
      if (!existsSync(link)) {
        createFsLinkSync({ target: full, linkPath: link }); // Windows: file symlink, or a copy when symlinks are not permitted
      }
    }
  }
}

function projectedStatus({ summary, bug }: { summary: RunSummary; bug: ConfirmedBug }): BugNoteFrontmatter["status"] {
  if (summary.verifiedBugIds.includes(bug.bugId)) {
    return "fixed";
  }
  return summary.verifyByBug.get(bug.bugId)?.kind === "result" ? "unverified" : "open";
}

/**
 * Report inputs projected from the same validated model as chat and metrics: every planned execution gets a
 * findings row (missing ones as BLOCKED), bug notes carry verified status, and legacy flaky notes get priority
 * none so the template cannot count them as bugs. The run folder itself is never modified.
 */
export function writeReportInputs({ summary, locations }: { summary: RunSummary; locations: ReportLocations }): void {
  const { model } = summary;
  for (const agent of model.record.config.agents) {
    const folder = AGENT_FOLDER[agent];
    const directory = join(locations.projectedRunDir, folder);
    mkdirSync(directory, { recursive: true });
    const rows = summary.executions
      .filter((execution) => execution.agent === agent)
      .map((execution) => {
        const recorded = findRecordedDetail({ summary, agent, executionKey: execution.executionKey });
        const evidence = execution.evidence
          .split(/\s+/)
          .filter((token) => token !== "")
          .map((token) => (/[./]/.test(token) ? absoluteEvidencePath({ runFolder: model.paths.runFolder, path: token }) : token))
          .join(" ");
        return `| ${cellText({ value: execution.executionKey })} | ${execution.status}${recorded === "" ? "" : ` ${cellText({ value: recorded })}`} | ${cellText({ value: execution.observed })} | ${cellText({ value: evidence })} |`;
      });
    writeFileSync(
      join(directory, "findings.md"),
      [`# ${DOC_NAMES[agent]} findings`, "", "## Results", "", "| ID | Status | Observed | Evidence |", "|---|---|---|---|", ...rows, ""].join("\n"),
      "utf8",
    );
    symlinkImages({ source: join(model.paths.runFolder, folder), target: directory });
  }

  mkdirSync(locations.projectedBugsDir, { recursive: true });
  for (const bug of summary.confirmed) {
    if (bug.note === null) {
      // The confirmed record stays counted: project an explicitly incomplete card so report KPIs match chat and metrics.
      writeFileSync(
        join(locations.projectedBugsDir, `${bug.bugId}.md`),
        [
          "---",
          `id: ${bug.bugId}`,
          "priority: medium",
          "qa-severity: unknown",
          `status: ${projectedStatus({ summary, bug })}`,
          `area: ${bug.area}`,
          `refs: ${bug.executionKeys.join(", ")}`,
          "---",
          `# ${bug.bugId}: ${bug.title.replace(/\s+/g, " ").trim()} (INCOMPLETE: bug note missing)`,
          "",
          `- **Defect:** confirmed in triage.json (signature \`${bug.defectSignature}\`); the bug note is missing or unreadable, so severity and repro steps are unknown`,
          `- **Scenario:** ${bug.executionKeys.join(", ")}`,
          `- **Found:** ${bug.agent ?? "unknown"} agent`,
          "",
        ].join("\n"),
        "utf8",
      );
      continue;
    }
    const frontmatter: BugNoteFrontmatter = {
      ...bug.note.frontmatter,
      priority: PRIORITY_BY_SEVERITY[bug.note.frontmatter.severity],
      status: projectedStatus({ summary, bug }),
      scenarioRefs: bug.executionKeys,
    };
    writeFileSync(
      join(locations.projectedBugsDir, bugNoteFileName({ id: bug.bugId, title: bug.note.body.title })),
      serializeBugNote({ frontmatter, body: bug.note.body }),
      "utf8",
    );
  }
  for (const legacy of model.legacyFlakyNotes) {
    const raw = readFileSync(legacy.path, "utf8");
    const rawDirectory = join(locations.reportDir, "legacy-flaky");
    mkdirSync(rawDirectory, { recursive: true });
    writeFileSync(join(rawDirectory, relative(dirname(legacy.path), legacy.path)), raw, "utf8");
    const fileId = /^SN-\d+$/.test(legacy.id) ? legacy.id : "SN-0";
    writeFileSync(
      join(locations.projectedBugsDir, `${fileId} legacy flaky ${legacy.id.replace(/[^A-Za-z0-9-]/g, "")}.md`),
      [
        "---",
        `id: ${legacy.id}`,
        "priority: none",
        "qa-severity: ",
        "status: open",
        "area: legacy flaky observation",
        "refs: ",
        "---",
        `# ${legacy.id}: Legacy flaky observation (not a bug)`,
        "",
        "- **Defect:** imported flaky observation; counted as flaky, never as a confirmed bug",
        `- **Note:** raw note retained unchanged at ${join(rawDirectory, relative(dirname(legacy.path), legacy.path))}`,
        "",
      ].join("\n"),
      "utf8",
    );
  }
}

function findRecordedDetail({ summary, agent, executionKey }: { summary: RunSummary; agent: Agent; executionKey: string }): string {
  const read = summary.model.findings[agent];
  if (read.status !== "ok") {
    return "";
  }
  return read.value.find((row) => row.scenarioKey === executionKey)?.statusDetail ?? "";
}
