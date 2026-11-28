import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  BaselineFileSchema,
  CapacityResultSchema,
  FixRecordSchema,
  FindingRowSchema,
  ReproResultSchema,
  RouteMapSchema,
  RunRecordSchema,
  RunResourcesSchema,
  ScenarioPlanSchema,
  StepLogEntrySchema,
  TriageFileSchema,
  VerifyResultSchema,
  plannedPhases,
} from "@sentra/contracts";
import type {
  ActiveRunPhase,
  Agent,
  BaselineFile,
  CapacityResult,
  FindingRow,
  FixRecord,
  ReproResult,
  RouteMap,
  RunRecord,
  RunResources,
  ScenarioPlan,
  StepLogEntry,
  TriageFile,
  VerifyResult,
} from "@sentra/contracts";
import type { RunPaths } from "../run/run-folder";
import { parseBugNote } from "./bug-notes";
import type { BugNoteRecord, LegacyFlakyNote } from "./bug-notes";

/** Minimal structural view of a zod schema, so this module needs no direct zod dependency. */
interface SchemaLike<Value> {
  safeParse(input: unknown):
    | { success: true; data: Value }
    | { success: false; error: { issues: readonly { message: string; path: readonly PropertyKey[] }[] } };
}

export type UnavailableReason =
  | { kind: "phase-not-reached"; phase: ActiveRunPhase }
  | { kind: "not-applicable"; why: string }
  | { kind: "missing" };

/** A file is ok, explicitly unavailable (never an invented empty success), or malformed (reported by path). */
export type ArtifactRead<Value> =
  | { status: "ok"; value: Value }
  | { status: "unavailable"; path: string; reason: UnavailableReason }
  | { status: "malformed"; path: string; message: string };

export interface ReadProblem {
  path: string;
  message: string;
}

export interface FindingRowRecord extends FindingRow {
  /** Text after the first status word, e.g. "BUG SN-1". */
  statusDetail: string;
}

export interface VerifyEntry {
  path: string;
  /** From the file name `SN-<n>.json`. */
  bugId: string;
  result: ArtifactRead<VerifyResult>;
  /**
   * Fix worktrees are retained outside the run folder and can be gone later. Absence is reported here as an
   * explicit unavailable item, never as a parse failure of the verify file.
   */
  worktree: { status: "present" | "absent"; path: string } | null;
}

export interface RunModel {
  paths: RunPaths;
  record: RunRecord;
  plan: ArtifactRead<ScenarioPlan>;
  routes: ArtifactRead<RouteMap>;
  triage: ArtifactRead<TriageFile>;
  baseline: ArtifactRead<BaselineFile>;
  capacity: ArtifactRead<CapacityResult>;
  resources: ArtifactRead<RunResources>;
  steps: ArtifactRead<StepLogEntry[]>;
  findings: Record<Agent, ArtifactRead<FindingRowRecord[]>>;
  bugNotes: ArtifactRead<BugNoteRecord[]>;
  legacyFlakyNotes: LegacyFlakyNote[];
  reproResults: ArtifactRead<ReproResult[]>;
  verify: ArtifactRead<VerifyEntry[]>;
  /** `fix/<bugId>.json` records written by `fix record`; an absent directory is an empty list, not a problem. */
  fix: ArtifactRead<FixRecord[]>;
  /** Every malformed artifact, by path. Callers must surface these. */
  problems: ReadProblem[];
}

export type RunReadResult = { status: "ok"; model: RunModel } | { status: "failed"; problems: ReadProblem[] };

export const AGENT_FOLDER: Record<Agent, string> = { functional: "FN", chaos: "CH", visual: "VS" };

function describeIssues({ error }: { error: { issues: readonly { message: string; path: readonly PropertyKey[] }[] } }): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

function phaseReached({ record, phase }: { record: RunRecord; phase: ActiveRunPhase }): boolean {
  return record.completedPhases.includes(phase) || record.state.phase === phase;
}

interface AbsentParams {
  record: RunRecord;
  path: string;
  phase: ActiveRunPhase;
}

/** Absent file: phase-not-reached when the run never got there, otherwise plainly missing. */
function absent<Value>({ record, path, phase }: AbsentParams): ArtifactRead<Value> {
  if (!plannedPhases({ mode: record.config.mode }).includes(phase)) {
    return { status: "unavailable", path, reason: { kind: "not-applicable", why: `mode ${record.config.mode} skips ${phase}` } };
  }
  return {
    status: "unavailable",
    path,
    reason: phaseReached({ record, phase }) ? { kind: "missing" } : { kind: "phase-not-reached", phase },
  };
}

interface ReadJsonParams<Value> {
  record: RunRecord;
  path: string;
  phase: ActiveRunPhase;
  schema: SchemaLike<Value>;
}

function readJsonArtifact<Value>({ record, path, phase, schema }: ReadJsonParams<Value>): ArtifactRead<Value> {
  if (!existsSync(path)) {
    return absent({ record, path, phase });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { status: "malformed", path, message: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? { status: "ok", value: parsed.data } : { status: "malformed", path, message: describeIssues({ error: parsed.error }) };
}

interface ReadJsonlParams<Value> {
  record: RunRecord;
  path: string;
  phase: ActiveRunPhase;
  schema: SchemaLike<Value>;
}

function readJsonlArtifact<Value>({ record, path, phase, schema }: ReadJsonlParams<Value>): ArtifactRead<Value[]> {
  if (!existsSync(path)) {
    return absent({ record, path, phase });
  }
  const values: Value[] = [];
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") {
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return { status: "malformed", path, message: `line ${index + 1}: invalid JSON` };
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return { status: "malformed", path, message: `line ${index + 1}: ${describeIssues({ error: parsed.error })}` };
    }
    values.push(parsed.data);
  }
  return { status: "ok", value: values };
}

/** Split a markdown table row on `|` outside backticks (same rule as the report builder). */
function splitRow({ line }: { line: string }): string[] {
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (const character of line.trim().replace(/^\||\|$/g, "")) {
    if (character === "`") {
      inCode = !inCode;
    }
    if (character === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
    } else {
      current += character;
    }
  }
  cells.push(current.trim());
  return cells;
}

export type FindingsParse = { status: "ok"; rows: FindingRowRecord[] } | { status: "malformed"; message: string };

/** Parse the `## Results` table of one `findings.md` (`| ID | Status | Observed | Evidence |`). */
export function parseFindingsMarkdown({ text }: { text: string }): FindingsParse {
  const marker = text.indexOf("## Results");
  if (marker < 0) {
    return { status: "malformed", message: "no '## Results' section" };
  }
  const rows: FindingRowRecord[] = [];
  for (const line of text.slice(marker + "## Results".length).split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      break;
    }
    if (!line.startsWith("|") || /^\|\s*(ID|-)/.test(line)) {
      continue;
    }
    const cells = splitRow({ line });
    if (cells.length < 4) {
      return { status: "malformed", message: `row has fewer than 4 cells: ${line.slice(0, 80)}` };
    }
    const [idCell = "", statusCell = "", observed = "", evidence = ""] = cells;
    const statusWords = statusCell.replace(/^[*_\s]+/, "").split(/\s+/);
    const parsed = FindingRowSchema.safeParse({
      scenarioKey: (idCell.split(/\s+/)[0] ?? "").replace(/\*/g, ""),
      status: (statusWords[0] ?? "").replace(/[*_:]/g, "").toUpperCase(),
      observed,
      evidence,
    });
    if (!parsed.success) {
      return { status: "malformed", message: `row '${idCell.slice(0, 40)}': ${describeIssues({ error: parsed.error })}` };
    }
    rows.push({ ...parsed.data, statusDetail: statusWords.slice(1).join(" ").replace(/\*/g, "") });
  }
  return { status: "ok", rows };
}

interface ReadFindingsParams {
  record: RunRecord;
  runFolder: string;
  agent: Agent;
}

function readFindings({ record, runFolder, agent }: ReadFindingsParams): ArtifactRead<FindingRowRecord[]> {
  const path = join(runFolder, AGENT_FOLDER[agent], "findings.md");
  if (!record.config.agents.includes(agent)) {
    return { status: "unavailable", path, reason: { kind: "not-applicable", why: `${agent} agent not in this run` } };
  }
  if (!existsSync(path)) {
    return absent({ record, path, phase: "testing" });
  }
  const parsed = parseFindingsMarkdown({ text: readFileSync(path, "utf8") });
  return parsed.status === "ok" ? { status: "ok", value: parsed.rows } : { status: "malformed", path, message: parsed.message };
}

function listMarkdownFiles({ directory }: { directory: string }): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) {
      found.push(...listMarkdownFiles({ directory: full }));
    } else if (entry.endsWith(".md") && entry.toLowerCase() !== "index.md") {
      found.push(full);
    }
  }
  return found.sort();
}

interface BugNotesRead {
  notes: ArtifactRead<BugNoteRecord[]>;
  legacy: LegacyFlakyNote[];
}

function readBugNotes({ record, bugsDir }: { record: RunRecord; bugsDir: string }): BugNotesRead {
  if (!existsSync(bugsDir)) {
    return { notes: absent({ record, path: bugsDir, phase: "triage" }), legacy: [] };
  }
  const notes: BugNoteRecord[] = [];
  const legacy: LegacyFlakyNote[] = [];
  const problems: string[] = [];
  for (const path of listMarkdownFiles({ directory: bugsDir })) {
    const parsed = parseBugNote({ text: readFileSync(path, "utf8") });
    if (parsed.kind === "bug") {
      notes.push({ path, frontmatter: parsed.frontmatter, body: parsed.body });
    } else if (parsed.kind === "legacy-flaky") {
      legacy.push({ path, id: parsed.id });
    } else {
      problems.push(`${path}: ${parsed.message}`);
    }
  }
  if (problems.length > 0) {
    return { notes: { status: "malformed", path: bugsDir, message: problems.join(" | ") }, legacy };
  }
  return { notes: { status: "ok", value: notes }, legacy };
}

// P8-B: `verify/<bugId>.json` is one VerifyResult per bug (verify.ts persist and record-scenarios both write VerifyResultSchema.parse to that path).
function readVerify({ record, verifyDir }: { record: RunRecord; verifyDir: string }): ArtifactRead<VerifyEntry[]> {
  if (!existsSync(verifyDir)) {
    return absent({ record, path: verifyDir, phase: "verifying" });
  }
  const entries: VerifyEntry[] = readdirSync(verifyDir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const path = join(verifyDir, name);
      const bugId = name.replace(/\.json$/, "");
      const parsedResult = readJsonArtifact({ record, path, phase: "verifying", schema: VerifyResultSchema });
      // A result copied under another bug's filename must not be attributed to that bug.
      const result: ArtifactRead<VerifyResult> =
        parsedResult.status === "ok" && parsedResult.value.bugId !== bugId
          ? { status: "malformed", path, message: `file name says ${bugId} but the result is for ${parsedResult.value.bugId}` }
          : parsedResult;
      return {
        path,
        bugId,
        result,
        worktree: result.status === "ok" ? { status: existsSync(result.value.worktreePath) ? "present" : "absent", path: result.value.worktreePath } : null,
      };
    });
  return { status: "ok", value: entries };
}

function readFixRecords({ fixDir }: { fixDir: string }): ArtifactRead<FixRecord[]> {
  if (!existsSync(fixDir)) {
    return { status: "ok", value: [] };
  }
  const records: FixRecord[] = [];
  const problems: string[] = [];
  for (const name of readdirSync(fixDir).filter((entry) => entry.endsWith(".json")).sort()) {
    const path = join(fixDir, name);
    try {
      const parsed = FixRecordSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
      if (!parsed.success) {
        problems.push(`${name}: ${describeIssues({ error: parsed.error })}`);
      } else if (`${parsed.data.bugId}.json` !== name) {
        problems.push(`${name}: file name says ${name.replace(/\.json$/, "")} but the record is for ${parsed.data.bugId}`);
      } else {
        records.push(parsed.data);
      }
    } catch (error) {
      problems.push(`${name}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return problems.length > 0 ? { status: "malformed", path: fixDir, message: problems.join(" | ") } : { status: "ok", value: records };
}

function collectProblems({ model }: { model: Omit<RunModel, "problems"> }): ReadProblem[] {
  const reads: ArtifactRead<unknown>[] = [
    model.plan,
    model.routes,
    model.triage,
    model.baseline,
    model.capacity,
    model.resources,
    model.steps,
    model.bugNotes,
    model.reproResults,
    model.verify,
    model.fix,
    ...Object.values(model.findings),
  ];
  if (model.verify.status === "ok") {
    reads.push(...model.verify.value.map((entry) => entry.result));
  }
  const problems: ReadProblem[] = [];
  for (const read of reads) {
    if (read.status === "malformed") {
      problems.push({ path: read.path, message: read.message });
    }
    if (read.status === "unavailable" && read.reason.kind === "missing") {
      problems.push({ path: read.path, message: "expected for a completed phase but missing" });
    }
  }
  return problems;
}

/** Read every run artifact through the contract schemas. Nothing is skipped silently. */
export function readRun({ paths }: { paths: RunPaths }): RunReadResult {
  if (!existsSync(paths.runJson)) {
    return { status: "failed", problems: [{ path: paths.runJson, message: "run.json is missing" }] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(paths.runJson, "utf8"));
  } catch (error) {
    return { status: "failed", problems: [{ path: paths.runJson, message: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` }] };
  }
  const parsedRecord = RunRecordSchema.safeParse(raw);
  if (!parsedRecord.success) {
    return { status: "failed", problems: [{ path: paths.runJson, message: describeIssues({ error: parsedRecord.error }) }] };
  }
  const record = parsedRecord.data;
  const notes = readBugNotes({ record, bugsDir: paths.bugsDir });
  const withoutProblems: Omit<RunModel, "problems"> = {
    paths,
    record,
    plan: readJsonArtifact({ record, path: paths.planJson, phase: "mapping", schema: ScenarioPlanSchema }),
    routes: readJsonArtifact({ record, path: paths.routesJson, phase: "mapping", schema: RouteMapSchema }),
    triage: readJsonArtifact({ record, path: paths.triageJson, phase: "triage", schema: TriageFileSchema }),
    // P8-A: `worktree create` requires baseline.json, so it exists before any fix work (fixing phase) begins.
    baseline: readJsonArtifact({ record, path: paths.baselineJson, phase: "fixing", schema: BaselineFileSchema }),
    capacity: readJsonArtifact({ record, path: paths.capacityJson, phase: "preparing", schema: CapacityResultSchema }),
    resources: readJsonArtifact({ record, path: paths.resourcesJson, phase: "preparing", schema: RunResourcesSchema }),
    steps: readJsonlArtifact({ record, path: paths.stepsJsonl, phase: "testing", schema: StepLogEntrySchema }),
    findings: {
      functional: readFindings({ record, runFolder: paths.runFolder, agent: "functional" }),
      chaos: readFindings({ record, runFolder: paths.runFolder, agent: "chaos" }),
      visual: readFindings({ record, runFolder: paths.runFolder, agent: "visual" }),
    },
    bugNotes: notes.notes,
    legacyFlakyNotes: notes.legacy,
    // P7: repro/results.jsonl holds one ReproResult per attempt line, every target (results-store.ts).
    reproResults: readJsonlArtifact({ record, path: join(paths.reproDir, "results.jsonl"), phase: "reproducing", schema: ReproResultSchema }),
    verify: readVerify({ record, verifyDir: paths.verifyDir }),
    fix: readFixRecords({ fixDir: paths.fixDir }),
  };
  return { status: "ok", model: { ...withoutProblems, problems: collectProblems({ model: withoutProblems }) } };
}

/** Evidence paths are shown absolute; relative ones are resolved against the run folder. */
export function absoluteEvidencePath({ runFolder, path }: { runFolder: string; path: string }): string {
  return isAbsolute(path) ? path : resolve(runFolder, path);
}
