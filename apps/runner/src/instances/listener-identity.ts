import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { descendantsOf, readProcessTable } from "../run/process-identity";
import { IS_WINDOWS, runPowerShell } from "../run/platform";
import { canonicalPathSync } from "./fs-paths";

const execFileAsync = promisify(execFile);

export type ListeningPidsResult = { ok: true; pids: number[] } | { ok: false; reason: string };

/** Why a process working directory is not known. `unsupported`: the platform cannot report it at all (Windows). */
export type ProcessCwdResult =
  | { kind: "read"; cwd: string }
  | { kind: "unreadable" }
  | { kind: "unsupported"; code: "process-cwd-unsupported"; reason: string };

/** `lsof -Fp` output is `p<pid>` lines. Exit 1 with empty output means no match. */
async function lsofPids({ args }: { args: string[] }): Promise<{ ok: true; pids: number[]; raw: string } | { ok: false; reason: string }> {
  try {
    const { stdout } = await execFileAsync("lsof", args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, pids: [...stdout.matchAll(/^p(\d+)$/gm)].map((match) => Number(match[1])), raw: stdout };
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string };
    if (failed.code === 1) {
      return { ok: true, pids: [], raw: failed.stdout ?? "" };
    }
    return { ok: false, reason: `lsof unavailable or failed (${String(failed.code ?? "unknown")})` };
  }
}

/** Windows: `Get-NetTCPConnection` (locale-independent, unlike `netstat` state names). No listener is an empty answer, not an error. */
async function windowsListeningPids({ port }: { port: number }): Promise<ListeningPidsResult> {
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535) {
    return { ok: false, reason: `invalid port ${port}` };
  }
  try {
    const stdout = await runPowerShell({
      script: `Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | ForEach-Object { $_.OwningProcess }`,
    });
    const pids = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^\d+$/.test(line))
      .map(Number);
    return { ok: true, pids: [...new Set(pids)] };
  } catch (error) {
    return { ok: false, reason: `Get-NetTCPConnection unavailable or failed (${error instanceof Error ? error.message.split("\n")[0] : String(error)})` };
  }
}

/** PIDs listening (TCP, any local address) on `port`. */
export function listeningPids({ port }: { port: number }): Promise<ListeningPidsResult> {
  if (IS_WINDOWS) {
    return windowsListeningPids({ port });
  }
  return lsofPids({ args: ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"] }).then((result) => (result.ok ? { ok: true, pids: [...new Set(result.pids)] } : result));
}

/** Working directory of a process (canonical path). Windows exposes no other process's cwd without native code. */
export async function readProcessCwd({ pid }: { pid: number }): Promise<ProcessCwdResult> {
  if (IS_WINDOWS) {
    return { kind: "unsupported", code: "process-cwd-unsupported", reason: "Windows does not expose another process's working directory to the runner" };
  }
  const result = await lsofPids({ args: ["-a", "-p", String(pid), "-d", "cwd", "-Fn"] });
  if (!result.ok) {
    return { kind: "unreadable" };
  }
  const line = result.raw.split("\n").find((entry) => entry.startsWith("n"));
  if (line === undefined) {
    return { kind: "unreadable" };
  }
  try {
    return { kind: "read", cwd: canonicalPathSync({ path: line.slice(1) }) };
  } catch {
    return { kind: "read", cwd: line.slice(1) };
  }
}

/** Current working directory of a process, or null when unknown (always null on Windows; see `readProcessCwd`). */
export async function processCwd({ pid }: { pid: number }): Promise<string | null> {
  const result = await readProcessCwd({ pid });
  return result.kind === "read" ? result.cwd : null;
}

/** The owned process plus every descendant PID, from one process-table snapshot. */
export async function ownedTreePids({ rootPid }: { rootPid: number }): Promise<number[]> {
  const rows = await readProcessTable();
  return [rootPid, ...descendantsOf({ rows, rootPid }).map((row) => row.pid)];
}
