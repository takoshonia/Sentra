import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { ownedGroupId } from "./platform";
import { readProcessIdentity } from "./process-identity";
import type { ProcessIdentity } from "./process-identity";

export const START_OUTPUT_TAIL_LINES = 20;
const POLL_INTERVAL_MS = 500;
const PROBE_TIMEOUT_MS = 2_000;
const MAX_PARTIAL_LINE_CHARS = 8_192;

export type ProbeResult = { answered: true; status: number } | { answered: false; reason: string };

/**
 * One HTTP GET. "The app answers" means any HTTP response below 500; a connection error, a timeout or a
 * 5xx (a dev server still booting behind a proxy) means not yet.
 */
export async function probeApp({ url, timeoutMs = PROBE_TIMEOUT_MS }: { url: string; timeoutMs?: number }): Promise<ProbeResult> {
  try {
    const response = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel();
    return response.status < 500 ? { answered: true, status: response.status } : { answered: false, reason: `HTTP ${response.status}` };
  } catch (error) {
    return { answered: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Last N lines of a stream pair, bounded in memory. */
export class OutputTail {
  private readonly lines: string[] = [];
  private partial = "";

  constructor(private readonly maxLines: number = START_OUTPUT_TAIL_LINES) {}

  push({ chunk }: { chunk: string }): void {
    const pieces = (this.partial + chunk).split(/\r?\n/);
    this.partial = (pieces.pop() ?? "").slice(-MAX_PARTIAL_LINE_CHARS);
    for (const line of pieces) {
      this.lines.push(line);
    }
    if (this.lines.length > this.maxLines) {
      this.lines.splice(0, this.lines.length - this.maxLines);
    }
  }

  /** Includes an unterminated final line. */
  text(): string {
    const all = this.partial === "" ? this.lines : [...this.lines, this.partial];
    return all.slice(-this.maxLines).join("\n");
  }
}

export function substitutePort({ command, port }: { command: string; port: number }): string {
  return command.split("{port}").join(String(port));
}

export async function findFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

/** A start command the runner launched. The runner owns it and may stop it. */
export interface StartedProcess {
  child: ChildProcess;
  identity: ProcessIdentity;
  tail: OutputTail;
  command: string;
  /** Resolves once the process exited. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  exitState(): { code: number | null; signal: NodeJS.Signals | null } | null;
}

export interface StartProcessParams {
  /** Already contains the final port. */
  command: string;
  cwd: string;
  port: number;
}

export type StartProcessResult = { started: true; process: StartedProcess } | { started: false; reason: string };

/**
 * Runs a start command in its own process group (so it can be stopped as a unit) with PORT in the
 * environment. The caller journals the returned identity before relying on the process.
 */
export function startCommandProcess({ command, cwd, port }: StartProcessParams): StartProcessResult {
  const child = spawn(command, {
    cwd,
    shell: true,
    // Windows: detached keeps the shell out of libuv's kill-on-close job, so like POSIX the tree outlives a crashed
    // daemon and `run recover` stops it as a tree (`taskkill /T /F`) from the journaled root. See platform.ts.
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port) },
  });
  const pid = child.pid;
  if (pid === undefined) {
    return { started: false, reason: "the start command could not be spawned" };
  }
  const read = readProcessIdentity({ pid });
  const identity = read === null ? { pid, startedAt: new Date().toISOString(), processGroupId: pid } : { ...read, processGroupId: ownedGroupId({ pid, processGroupId: read.processGroupId }) };
  const tail = new OutputTail();
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => tail.push({ chunk }));
  child.stderr?.on("data", (chunk: string) => tail.push({ chunk }));
  let exitState: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => {
      exitState = { code, signal };
      resolve(exitState);
    });
    child.once("error", (error) => {
      tail.push({ chunk: `${error.message}\n` });
      exitState = { code: null, signal: null };
      resolve(exitState);
    });
  });
  return { started: true, process: { child, identity, tail, command, exited, exitState: () => exitState } };
}

export type WaitForAppResult =
  | { answered: true; status: number }
  | { answered: false; reason: "timeout" | "process-exited" | "cancelled"; detail: string };

export interface WaitForAppParams {
  url: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** When provided, a non-zero exit of the start command fails the wait immediately. */
  started?: StartedProcess;
  intervalMs?: number;
}

/** Polls the URL until it answers, the budget ends, the run is cancelled or the start command fails. */
export async function waitForApp({ url, timeoutMs, signal, started, intervalMs = POLL_INTERVAL_MS }: WaitForAppParams): Promise<WaitForAppResult> {
  const deadline = Date.now() + timeoutMs;
  let lastReason = "no response";
  while (true) {
    if (signal?.aborted === true) {
      return { answered: false, reason: "cancelled", detail: "run cancelled while waiting for the app" };
    }
    const probe = await probeApp({ url, timeoutMs: Math.min(PROBE_TIMEOUT_MS, Math.max(250, deadline - Date.now())) });
    if (probe.answered) {
      return probe;
    }
    lastReason = probe.reason;
    const exit = started?.exitState() ?? null;
    if (exit !== null && exit.code !== 0) {
      return {
        answered: false,
        reason: "process-exited",
        detail: `start command exited with ${exit.signal !== null ? `signal ${exit.signal}` : `code ${exit.code ?? "unknown"}`}`,
      };
    }
    if (Date.now() + intervalMs >= deadline) {
      return { answered: false, reason: "timeout", detail: `no answer within ${Math.round(timeoutMs / 1000)} s (${lastReason})` };
    }
    await new Promise((done) => setTimeout(done, intervalMs));
  }
}
