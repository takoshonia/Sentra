import { execFile, execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Operating-system primitives that differ between POSIX (macOS, Linux) and native Windows. Everything else in the
 * runner stays platform-neutral and asks this module.
 *
 * Windows model (no POSIX process groups, no real signals):
 * - `process.kill(pid, 0)` tests existence on every platform; any terminating signal is `TerminateProcess` on
 *   Windows (Node docs, child_process `subprocess.kill()` and process "Signal events").
 * - A runner-owned root process is journaled with `processGroupId = pid`. On Windows that value is a marker meaning
 *   "stop the whole tree rooted here" (`taskkill /T /F`), not a kernel group id. Group liveness is answered from the
 *   process table: the root or any descendant (by `ParentProcessId`) still running.
 * - Runner-owned roots stay `detached: true` on Windows (DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP in libuv). A
 *   non-detached child would join libuv's kill-on-close job, but that job allows silent breakaway, so only the direct
 *   child (the `cmd.exe` shell) would die with the daemon and its server would be orphaned out of reach of the tree
 *   kill. Detached, the root survives a daemon crash exactly as on POSIX and `run recover` ends the whole tree.
 *   `windowsHide` hides the root's window; console programs it launches may still open their own on a desktop.
 * - Process identity is PID plus `Win32_Process.CreationDate`, read through PowerShell `Get-CimInstance`
 *   (`wmic` is deprecated and missing on current images). The working directory of another process is not
 *   readable without native code, so it is reported as unsupported.
 */
export type PlatformKind = "posix" | "windows";

export const PLATFORM: PlatformKind = process.platform === "win32" ? "windows" : "posix";
export const IS_WINDOWS = PLATFORM === "windows";

const POWERSHELL_TIMEOUT_MS = 15_000;
const POWERSHELL_MAX_BUFFER = 32 * 1024 * 1024;
const TASKKILL_TIMEOUT_MS = 15_000;

/** `-EncodedCommand` takes base64 UTF-16LE, so no quoting rule of cmd, the C runtime or PowerShell can alter the script. */
function powershellArgs({ script }: { script: string }): string[] {
  const prelude = "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ";
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(prelude + script, "utf16le").toString("base64")];
}

export function runPowerShellSync({ script }: { script: string }): string {
  return execFileSync("powershell.exe", powershellArgs({ script }), {
    encoding: "utf8",
    windowsHide: true,
    timeout: POWERSHELL_TIMEOUT_MS,
    maxBuffer: POWERSHELL_MAX_BUFFER,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

export async function runPowerShell({ script }: { script: string }): Promise<string> {
  const { stdout } = await execFileAsync("powershell.exe", powershellArgs({ script }), {
    encoding: "utf8",
    windowsHide: true,
    timeout: POWERSHELL_TIMEOUT_MS,
    maxBuffer: POWERSHELL_MAX_BUFFER,
  });
  return stdout;
}

/** False only when the OS says the PID does not exist (`ESRCH`); `EPERM` means it exists but belongs to someone else. */
export function pidExists({ pid }: { pid: number }): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Windows start time of a PID as an ISO timestamp (millisecond resolution), or null when it does not exist. */
export function readWindowsStartedAt({ pid }: { pid: number }): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !pidExists({ pid })) {
    return null;
  }
  try {
    const output = runPowerShellSync({
      script: `$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${pid}'; if ($null -ne $p) { [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds() }`,
    }).trim();
    if (!/^\d+$/.test(output)) {
      return null;
    }
    return new Date(Number(output)).toISOString();
  } catch {
    return null;
  }
}

/** One row per process, tab separated: pid, parent pid, working set bytes, CPU time in 100 ns units, command line. */
export const WINDOWS_PROCESS_TABLE_SCRIPT = [
  "$tab = [char]9",
  "Get-CimInstance -ClassName Win32_Process | ForEach-Object {",
  "  $command = $_.CommandLine; if ($null -eq $command) { $command = $_.Name }",
  "  $cpu = [uint64]$_.KernelModeTime + [uint64]$_.UserModeTime",
  "  '' + $_.ProcessId + $tab + $_.ParentProcessId + $tab + [uint64]$_.WorkingSetSize + $tab + $cpu + $tab + ($command -replace '[\\r\\n\\t]', ' ')",
  "}",
].join("\n");

export interface WindowsProcessRow {
  pid: number;
  parentPid: number;
  rssKiB: number;
  cpuSeconds: number;
  command: string;
}

export function parseWindowsProcessTable(output: string): WindowsProcessRow[] {
  const rows: WindowsProcessRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\d+)\t(\d+)\t(\d+)\t(\d+)\t(.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    rows.push({
      pid: Number(match[1]),
      parentPid: Number(match[2]),
      rssKiB: Math.round(Number(match[3]) / 1024),
      cpuSeconds: Number(match[4]) / 10_000_000,
      command: match[5] ?? "",
    });
  }
  return rows;
}

/**
 * `taskkill /T /F /PID`: forcibly ends the process and every descendant it can reach from the live root. Returns false
 * when the root does not exist (exit 128) or taskkill failed. Descendants orphaned before the call (their parent
 * already gone) are not reachable from the root and survive; the caller reports them through tree liveness.
 */
export function killWindowsTree({ pid }: { pid: number }): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** The journaled `processGroupId` for a root the runner owns: the POSIX group as read, or the tree-root marker on Windows. */
export function ownedGroupId({ pid, processGroupId }: { pid: number; processGroupId: number | null }): number | null {
  return IS_WINDOWS ? pid : processGroupId;
}

/** Signals that ask a runner process to shut down. Windows adds Ctrl+Break; SIGTERM never arrives there but stays harmless. */
export function shutdownSignals(): NodeJS.Signals[] {
  return IS_WINDOWS ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
}

export interface OpenerCommand {
  command: string;
  args: string[];
}

/**
 * Opens a local file with the desktop's default handler, without a shell. On Windows `explorer.exe <absolute path>`
 * is used rather than `cmd /c start`, so characters such as `&` or `^` in a repository path are never interpreted.
 */
export function fileOpenerCommand({ path }: { path: string }): OpenerCommand {
  if (process.platform === "darwin") {
    return { command: "open", args: [path] };
  }
  if (IS_WINDOWS) {
    return { command: "explorer.exe", args: [resolve(path)] };
  }
  return { command: "xdg-open", args: [path] };
}

/** Python 3 launcher name: Windows installs `python.exe` (`python3` there is often the Microsoft Store stub). */
export function pythonCommand(): string {
  return IS_WINDOWS ? "python" : "python3";
}
