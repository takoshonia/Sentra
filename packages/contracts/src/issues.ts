/**
 * Issues: one customer-facing problem, grouped across the pages and executions that showed it.
 *
 * The dashboard and the CLI summary both read the same grouping, so the rules live here rather than in
 * either view. An issue starts as one FAIL observation; the observation is split into its reason clauses
 * (http status, console/page errors, layout issues, broken images, broken links, failed expectation) and
 * each clause becomes one issue of a kind.
 */

export type IssueKind = "console" | "layout" | "link" | "check";

export type CustomerType = "Desktop" | "Mobile";

/** One FAIL observation of one execution on one page. */
export interface IssueInput {
  executionKey: string;
  /** Page URL the observation belongs to; may be a path when no URL was recorded. */
  page: string;
  profileId: string;
  /** The FAIL observation exactly as the run recorded it. */
  observed: string;
  /** The failing step's own error text, when it has one. */
  errorText?: string | null;
}

export interface IssueGroup {
  /** Stable for one grouping result, usable as an in-app navigation key. */
  id: string;
  kind: IssueKind;
  title: string;
  /** Plain English: what a customer saw. */
  what: string;
  /** Plain English: what should have happened. */
  expected: string;
  /** Normalized message the group was keyed on; safe to compare across pages. */
  message: string;
  /** Unique page URLs, in first-seen order. */
  pages: string[];
  customerTypes: CustomerType[];
  executionKeys: string[];
  /** Raw observation of the first occurrence, for the technical details block. */
  observed: string;
  /** Number of distinct execution/page pairs in the group. */
  count: number;
}

/** The built-in small-screen profile is the only mobile profile today. */
export function customerTypeForProfile({ profileId }: { profileId: string }): CustomerType {
  return profileId === "mobile-layout" ? "Mobile" : "Desktop";
}

const LEADING_FAIL = /^fail:\s*/i;
/** `1 console/page errors:`, `3 layout issues:`: the count and label of one reason clause, not the defect. */
const REASON_COUNT_PREFIX = /^\d+\s+(?:console\/page errors?|console errors?|page errors?):?\s*/i;
/** The click verification prefixes its own error list with the page it landed on: `... after clicking /x:`. */
const AFTER_CLICK_PREFIX = /\bafter clicking\s+\S+:\s*/gi;
const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;
const QUERY_PATTERN = /\?[^\s"'<>]*/g;
const HASH_PATTERN = /#[^\s"'<>]*/g;
/** `step 3`, `attempt 12`, `line 88`: the number identifies one log line, not the defect. */
const ID_WORD_PATTERN = /\b(ids?|steps?|attempts?|lines?|nodes?|columns?)\s*#?\d+\b/gi;
/** Long bare numbers are timestamps or record ids. */
const LONG_NUMBER_PATTERN = /\b\d{5,}\b/g;

/**
 * Message with everything that varies between pages removed: URLs, query strings, hashes, id-only digits.
 * Two observations of the same defect on different pages normalize to the same string.
 */
export function normalizeIssueMessage({ text }: { text: string }): string {
  const withoutUrls = text.replace(LEADING_FAIL, "").replace(AFTER_CLICK_PREFIX, " ").replace(URL_PATTERN, " ");
  return withoutUrls
    .replace(REASON_COUNT_PREFIX, "")
    .replace(QUERY_PATTERN, " ")
    .replace(HASH_PATTERN, " ")
    .replace(ID_WORD_PATTERN, "$1")
    .replace(LONG_NUMBER_PATTERN, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const CONSOLE_PATTERN =
  /content security policy|refused to frame|mixed content|console\/page|console errors?|page errors?|uncaught|typeerror|referenceerror|syntaxerror|net::err|failed to load resource/i;
const LINK_PATTERN = /broken links?|dead links?|broken images?|href|link\b[^;]*\b4\d\d\b/i;
const LAYOUT_PATTERN = /layout|clipped|clip(?:ped)? text|overflow|overlap|off-screen|out of bounds/i;

/** The kind a reason clause belongs to. A clause that names nothing specific is a failed check. */
export function issueKindFor({ text }: { text: string }): IssueKind {
  if (CONSOLE_PATTERN.test(text)) return "console";
  if (LINK_PATTERN.test(text)) return "link";
  if (LAYOUT_PATTERN.test(text)) return "layout";
  return "check";
}

/** 77 characters plus an ellipsis: the dashboard asks for at most 80. */
const TITLE_LIMIT = 77;

function truncate({ value }: { value: string }): string {
  return value.length <= TITLE_LIMIT ? value : `${value.slice(0, TITLE_LIMIT).trimEnd()}…`;
}

function firstUrlPath({ text }: { text: string }): string | null {
  const match = /https?:\/\/[^\s"'<>]+/i.exec(text);
  if (!match) return null;
  try {
    const pathname = new URL(match[0]).pathname;
    return pathname === "" ? "/" : pathname;
  } catch {
    return null;
  }
}

/** Plain-English title for one issue. The rules below are the ones the Issues view and the CLI share. */
export function issueTitle({ message, kind, errorText }: { message: string; kind: IssueKind; errorText?: string | null }): string {
  const text = `${message} ${errorText ?? ""}`.trim();
  if (/content security policy|refused to frame/i.test(text)) return "Blocked ad frame (Content Security Policy)";
  if (/mixed content/i.test(text)) return "Mixed content";
  if (/clipped[- ]text/i.test(text)) return "Text cut off";
  if (/overflow/i.test(text)) return "Content overflows the viewport";
  if (/overlap/i.test(text)) return "Elements overlap";
  if (/broken links?|dead links?/i.test(text)) {
    const path = firstUrlPath({ text });
    return path === null ? "Broken link" : truncate({ value: `Broken link: ${path}` });
  }
  if (/expectation not met|failed expectation/i.test(text)) return "Expected result not met";
  const fallback = normalizeIssueMessage({ text }) || text;
  return truncate({ value: fallback === "" ? "Failed check" : fallback });
}

/** A reason clause starts with one of the runner's reason labels. Anything else continues the previous one. */
const CLAUSE_START =
  /^(?:(?:\d+\s+)?console\/page errors?|(?:\d+\s+)?console errors?|(?:\d+\s+)?page errors?|no http status|http \d{3}|(?:\d+\s+)?layout issues?|(?:\d+\s+)?broken images?|(?:\d+\s+)?broken links?|expectation not met|failed expectation|expected\b|(?:setup|action|check) step \d+\b|step \d+\b)/i;

/**
 * The reason clauses of a FAIL observation. Semicolons inside one reason (a console message may contain
 * them) do not start a new clause unless the next fragment begins with a reason label.
 */
export function splitObservedReasons({ observed }: { observed: string }): string[] {
  const body = observed.replace(LEADING_FAIL, "").trim();
  if (body === "") return [];
  const fragments = body
    .split(";")
    .map((fragment) => fragment.trim())
    .filter((fragment) => fragment !== "");
  const clauses: string[] = [];
  for (const fragment of fragments) {
    if (clauses.length === 0 || CLAUSE_START.test(fragment)) {
      clauses.push(fragment);
    } else {
      clauses[clauses.length - 1] = `${clauses[clauses.length - 1]}; ${fragment}`;
    }
  }
  return clauses.length > 0 ? clauses : [body];
}

interface KindCopy {
  what: string;
  expected: string;
}

const KIND_COPY: Record<IssueKind, KindCopy> = {
  console: {
    what: "The page raised an error in the browser.",
    expected: "The page loads and runs without console or page errors.",
  },
  layout: {
    what: "Part of the layout is clipped, overflowing or overlapping.",
    expected: "Content stays inside the viewport without clipping or overlap.",
  },
  link: {
    what: "A link or resource on the page does not load.",
    expected: "Every link opens a page that responds successfully.",
  },
  check: {
    what: "A check on the page did not produce the expected result.",
    expected: "The page shows the expected result.",
  },
};

interface DraftGroup {
  kind: IssueKind;
  message: string;
  title: string;
  observed: string;
  pages: string[];
  customerTypes: CustomerType[];
  executionKeys: string[];
  occurrences: Set<string>;
}

function slug({ value }: { value: string }): string {
  const slugged = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slugged === "" ? "issue" : slugged;
}

function addOccurrence({ draft, issue, clause }: { draft: DraftGroup; issue: IssueInput; clause: string }): void {
  const occurrence = `${issue.executionKey}\u0000${issue.page}`;
  if (draft.occurrences.has(occurrence)) return;
  draft.occurrences.add(occurrence);
  if (!draft.pages.includes(issue.page)) draft.pages.push(issue.page);
  const customerType = customerTypeForProfile({ profileId: issue.profileId });
  if (!draft.customerTypes.includes(customerType)) draft.customerTypes.push(customerType);
  if (!draft.executionKeys.includes(issue.executionKey)) draft.executionKeys.push(issue.executionKey);
  if (draft.title === "") draft.title = issueTitle({ message: clause, kind: draft.kind, errorText: issue.errorText });
}

/**
 * One group per (kind, normalized message). The same defect on three pages is one issue with three pages,
 * not three issues; a page that shows two different defects contributes to two groups.
 */
export function groupIssues({ issues }: { issues: readonly IssueInput[] }): IssueGroup[] {
  const drafts = new Map<string, DraftGroup>();
  for (const issue of issues) {
    const clauses = splitObservedReasons({ observed: issue.observed });
    const reasons = clauses.length > 0 ? [...clauses] : [issue.observed];
    const errorText = issue.errorText?.trim() ?? "";
    if (errorText !== "" && !reasons.some((clause) => normalizeIssueMessage({ text: clause }).includes(normalizeIssueMessage({ text: errorText })))) {
      reasons.push(errorText);
    }
    for (const clause of reasons) {
      const message = normalizeIssueMessage({ text: clause });
      if (message === "") continue;
      const kind = issueKindFor({ text: clause });
      const key = `${kind}|${message.toLowerCase()}`;
      const existing = drafts.get(key);
      if (existing) {
        addOccurrence({ draft: existing, issue, clause });
        continue;
      }
      const draft: DraftGroup = {
        kind,
        message,
        title: "",
        observed: issue.observed,
        pages: [],
        customerTypes: [],
        executionKeys: [],
        occurrences: new Set<string>(),
      };
      addOccurrence({ draft, issue, clause });
      drafts.set(key, draft);
    }
  }

  const sorted = [...drafts.values()].sort(
    (a, b) => b.occurrences.size - a.occurrences.size || a.title.localeCompare(b.title),
  );
  const usedIds = new Map<string, number>();
  return sorted.map((draft) => {
    const base = `${draft.kind}-${slug({ value: draft.message })}`;
    const seen = (usedIds.get(base) ?? 0) + 1;
    usedIds.set(base, seen);
    const copy = KIND_COPY[draft.kind];
    return {
      id: seen === 1 ? base : `${base}-${seen}`,
      kind: draft.kind,
      title: draft.title,
      what: copy.what,
      expected: copy.expected,
      message: draft.message,
      pages: draft.pages,
      customerTypes: [...draft.customerTypes].sort((a, b) => a.localeCompare(b)),
      executionKeys: draft.executionKeys,
      observed: draft.observed,
      count: draft.occurrences.size,
    };
  });
}
