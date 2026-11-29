import type { IssueKind } from "@sentra/contracts";
import type { IssueEvidence, IssueView } from "./types";

/** Path of a page URL, for one-line rows; anything unparseable is shown as recorded. */
export function pagePath({ page }: { page: string }): string {
  try {
    const pathname = new URL(page).pathname;
    return pathname === "" ? "/" : pathname;
  } catch {
    return page;
  }
}

/** Absolute http(s) URL for the "Open page" action, or null when the run recorded a path only. */
export function externalHref({ page }: { page: string }): string | null {
  try {
    const url = new URL(page);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export const ISSUE_KIND_LABEL: Record<IssueKind, string> = {
  console: "Console error",
  layout: "Layout",
  link: "Broken link",
  check: "Failed check",
};

export interface IssueFindingRef {
  issues: IssueView[];
  /** Finding id passed by the stage, the agent view or an activity row. */
  findingId: string;
  /** Execution the finding belongs to; live findings use their bug id as the finding id. */
  executionKey: string;
}

/** Issue to open for a finding: the finding's own issue when it has one, else any issue from its execution. */
export function issueIdForFinding({ issues, findingId, executionKey }: IssueFindingRef): string | null {
  const direct = issues.find((view) => view.group.id === findingId);
  if (direct) return direct.group.id;
  const byExecution = issues.find((view) => view.group.executionKeys.includes(executionKey));
  return byExecution?.group.id ?? null;
}

export interface IssueMarkdownParams {
  view: IssueView;
}

function evidenceLines({ evidence }: { evidence: IssueEvidence[] }): string[] {
  return evidence.flatMap((entry) => {
    const page = pagePath({ page: entry.page });
    const steps = entry.steps.map((step, index) => `  ${index + 1}. ${step.label}${step.failing ? " (failing step)" : ""}`);
    return [`- ${page} · ${entry.customerType} · ${entry.executionKey}`, ...steps];
  });
}

/** Issue as markdown, for pasting into a ticket or a chat. */
export function issueMarkdown({ view }: IssueMarkdownParams): string {
  const { group } = view;
  const lines = [
    `# ${group.title}`,
    "",
    `**Page:** ${pagePath({ page: group.pages[0] ?? "" })}${group.pages.length > 1 ? ` (+${group.pages.length - 1} more)` : ""}`,
    `**Kind:** ${ISSUE_KIND_LABEL[group.kind]}`,
    `**Customer:** ${group.customerTypes.join(", ")}`,
    "",
    "## What happened",
    group.what,
    "",
    "## Expected",
    group.expected,
    "",
    "## Steps",
    ...evidenceLines({ evidence: view.evidence }),
    "",
    "## Technical details",
    "```text",
    group.observed,
    "```",
    "",
  ];
  return lines.join("\n");
}
