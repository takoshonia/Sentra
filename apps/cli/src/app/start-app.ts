import { spawnSync } from "node:child_process";
import type { DetectedApp } from "@sentra/contracts";
import {
  IS_WINDOWS,
  killWindowsTree,
  parseLsofListeningPorts,
  startCommandProcess,
  substitutePort,
  waitForApp,
} from "@sentra/runner/public";
import type { StartedProcess, StartProcessResult } from "@sentra/runner/public";

/**
 * Starts the user's app for a CLI run and stops exactly the process tree this module started.
 *
 * The start command goes through the runner's `startCommandProcess` (shell, own process group, `PORT`
 * in the environment), so the CLI and the runner share one launch model. Stopping mirrors
 * `scripts/start.mjs`: `taskkill /T /F` on Windows, SIGTERM to the group then SIGKILL after a grace
 * period on POSIX. Nothing else on the machine is touched.
 */

/** Same list as `CliConfigSchema.startCommand`: the command must survive a shell unchanged. */
const SHELL_METACHARACTERS = /[;&|<>$()`\r\n]/;

/** How long the app gets to exit after SIGTERM before the group is killed. */
const KILL_GRACE_MS = 5_000;
/** How long a port a listener opened for itself gets to answer before the timeout stands. */
const PINNED_PORT_PROBE_MS = 2_000;
const MAX_TREE_PIDS = 64;

export interface StartAppParams {
  /** `startCommandTemplate` carries `{port}`; `appDir` is the working directory. */
  app: DetectedApp;
  port: number;
  /** Path on the app's origin that proves it answers, from `sentra.config.json`. */
  readyPath: string;
  timeoutMs: number;
}

export interface StartedApp {
  kind: "started";
  /** Origin without a trailing slash: `http://localhost:<port>`. */
  url: string;
  /** Port the app answers on: Sentra's free port, or the one the start script pinned. */
  port: number;
  /** True when the port came from the app's own start script rather than Sentra's free port. */
  pinnedPort: boolean;
  /** Root of the started process tree. */
  pid: number;
  /** Stops the tree this call started. Idempotent. */
  stop(): Promise<void>;
}

export interface FailedAppStart {
  kind: "failed";
  reason: string;
  /** Last output lines of the start command, oldest first. Empty when nothing was spawned. */
  tail: string[];
}

export type StartAppResult = StartedApp | FailedAppStart;

interface SpawnStartCommandParams {
  command: string;
  cwd: string;
  port: number;
}

interface StopProcessTreeParams {
  started: StartedProcess;
  pid: number;
}

interface TailLinesParams {
  started: StartedProcess;
}

interface SettlesWithinParams {
  settled: Promise<unknown>;
  timeoutMs: number;
}

/**
 * `startCommandProcess` copies `process.env` at spawn time, so `BROWSER=none` is set only around the
 * spawn: Create React App otherwise opens its own tab and fights the CLI's browser choice.
 */
function spawnStartCommand({ command, cwd, port }: SpawnStartCommandParams): StartProcessResult {
  const previous = process.env.BROWSER;
  process.env.BROWSER = "none";
  try {
    return startCommandProcess({ command, cwd, port });
  } finally {
    if (previous === undefined) {
      delete process.env.BROWSER;
    } else {
      process.env.BROWSER = previous;
    }
  }
}

/** True when the promise settled before the timeout; a settled promise clears the timer. */
function settlesWithin({ settled, timeoutMs }: SettlesWithinParams): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    void settled.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function tailLines({ started }: TailLinesParams): string[] {
  const text = started.tail.text();
  return text === "" ? [] : text.split("\n");
}

function childPidsOf({ pid }: { pid: number }): number[] {
  const result = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  if (result.status !== 0 || result.stdout === null) {
    return [];
  }
  return result.stdout
    .split(/\s+/)
    .map((token) => Number(token))
    .filter((child) => Number.isInteger(child) && child > 0);
}

/** The started process and every descendant `pgrep -P` can reach, bounded. */
export function processTreePids({ pid }: { pid: number }): number[] {
  const seen = new Set<number>([pid]);
  let frontier = [pid];
  while (frontier.length > 0 && seen.size < MAX_TREE_PIDS) {
    const next = frontier.flatMap((parent) => childPidsOf({ pid: parent })).filter((child) => !seen.has(child));
    for (const child of next) {
      seen.add(child);
    }
    frontier = next.slice(0, MAX_TREE_PIDS - seen.size);
  }
  return [...seen];
}

function listeningPortsOf({ pids }: { pids: readonly number[] }): number[] {
  const result = spawnSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-p", pids.join(",")], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.stdout === null ? [] : parseLsofListeningPorts({ text: result.stdout });
}

interface PinnedPortParams {
  child: StartedProcess;
  readyPath: string;
  assignedPort: number;
}

/**
 * A start script that sets its own port (`vite --port 3000` behind `npm run dev`) ignores the free port
 * Sentra assigns. After the normal wait times out, the tree's listeners are the only evidence: exactly
 * one new port that answers is the app; zero or several keep the timeout error. Windows has no lsof.
 */
async function pinnedPortAfterTimeout({ child, readyPath, assignedPort }: PinnedPortParams): Promise<number | null> {
  if (IS_WINDOWS) {
    return null;
  }
  const candidates = listeningPortsOf({ pids: processTreePids({ pid: child.identity.pid }) }).filter((candidate) => candidate !== assignedPort);
  const [candidate] = candidates;
  if (candidates.length !== 1 || candidate === undefined) {
    return null;
  }
  const answered = await waitForApp({
    url: `http://localhost:${candidate}${readyPath}`,
    timeoutMs: PINNED_PORT_PROBE_MS,
    started: child,
  });
  return answered.answered ? candidate : null;
}

async function stopProcessTree({ started, pid }: StopProcessTreeParams): Promise<void> {
  if (IS_WINDOWS) {
    // Windows has no process groups; the start command is a tree rooted at `pid` (see platform.ts).
    killWindowsTree({ pid });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // The group is already gone.
  }
  const exitedInTime = await settlesWithin({ settled: started.exited, timeoutMs: KILL_GRACE_MS });
  if (!exitedInTime) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
  }
}

/**
 * Starts the detected app and waits until it answers `readyPath`. A start command that exits early
 * fails the wait immediately instead of burning the whole timeout. On failure the process tree is
 * stopped before the result is returned.
 */
export async function startApp({ app, port, readyPath, timeoutMs }: StartAppParams): Promise<StartAppResult> {
  if (SHELL_METACHARACTERS.test(app.startCommandTemplate)) {
    return {
      kind: "failed",
      reason: "the start command contains shell metacharacters; refusing to run it",
      tail: [],
    };
  }

  const command = substitutePort({ command: app.startCommandTemplate, port });
  const url = `http://localhost:${port}`;
  const started = spawnStartCommand({ command, cwd: app.appDir, port });
  if (!started.started) {
    return { kind: "failed", reason: started.reason, tail: [] };
  }

  const child = started.process;
  const pid = child.identity.pid;
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    stopped = true;
    await stopProcessTree({ started: child, pid });
  };

  const answered = await waitForApp({ url: `${url}${readyPath}`, timeoutMs, started: child });
  if (!answered.answered) {
    const pinned = await pinnedPortAfterTimeout({ child, readyPath, assignedPort: port });
    if (pinned !== null) {
      return { kind: "started", url: `http://localhost:${pinned}`, port: pinned, pinnedPort: true, pid, stop };
    }
    await stop();
    return { kind: "failed", reason: answered.detail, tail: tailLines({ started: child }) };
  }

  return { kind: "started", url, port, pinnedPort: false, pid, stop };
}
