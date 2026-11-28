import { execFile, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadSummary } from "../counting/load-summary";
import type { RunLocator } from "../counting/load-summary";
import { buildMetrics } from "../counting/metrics";
import { AGENT_FOLDER } from "../counting/read-run";
import { buildReportConfig, reportLocations, writeReportInputs } from "../counting/report-config";
import { fileOpenerCommand, pythonCommand } from "../run/platform";
import { writeJsonAtomic } from "../run/run-folder";
import type { CommandHandler } from "./registry";

const execFileAsync = promisify(execFile);
const BUILD_OUTPUT_LIMIT_BYTES = 1024 * 1024;

/** The qa-run-report build script. Unchanged by P9; `SENTRA_HOME` (default: this checkout) locates it. */
function buildScriptPath(): string | null {
  const home = process.env["SENTRA_HOME"] ?? fileURLToPath(new URL("../../../../", import.meta.url));
  for (const skillsDir of [".claude/skills", ".ai/skills"]) {
    const candidate = join(home, skillsDir, "qa-run-report", "scripts", "build_report.py");
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function openInBrowser({ path }: { path: string }): boolean {
  const opener = fileOpenerCommand({ path });
  try {
    const child = spawn(opener.command, opener.args, { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * `report`: build config + projected inputs from the same validated model as the chat tables, run the
 * qa-run-report script within the cleanup grace, copy findings next to it and open the HTML.
 * A failed build keeps every artifact and names the exact failure and paths.
 */
export function createReportHandler(locator: RunLocator): CommandHandler<"report"> {
  return async (request) => {
    const loaded = loadSummary({ locator, runId: request.runId });
    if (loaded.status === "failed") {
      return { ok: false, error: { code: loaded.code, message: loaded.message } };
    }
    const { summary, paths } = loaded;
    const built = buildMetrics({ summary });
    if (built.status === "failed") {
      return { ok: false, error: { code: built.code, message: built.message } };
    }
    writeJsonAtomic({ path: paths.metricsJson, value: built.metrics });

    const locations = reportLocations({ reportDir: paths.reportDir });
    mkdirSync(locations.reportDir, { recursive: true });
    writeReportInputs({ summary, locations });
    const config = buildReportConfig({ summary, metrics: built.metrics, locations });
    writeJsonAtomic({ path: locations.configPath, value: config });
    const partial = built.metrics.terminalState !== "finished";

    const script = buildScriptPath();
    if (script === null) {
      return { ok: false, error: { code: "report-script-missing", message: `qa-run-report build_report.py not found; config kept at ${locations.configPath}` } };
    }
    try {
      const { stdout } = await execFileAsync(pythonCommand(), [script, locations.configPath], {
        timeout: summary.model.record.config.limits.cleanupGraceMs,
        maxBuffer: BUILD_OUTPUT_LIMIT_BYTES,
      });
      writeFileSync(join(locations.reportDir, "build-output.txt"), stdout, "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: { code: "report-build-failed", message: `report build failed: ${detail}; config and evidence kept at ${locations.reportDir} (run folder ${paths.runFolder})` },
      };
    }
    for (const agent of summary.model.record.config.agents) {
      const folder = AGENT_FOLDER[agent];
      const source = join(locations.projectedRunDir, folder, "findings.md");
      if (existsSync(source)) {
        copyFileSync(source, join(locations.reportDir, `findings-${folder}.md`));
      }
    }
    const opened = request.open === false ? false : openInBrowser({ path: locations.htmlPath });
    return { ok: true, result: { reportPath: locations.htmlPath, configPath: locations.configPath, opened, partial } };
  };
}
