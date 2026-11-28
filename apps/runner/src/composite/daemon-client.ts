import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RunnerResponseSchema } from "@sentra/contracts";
import type { RunnerCommand, RunnerRequest, RunnerResponse } from "@sentra/contracts";
import { shutdownSignals } from "../run/platform";
import type { HealthResponse } from "../server";

export const DEFAULT_DAEMON_PORT = 5182;
export const DAEMON_HOST = "127.0.0.1";
const START_TIMEOUT_MS = 15_000;

/** The reply of one command when it answered `ok: true`. */
export type OkResponse<Command extends RunnerCommand> = Extract<RunnerResponse, { command: Command; ok: true }>;

/** `SENTRA_RUNNER_PORT`, else `PORT`, else 5182. */
export function resolveDaemonPort(): number {
  return Number(process.env.SENTRA_RUNNER_PORT ?? process.env.PORT ?? DEFAULT_DAEMON_PORT);
}

export function isOkResponseFor<Command extends RunnerCommand>(response: RunnerResponse, command: Command): response is OkResponse<Command> {
  return response.command === command && response.ok;
}

export async function fetchHealth(port: number): Promise<HealthResponse | null> {
  try {
    const response = await fetch(`http://${DAEMON_HOST}:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return response.ok ? ((await response.json()) as HealthResponse) : null;
  } catch {
    return null;
  }
}

export async function postCommand({ port, request }: { port: number; request: RunnerRequest }): Promise<RunnerResponse> {
  const response = await fetch(`http://${DAEMON_HOST}:${port}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  const body: unknown = await response.json();
  const parsed = RunnerResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(`runner answered ${response.status}: ${JSON.stringify(body)}`);
  }
  return parsed.data;
}

export async function startDaemon({ port, foreground }: { port: number; foreground: boolean }): Promise<RunnerResponse> {
  const running = await fetchHealth(port);
  if (running !== null) {
    return { command: "daemon start", ok: true, result: { port: running.port, pid: running.pid } };
  }
  if (foreground) {
    const { startRunnerServer } = await import("../server");
    const server = await startRunnerServer({ port });
    for (const signal of shutdownSignals()) {
      process.once(signal, () => void server.shutdown());
    }
    console.error(`runner listening on http://${DAEMON_HOST}:${server.port} (pid ${server.pid}), Ctrl-C to stop`);
    await server.closed;
    process.exit(0);
  }
  const serverPath = fileURLToPath(new URL("../server.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), serverPath], {
    // Windows: detached is what lets the daemon outlive this CLI (it is not put in libuv's kill-on-close job).
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: { ...process.env, PORT: String(port) },
  });
  child.unref();
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const health = await fetchHealth(port);
    if (health !== null) {
      return { command: "daemon start", ok: true, result: { port: health.port, pid: health.pid } };
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return {
    command: "daemon start",
    ok: false,
    error: { code: "daemon-start-timeout", message: `runner did not answer on port ${port} within ${START_TIMEOUT_MS} ms` },
  };
}
