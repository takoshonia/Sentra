import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFindingsMarkdown } from "@sentra/api/public";
import { BuiltInProfileIdSchema, CUSTOMER_TYPE_LABELS, ScenarioPlanSchema, groupIssues } from "@sentra/contracts";
import type { FindingRow, IssueGroup, IssueInput } from "@sentra/contracts";

/**
 * The end-of-run report of one finished run: customer types, checks and the problems the FAIL rows
 * describe, grouped so one message is printed once however many pages it covers.
 */

const FINDINGS_FOLDERS = ["FN", "CH", "VS"] as const;
const ROOT_ISSUE_PATH = "(root)";
const UNKNOWN_PAGE = "unknown page";
/** One line never lists more than five pages; the rest becomes `(+N more)`. */
const MAX_LISTED_PAGES = 5;

export interface RunFailure {
  executionKey: string;
  /** Plain customer type of the execution's profile; null when the key is not in the plan. */
  customerTypeLabel: string | null;
  observed: string;
}

export interface RunResults {
  /** Distinct profile ids across the plan's executions. */
  customerTypeCount: number;
  /** Planned executions. */
  checkCount: number;
  /** Findings rows that actually ran: everything but BLOCKED and SKIPPED. */
  executedCount: number;
  /** One row per FAIL: the ungrouped view, kept for compatibility. */
  failures: RunFailure[];
  /** Grouped problems: what the terminal counts and prints. */
  problems: IssueGroup[];
}

export type ReadRunResultsResult =
  | { kind: "ok"; results: RunResults }
  | { kind: "failed"; message: string };

interface ReadFindingsParams {
  runFolder: string;
}

interface PrintRunResultsParams {
  results: RunResults;
}

interface ExitCodeParams {
  results: RunResults;
  failOnProblems: boolean;
}

/** The plan execution a findings row echoes; only the flow and the generated check are needed. */
export interface ExecutionPageSource {
  flow: string;
  autoCheck?: { url: string };
}

interface PathnameParams {
  url: string | undefined;
}

interface PageForExecutionParams {
  execution: ExecutionPageSource;
  /** Path of the first test step, when the run logged one; null otherwise. */
  stepCurrentUrl: string | null;
}

interface ProblemLinesParams {
  problems: readonly IssueGroup[];
}

interface FirstTestCurrentUrlParams {
  lines: readonly string[];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function plural({ count, noun }: { count: number; noun: string }): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function pathnameOf({ url }: PathnameParams): string | null {
  if (url === undefined) {
    return null;
  }
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

/**
 * The page a problem is attributed to: the generated check's URL, else the first test step's URL,
 * else the flow name when the run recorded neither.
 */
export function pageForExecution({ execution, stepCurrentUrl }: PageForExecutionParams): string {
  const pinned = pathnameOf({ url: execution.autoCheck?.url });
  if (pinned !== null) {
    return pinned;
  }
  return pathnameOf({ url: stepCurrentUrl ?? undefined }) ?? execution.flow;
}

/**
 * The `currentUrl` of the first test-purpose step, read from `steps.jsonl` lines. Tolerant on purpose:
 * an old or partial log must not turn the summary into an error.
 */
export function firstTestCurrentUrl({ lines }: FirstTestCurrentUrlParams): string | null {
  for (const line of lines) {
    if (line.trim() === "") {
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      continue;
    }
    const entry = raw as Record<string, unknown>;
    if (entry["purpose"] !== "test") {
      continue;
    }
    const currentUrl = entry["currentUrl"];
    return typeof currentUrl === "string" ? currentUrl : null;
  }
  return null;
}

function readFirstTestCurrentUrl({ runFolder }: { runFolder: string }): string | null {
  const path = join(runFolder, "steps.jsonl");
  return existsSync(path) ? firstTestCurrentUrl({ lines: readFileSync(path, "utf8").split(/\r?\n/) }) : null;
}

function customerTypeLabel({ profileId }: { profileId: string }): string | null {
  const parsed = BuiltInProfileIdSchema.safeParse(profileId);
  return parsed.success ? CUSTOMER_TYPE_LABELS[parsed.data] : null;
}

function readFindings({ runFolder }: ReadFindingsParams): FindingRow[] {
  const rows: FindingRow[] = [];
  for (const folder of FINDINGS_FOLDERS) {
    const path = join(runFolder, folder, "findings.md");
    if (!existsSync(path)) {
      continue;
    }
    const parsed = parseFindingsMarkdown({ text: readFileSync(path, "utf8") });
    if (parsed.status === "ok") {
      rows.push(...parsed.value);
    }
  }
  return rows;
}

/**
 * Counts of one finished run: customer types and checks from `plan.json`, problems from the FAIL rows
 * of the functional, chaos and visual findings. Equal observed text on several pages is one problem.
 */
export function readRunResults({ runFolder }: { runFolder: string }): ReadRunResultsResult {
  const planPath = join(runFolder, "plan.json");
  if (!existsSync(planPath)) {
    return { kind: "failed", message: `${planPath}: not found` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(planPath, "utf8"));
  } catch (error) {
    return { kind: "failed", message: `${planPath}: ${messageOf(error)}` };
  }
  const plan = ScenarioPlanSchema.safeParse(raw);
  if (!plan.success) {
    const issue = plan.error.issues[0];
    const issuePath = issue?.path.join(".") || ROOT_ISSUE_PATH;
    return { kind: "failed", message: `${planPath}: ${issuePath} ${issue?.message ?? "invalid plan"}` };
  }

  const executionByKey = new Map(plan.data.executions.map((execution) => [execution.executionKey, execution]));
  const rows = readFindings({ runFolder });
  const failRows = rows.filter((row) => row.status === "FAIL");
  const stepCurrentUrl = readFirstTestCurrentUrl({ runFolder });
  const failures: RunFailure[] = failRows.map((row) => ({
    executionKey: row.scenarioKey,
    customerTypeLabel: customerTypeLabel({ profileId: executionByKey.get(row.scenarioKey)?.profile.id ?? "" }),
    observed: row.observed,
  }));
  const issues: IssueInput[] = failRows.map((row) => {
    const execution = executionByKey.get(row.scenarioKey);
    return {
      executionKey: row.scenarioKey,
      page: execution === undefined ? UNKNOWN_PAGE : pageForExecution({ execution, stepCurrentUrl }),
      profileId: execution?.profile.id ?? "",
      observed: row.observed,
    };
  });

  return {
    kind: "ok",
    results: {
      customerTypeCount: new Set(plan.data.executions.map((execution) => execution.profile.id)).size,
      checkCount: plan.data.executions.length,
      executedCount: rows.filter((row) => row.status !== "BLOCKED" && row.status !== "SKIPPED").length,
      failures,
      problems: groupIssues({ issues }),
    },
  };
}

/** One terminal line per problem; the same message is never printed once per page. */
export function problemLines({ problems }: ProblemLinesParams): string[] {
  return problems.map((group) => {
    const listed = group.pages.slice(0, MAX_LISTED_PAGES).join(", ");
    const hidden = group.pages.length - MAX_LISTED_PAGES;
    const pages = hidden > 0 ? `${listed} (+${hidden} more)` : listed;
    const customerTypes = group.customerTypes.length === 0 ? "unknown customer type" : group.customerTypes.join(", ");
    return `FAIL (${customerTypes}): ${group.title} on ${plural({ count: group.pages.length, noun: "page" })}: ${pages}`;
  });
}

export function printRunResults({ results }: PrintRunResultsParams): void {
  const problems = results.problems.length === 0 ? "no problems" : plural({ count: results.problems.length, noun: "problem" });
  if (results.checkCount === 0) {
    console.log("No checks ran: no checks for this site");
  } else if (results.executedCount === 0) {
    console.log(`No checks ran: all ${results.checkCount} planned checks were blocked or skipped`);
  } else {
    console.log(
      `Tested as ${plural({ count: results.customerTypeCount, noun: "customer type" })}: ${plural({ count: results.checkCount, noun: "check" })}, ${problems}`,
    );
  }
  for (const line of problemLines({ problems: results.problems })) {
    console.log(`  ${line}`);
  }
}

/** Only grouped problems fail the run; `failOnProblems` stays the switch. */
export function exitCodeFor({ results, failOnProblems }: ExitCodeParams): number {
  return results.problems.length > 0 && failOnProblems ? 1 : 0;
}
