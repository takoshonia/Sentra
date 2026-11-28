import {
  BugNoteBodySchema,
  BugNoteFrontmatterSchema,
  type BugNoteBody,
  type BugNoteFrontmatter,
  type BugPriority,
  type Severity,
} from "@sentra/contracts";

/**
 * Bug note file format written by `triage record` and read back by the counting readers.
 * Human-readable `- **X:**` lines feed qa-run-report; the full `BugNoteBody` also travels as one JSON
 * comment so the reader never has to scrape prose.
 */
const BODY_COMMENT = /<!-- sentra:bug-note (\{.*\}) -->/s;
const FRONTMATTER_LINE = /^(\w[\w-]*): (.*)$/;

export interface BugNoteRecord {
  path: string;
  frontmatter: BugNoteFrontmatter;
  body: BugNoteBody;
}

export interface LegacyFlakyNote {
  path: string;
  id: string;
}

export type BugNoteParse =
  | { kind: "bug"; frontmatter: BugNoteFrontmatter; body: BugNoteBody }
  | { kind: "legacy-flaky"; id: string }
  | { kind: "malformed"; message: string };

export const PRIORITY_BY_SEVERITY: Record<Severity, Exclude<BugPriority, "none">> = {
  critical: "high",
  high: "high",
  medium: "medium",
  low: "low",
};

function splitFrontmatter({ text }: { text: string }): { fields: Map<string, string>; rest: string } | null {
  const parts = text.split("---");
  if (parts.length < 3 || parts[0]?.trim() !== "") {
    return null;
  }
  const fields = new Map<string, string>();
  for (const line of (parts[1] ?? "").split(/\r?\n/)) {
    const match = FRONTMATTER_LINE.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      fields.set(match[1], match[2].trim());
    }
  }
  return { fields, rest: text.split("---").slice(2).join("---") };
}

export function parseBugNote({ text }: { text: string }): BugNoteParse {
  const split = splitFrontmatter({ text });
  if (split === null) {
    return { kind: "malformed", message: "no frontmatter" };
  }
  const { fields, rest } = split;
  if (fields.get("status") === "flaky") {
    // Legacy imported flaky note: never a bug, raw evidence stays untouched.
    return { kind: "legacy-flaky", id: fields.get("id") ?? "unknown" };
  }
  const refs = (fields.get("refs") ?? "")
    .split(",")
    .map((ref) => ref.trim())
    .filter((ref) => ref.length > 0);
  const frontmatter = BugNoteFrontmatterSchema.safeParse({
    id: fields.get("id"),
    severity: fields.get("qa-severity"),
    priority: fields.get("priority"),
    status: fields.get("status"),
    area: fields.get("area"),
    scenarioRefs: refs,
  });
  if (!frontmatter.success) {
    return { kind: "malformed", message: `frontmatter: ${frontmatter.error.issues[0]?.message ?? "invalid"}` };
  }
  const comment = BODY_COMMENT.exec(rest);
  if (comment?.[1] === undefined) {
    return { kind: "malformed", message: "missing sentra:bug-note JSON comment" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(comment[1]);
  } catch {
    return { kind: "malformed", message: "bug-note JSON comment is not valid JSON" };
  }
  const body = BugNoteBodySchema.safeParse(raw);
  if (!body.success) {
    return { kind: "malformed", message: `body: ${body.error.issues[0]?.message ?? "invalid"}` };
  }
  return { kind: "bug", frontmatter: frontmatter.data, body: body.data };
}

export interface SerializeBugNoteParams {
  frontmatter: BugNoteFrontmatter;
  body: BugNoteBody;
}

function oneLine({ value }: { value: string }): string {
  return value.replace(/\s+/g, " ").trim();
}

export function serializeBugNote({ frontmatter, body }: SerializeBugNoteParams): string {
  const profiles = body.profiles.map((profile) => `${profile.id} r${profile.revision} (${profile.resolvedHash})`).join(", ");
  const lines = [
    "---",
    `id: ${frontmatter.id}`,
    `priority: ${frontmatter.priority}`,
    `qa-severity: ${frontmatter.severity}`,
    `status: ${frontmatter.status}`,
    `area: ${oneLine({ value: frontmatter.area })}`,
    `refs: ${frontmatter.scenarioRefs.join(", ")}`,
    "---",
    `# ${frontmatter.id}: ${oneLine({ value: body.title })}`,
    "",
    `- **Defect:** ${oneLine({ value: body.actual })} (signature \`${body.defectSignature}\`)`,
    `- **Scenario:** ${frontmatter.scenarioRefs.join(", ")}`,
    `- **Where:** ${oneLine({ value: body.location })}`,
    `- **Note:** Expected: ${oneLine({ value: body.expected })}. Profiles: ${profiles}.${
      body.faultEvidence.length > 0 ? ` Fault evidence: ${body.faultEvidence.map((entry) => oneLine({ value: entry })).join("; ")}.` : ""
    }`,
    `- **Fix direction:** none recorded`,
    `- **Related:** ${body.fixture === null ? "none" : `fixture ${body.fixture.fixtureId} (seed ${body.fixture.stateSeed}, reset ${body.fixture.resetId})`}`,
    `- **Found:** ${body.agent} agent`,
    "",
    "Repro steps:",
    ...body.reproSteps.map((step, index) => `${index + 1}. ${oneLine({ value: step })}`),
    "",
    `<!-- sentra:bug-note ${JSON.stringify(body)} -->`,
    "",
  ];
  return lines.join("\n");
}

/** File-system safe note name `SN-<n> <title>.md` (qa-run-report matches `<prefix>N*.md`). */
export function bugNoteFileName({ id, title }: { id: string; title: string }): string {
  const safe = title.replace(/[^A-Za-z0-9 _-]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
  return safe.length > 0 ? `${id} ${safe}.md` : `${id}.md`;
}
