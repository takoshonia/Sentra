import type { CustomerType, FindingRow, IssueInput, RunDetail, StepLogEntry } from "@sentra/contracts";
import { customerTypeForProfile, groupIssues } from "@sentra/contracts";
import { stepScreenshotUrls } from "../stream/screenshot";
import type { IssueEvidence, IssueStepEvidence, IssueView } from "./types";

export interface BuildIssueViewsParams {
  runId: string;
  detail: RunDetail | null;
  /** Step log entries in `seq` order, all of them; issues are only shown once their failing step happened. */
  steps: StepLogEntry[];
  /** Epoch ms the view is positioned at. */
  untilMs: number;
}

interface ExecutionInfo {
  page: string;
  customerType: CustomerType;
  evidence: IssueEvidence;
}

interface LabelParams {
  entry: StepLogEntry;
}

interface StepEvidenceParams {
  runId: string;
  entry: StepLogEntry;
  failing: boolean;
}

interface EvidenceStepsParams {
  runId: string;
  steps: StepLogEntry[];
  failing: StepLogEntry | undefined;
}

interface PageParams {
  row: FindingRow;
  plannedUrl: string | null;
  failing: StepLogEntry | undefined;
  last: StepLogEntry | undefined;
}

function timeOf(entry: StepLogEntry): number {
  return Date.parse(entry.timestamp);
}

function labelOf({ entry }: LabelParams): string {
  const instruction = entry.instruction.trim();
  return instruction === "" ? entry.actionKind : instruction;
}

function stepEvidence({ runId, entry, failing }: StepEvidenceParams): IssueStepEvidence {
  const urls = stepScreenshotUrls({ runId, entry });
  return {
    label: labelOf({ entry }),
    screenshotUrl: urls.viewport,
    fullPageScreenshotUrl: urls.fullPage,
    clickPoint: entry.clickPoint,
    viewport: { width: entry.viewport.width, height: entry.viewport.height },
    failing,
    errorText: entry.errorText,
    box: null,
  };
}

/** Failing step first, then every other step of the execution in log order. */
function evidenceSteps({ runId, steps, failing }: EvidenceStepsParams): IssueStepEvidence[] {
  const ordered = failing ? [failing, ...steps.filter((entry) => entry !== failing)] : steps;
  return ordered.map((entry) => stepEvidence({ runId, entry, failing: entry === failing }));
}

function pageOf({ row, plannedUrl, failing, last }: PageParams): string {
  if (plannedUrl !== null) return plannedUrl;
  if (failing) return failing.currentUrl ?? failing.transportUrl;
  if (last) return last.currentUrl ?? last.transportUrl;
  return row.evidence;
}

/**
 * Real runs: every FAIL findings row becomes one issue occurrence; occurrences are grouped by kind and
 * normalized message, and each grouped execution carries the steps and screenshots the modal shows.
 */
export function buildIssueViews({ runId, detail, steps, untilMs }: BuildIssueViewsParams): IssueView[] {
  const rows: FindingRow[] = detail ? [...detail.findings.functional, ...detail.findings.chaos, ...detail.findings.visual] : [];
  const plannedByKey = new Map((detail?.plannedExecutions ?? []).map((execution) => [execution.executionKey, execution]));
  const inputs: IssueInput[] = [];
  const executions = new Map<string, ExecutionInfo>();

  for (const row of rows) {
    if (row.status !== "FAIL") continue;
    const executionKey = row.scenarioKey;
    const ownSteps = steps.filter((entry) => entry.executionKey === executionKey);
    const failing = ownSteps.find((entry) => entry.expectationMet === false) ?? ownSteps[ownSteps.length - 1];
    const last = ownSteps[ownSteps.length - 1];
    const discoveredMs = failing ? timeOf(failing) : Number.NaN;
    if (!Number.isNaN(discoveredMs) && discoveredMs > untilMs) continue;

    const planned = plannedByKey.get(executionKey);
    const profileId = planned?.profileId ?? failing?.profile.id ?? last?.profile.id ?? "desktop-baseline";
    // Auto-checks name the page they open; hand-written executions fall back to their own logged URL.
    const page = pageOf({ row, plannedUrl: planned?.autoCheck?.url ?? null, failing, last });
    const customerType = customerTypeForProfile({ profileId });
    inputs.push({ executionKey, page, profileId, observed: row.observed, errorText: failing?.errorText ?? null });
    if (!executions.has(executionKey)) {
      const role = failing?.agent ?? last?.agent ?? "functional";
      executions.set(executionKey, {
        page,
        customerType,
        evidence: {
          executionKey,
          page,
          customerType,
          agent: role === "runner" ? "functional" : role,
          steps: evidenceSteps({ runId, steps: ownSteps, failing }),
        },
      });
    }
  }

  return groupIssues({ issues: inputs }).flatMap((group) => {
    const evidence = group.executionKeys
      .map((key) => executions.get(key))
      .filter((entry): entry is ExecutionInfo => entry !== undefined)
      .map((entry) => entry.evidence);
    return evidence.length === 0 ? [] : [{ group, evidence }];
  });
}
