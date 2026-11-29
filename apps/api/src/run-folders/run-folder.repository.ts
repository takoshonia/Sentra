import { open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import {
  FixRecordSchema,
  PlanPreviewSchema,
  RunMetricsSchema,
  RunResourcesSchema,
  RunRecordSchema,
  ScenarioPlanSchema,
  TriageFileSchema,
  VerifyResultSchema,
} from "@sentra/contracts";
import type { Agent, FindingRow, FixRecord, PlanPreview, RunMetrics, RunRecord, RunResources, ScenarioPlan, TriageResult, VerifyState } from "@sentra/contracts";
import { parseBugNoteMarkdown, parseFindingsMarkdown } from "./run-folder.parsers";
import type { ParsedBugNote } from "./run-folder.parsers";
import { isValidRunId } from "./run-id";

const AGENT_FOLDER: Record<Agent, string> = { functional: "FN", chaos: "CH", visual: "VS" };

interface RunIdParams {
  runId: string;
}

interface SafeParseSchema<Value> {
  safeParse(input: unknown): { success: true; data: Value } | { success: false; error: { issues: readonly { message: string; path: readonly PropertyKey[] }[] } };
}

interface ReadJsonParams<Value> {
  path: string;
  schema: SafeParseSchema<Value>;
}

export interface ReadStepsParams extends RunIdParams {
  byteOffset: number;
}

/** Complete lines (each ends with a newline) read from `byteOffset`; a partial last line is left for the next read. */
export interface StepsChunk {
  lines: string[];
  nextByteOffset: number;
}

export interface ResolveFileParams extends RunIdParams {
  relativePath: string;
}

export class RunFolderRepository {
  private readonly runsRoot: string;
  private readonly loggedProblems = new Set<string>();

  constructor({ runsRoot }: { runsRoot: string }) {
    this.runsRoot = runsRoot;
  }

  private runFolder(runId: string): string | null {
    return isValidRunId(runId) ? join(this.runsRoot, runId) : null;
  }

  /** Log each distinct problem once so polling does not flood the console. */
  private logSkip({ path, reason }: { path: string; reason: string }): void {
    const key = `${path}|${reason}`;
    if (!this.loggedProblems.has(key)) {
      this.loggedProblems.add(key);
      console.warn(`[run-folders] skipped ${path}: ${reason}`);
    }
  }

  private async readText({ path }: { path: string }): Promise<string | null> {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        this.logSkip({ path, reason: `unreadable: ${error instanceof Error ? error.message : String(error)}` });
      }
      return null;
    }
  }

  private async readJson<Value>({ path, schema }: ReadJsonParams<Value>): Promise<Value | null> {
    const text = await this.readText({ path });
    if (text === null) {
      return null;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      this.logSkip({ path, reason: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` });
      return null;
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      this.logSkip({ path, reason: `${issue?.path.map(String).join(".") ?? ""}: ${issue?.message ?? "invalid"}` });
      return null;
    }
    return parsed.data;
  }

  private async listFiles({ directory, extension }: { directory: string; extension: string }): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return [];
    }
    return names.filter((name) => name.endsWith(extension)).sort().map((name) => join(directory, name));
  }

  async listRunIds(): Promise<string[]> {
    try {
      const entries = await readdir(this.runsRoot, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory() && isValidRunId(entry.name)).map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  async runFolderExists({ runId }: RunIdParams): Promise<boolean> {
    const folder = this.runFolder(runId);
    if (folder === null) {
      return false;
    }
    try {
      return (await stat(folder)).isDirectory();
    } catch {
      return false;
    }
  }

  async readRecord({ runId }: RunIdParams): Promise<RunRecord | null> {
    const folder = this.runFolder(runId);
    return folder === null ? null : this.readJson({ path: join(folder, "run.json"), schema: RunRecordSchema });
  }

  async readMetrics({ runId }: RunIdParams): Promise<RunMetrics | null> {
    const folder = this.runFolder(runId);
    return folder === null ? null : this.readJson({ path: join(folder, "metrics.json"), schema: RunMetricsSchema });
  }

  /** null until `plan compile` has written a valid `plan.json`. */
  async readPlan({ runId }: RunIdParams): Promise<ScenarioPlan | null> {
    const folder = this.runFolder(runId);
    return folder === null ? null : this.readJson({ path: join(folder, "plan.json"), schema: ScenarioPlanSchema });
  }

  /** The auto-check plan preview, while or after the run pauses for approval. */
  async readPreview({ runId }: RunIdParams): Promise<PlanPreview | null> {
    const folder = this.runFolder(runId);
    return folder === null ? null : this.readJson({ path: join(folder, "preview.json"), schema: PlanPreviewSchema });
  }

  async readResources({ runId }: RunIdParams): Promise<RunResources | null> {
    const folder = this.runFolder(runId);
    return folder === null ? null : this.readJson({ path: join(folder, "resources.json"), schema: RunResourcesSchema });
  }

  /** Empty array when the agent has not written findings or the file is unparseable. */
  async readFindings({ runId, agent }: RunIdParams & { agent: Agent }): Promise<FindingRow[]> {
    const folder = this.runFolder(runId);
    if (folder === null) {
      return [];
    }
    const path = join(folder, AGENT_FOLDER[agent], "findings.md");
    const text = await this.readText({ path });
    if (text === null) {
      return [];
    }
    const parsed = parseFindingsMarkdown({ text });
    if (parsed.status === "skip") {
      this.logSkip({ path, reason: parsed.reason });
      return [];
    }
    return parsed.value;
  }

  async readBugNotes({ runId }: RunIdParams): Promise<ParsedBugNote[]> {
    const folder = this.runFolder(runId);
    if (folder === null) {
      return [];
    }
    const notes: ParsedBugNote[] = [];
    for (const path of await this.listFiles({ directory: join(folder, "bugs"), extension: ".md" })) {
      if (path.toLowerCase().endsWith(`${sep}index.md`)) {
        continue;
      }
      const text = await this.readText({ path });
      if (text === null) {
        continue;
      }
      const parsed = parseBugNoteMarkdown({ text });
      if (parsed.status === "skip") {
        this.logSkip({ path, reason: parsed.reason });
      } else if (parsed.value !== null) {
        notes.push(parsed.value);
      }
    }
    return notes;
  }

  async readTriage({ runId }: RunIdParams): Promise<TriageResult[]> {
    const folder = this.runFolder(runId);
    if (folder === null) {
      return [];
    }
    const file = await this.readJson({ path: join(folder, "triage.json"), schema: TriageFileSchema });
    return file?.results ?? [];
  }

  /** Keyed by bug id, taken from `verify/<bugId>.json`; a file naming another bug is skipped. */
  async readVerifyStates({ runId }: RunIdParams): Promise<Record<string, VerifyState>> {
    const folder = this.runFolder(runId);
    const states: Record<string, VerifyState> = {};
    if (folder === null) {
      return states;
    }
    for (const path of await this.listFiles({ directory: join(folder, "verify"), extension: ".json" })) {
      const result = await this.readJson({ path, schema: VerifyResultSchema });
      if (result === null) {
        continue;
      }
      if (!path.endsWith(`${sep}${result.bugId}.json`)) {
        this.logSkip({ path, reason: `file name does not match bug ${result.bugId}` });
        continue;
      }
      states[result.bugId] = result.state;
    }
    return states;
  }

  async readFixes({ runId }: RunIdParams): Promise<FixRecord[]> {
    const folder = this.runFolder(runId);
    if (folder === null) {
      return [];
    }
    const fixes: FixRecord[] = [];
    for (const path of await this.listFiles({ directory: join(folder, "fix"), extension: ".json" })) {
      const fix = await this.readJson({ path, schema: FixRecordSchema });
      if (fix !== null) {
        fixes.push(fix);
      }
    }
    return fixes;
  }

  /** Complete `steps.jsonl` lines from `byteOffset`. Cutting at the last newline keeps multi-byte characters whole. */
  async readStepsSince({ runId, byteOffset }: ReadStepsParams): Promise<StepsChunk> {
    const folder = this.runFolder(runId);
    const unchanged: StepsChunk = { lines: [], nextByteOffset: byteOffset };
    if (folder === null) {
      return unchanged;
    }
    let handle;
    try {
      handle = await open(join(folder, "steps.jsonl"), "r");
    } catch {
      return unchanged;
    }
    try {
      const { size } = await handle.stat();
      if (size <= byteOffset) {
        return unchanged;
      }
      const buffer = Buffer.alloc(size - byteOffset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, byteOffset);
      const lastNewline = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
      if (lastNewline < 0) {
        return unchanged;
      }
      const lines = buffer.subarray(0, lastNewline).toString("utf8").split("\n");
      return { lines, nextByteOffset: byteOffset + lastNewline + 1 };
    } finally {
      await handle.close();
    }
  }

  /**
   * Absolute path of a regular file inside the run folder, or null. Both the folder and the file are
   * realpath-resolved, so `..` segments and symlinks that leave the folder are refused.
   */
  async resolveRunFile({ runId, relativePath }: ResolveFileParams): Promise<string | null> {
    const folder = this.runFolder(runId);
    if (folder === null || relativePath === "" || relativePath.includes("\0")) {
      return null;
    }
    try {
      const folderReal = await realpath(folder);
      const fileReal = await realpath(resolve(folderReal, relativePath));
      if (!fileReal.startsWith(folderReal + sep)) {
        return null;
      }
      return (await stat(fileReal)).isFile() ? fileReal : null;
    } catch {
      return null;
    }
  }
}
