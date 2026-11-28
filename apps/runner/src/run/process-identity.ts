import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { IS_WINDOWS, parseWindowsProcessTable, readWindowsStartedAt, runPowerShell, runPowerShellSync, WINDOWS_PROCESS_TABLE_SCRIPT } from "./platform";

const execFileAsync = promisify(execFile);
const PS_ENV = { ...process.env, LC_ALL: "C", LANG: "C" };

/** Who a process is: PID plus start time. A PID alone is never identity, PIDs are reused. */
export interface ProcessIdentity {
  pid: number;
  /** ISO time from `ps lstart` (second resolution) on POSIX, from `Win32_Process.CreationDate` (millisecond) on Windows. */
  startedAt: string;
  /** Null on Windows, which has no POSIX process groups. */
  processGroupId: number | null;
}

export interface ProcessRow {
  pid: number;
  parentPid: number;
  /** Null on Windows, which has no POSIX process groups. */
  processGroupId: number | null;
  rssKiB: number;
  cpuSeconds: number;
  command: string;
}

function parseStartTime(raw: string): string | null {
  const parsed = new Date(raw.trim());
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** `ps lstart` looks like "Sat Nov 28 17:56:56 2026" (C locale). Null when the process does not exist. */
export function readProcessIdentity({ pid }: { pid: number }): ProcessIdentity | null {
  if (IS_WINDOWS) {
    const startedAt = readWindowsStartedAt({ pid });
    return startedAt === null ? null : { pid, startedAt, processGroupId: null };
  }
  try {
    const output = execFileSync("ps", ["-o", "lstart=,pgid=", "-p", String(pid)], {
      encoding: "utf8",
      env: PS_ENV,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = /^(.+\d{4})\s+(\d+)$/.exec(output);
    if (match === null) {
      return null;
    }
    const startedAt = parseStartTime(match[1] ?? "");
    return startedAt === null ? null : { pid, startedAt, processGroupId: Number(match[2]) };
  } catch {
    return null;
  }
}

export function isSameProcess({ pid, startedAt }: { pid: number; startedAt: string }): boolean {
  return readProcessIdentity({ pid })?.startedAt === startedAt;
}

/** `ps time` is `[[D-]HH:]MM:SS[.ff]`. */
export function parseCpuTime(raw: string): number {
  const [dayPart, clockPart] = raw.includes("-") ? raw.split("-", 2) : [undefined, raw];
  const clock = (clockPart ?? "0").split(":").map(Number);
  const seconds = clock.reduce((total, part) => total * 60 + (Number.isFinite(part) ? part : 0), 0);
  return seconds + (dayPart === undefined ? 0 : Number(dayPart) * 86400);
}

export function parseProcessTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    rows.push({
      pid: Number(match[1]),
      parentPid: Number(match[2]),
      processGroupId: Number(match[3]),
      rssKiB: Number(match[4]),
      cpuSeconds: parseCpuTime(match[5] ?? "0"),
      command: match[6] ?? "",
    });
  }
  return rows;
}

function fromWindowsRows(output: string): ProcessRow[] {
  return parseWindowsProcessTable(output).map((row) => ({ ...row, processGroupId: null }));
}

export async function readProcessTable(): Promise<ProcessRow[]> {
  if (IS_WINDOWS) {
    return fromWindowsRows(await runPowerShell({ script: WINDOWS_PROCESS_TABLE_SCRIPT }));
  }
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,pgid=,rss=,time=,command="], {
    encoding: "utf8",
    env: PS_ENV,
    maxBuffer: 32 * 1024 * 1024,
  });
  return parseProcessTable(stdout);
}

/** Synchronous process table for callers that cannot await (pool hooks, process-tree liveness). */
export function readProcessTableSync(): ProcessRow[] {
  if (IS_WINDOWS) {
    return fromWindowsRows(runPowerShellSync({ script: WINDOWS_PROCESS_TABLE_SCRIPT }));
  }
  return parseProcessTable(
    execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,rss=,time=,command="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 32 * 1024 * 1024 }),
  );
}

/** Every descendant of `rootPid` (excluding the root). */
export function descendantsOf({ rows, rootPid }: { rows: ProcessRow[]; rootPid: number }): ProcessRow[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    children.set(row.parentPid, [...(children.get(row.parentPid) ?? []), row]);
  }
  const found: ProcessRow[] = [];
  const queue = [...(children.get(rootPid) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift();
    if (next === undefined || found.some((row) => row.pid === next.pid)) {
      continue;
    }
    found.push(next);
    queue.push(...(children.get(next.pid) ?? []));
  }
  return found;
}
