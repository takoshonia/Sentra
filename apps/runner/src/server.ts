import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { RunnerRequestSchema } from "@sentra/contracts";
import type { RunnerError } from "@sentra/contracts";
import { BrowserPool } from "./browser/pool";
import type { PoolHooks } from "./browser/pool";
import { SessionManager } from "./browser/session-manager";
import type { SessionHooks } from "./browser/session-manager";
import type { CommandRegistry } from "./commands/registry";
import { createCommandRegistry } from "./commands/registry";
import type { DaemonControl } from "./commands/daemon";
import { StepExecutor } from "./browser/execute-step";
import { shutdownSignals } from "./run/platform";
import { RunManager } from "./run/run-manager";
import { appendConditionEvents } from "./run/step-log";

export const DEFAULT_RUNNER_PORT = 5182;
const LOOPBACK_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1024 * 1024;

/** HTTP-level failure that is not a command response (malformed body, forbidden caller). */
export interface TransportFailure {
  ok: false;
  error: RunnerError;
}

export interface HealthResponse {
  status: "ok";
  pid: number;
  port: number;
}

export interface CreateRunnerAppParams {
  registry: CommandRegistry;
  daemon: DaemonControl;
}

function transportFailure(code: string, message: string): TransportFailure {
  return { ok: false, error: { code, message } };
}

/**
 * Thin HTTP transport: guard the caller, parse the request with the contract, dispatch, answer.
 * Dispatched commands answer 200 with the contract envelope (`ok` carries success); 400 means the
 * body is not a contract request, 403 a caller that is not the local CLI.
 */
export function createRunnerApp({ registry, daemon }: CreateRunnerAppParams): Hono {
  const app = new Hono();
  const allowedHosts = new Set([`127.0.0.1:${daemon.port}`, `localhost:${daemon.port}`, `[::1]:${daemon.port}`]);

  // DNS-rebinding and browser-originated CSRF guard: only same-machine, non-browser callers.
  app.use("*", async (c, next) => {
    const host = c.req.header("host") ?? "";
    if (!allowedHosts.has(host) || c.req.header("origin") !== undefined) {
      return c.json(transportFailure("forbidden", "only the local CLI may call the runner"), 403);
    }
    await next();
  });

  app.get("/health", (c) => c.json({ status: "ok", pid: daemon.pid, port: daemon.port } satisfies HealthResponse));

  app.post("/command", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json(transportFailure("body-too-large", "request body exceeds 1 MiB"), 413) }), async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(transportFailure("invalid-json", "request body is not JSON"), 400);
    }
    const parsed = RunnerRequestSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.join(".") ?? "";
      return c.json(transportFailure("invalid-request", `${where === "" ? "" : `${where}: `}${issue?.message ?? "invalid request"}`), 400);
    }
    return c.json(await registry.dispatch(parsed.data));
  });

  return app;
}

/**
 * The pool and the session manager are built before the run manager that observes them; these forward
 * to the real hooks once bound.
 */
class LateBoundHooks {
  private pool: PoolHooks = {};
  private session: SessionHooks = {};

  readonly poolForwarder: PoolHooks = {
    onEngineStarted: (info) => this.pool.onEngineStarted?.(info),
    onContextOpened: (info) => this.pool.onContextOpened?.(info),
    onContextClosed: (info) => this.pool.onContextClosed?.(info),
    onEngineStopped: (info) => this.pool.onEngineStopped?.(info),
  };

  readonly sessionForwarder: SessionHooks = {
    opened: (session) => this.session.opened?.(session),
    closed: (info) => this.session.closed?.(info) ?? undefined,
  };

  bind({ pool, session }: { pool: PoolHooks; session: SessionHooks }): void {
    this.pool = pool;
    this.session = session;
  }
}

export interface RunnerServer {
  port: number;
  pid: number;
  /** Closes sessions, the engine this daemon launched, then the listener. Idempotent. */
  shutdown(): Promise<void>;
  /** Resolves once shutdown has finished. */
  closed: Promise<void>;
}

export async function startRunnerServer({ port }: { port: number }): Promise<RunnerServer> {
  const hooks = new LateBoundHooks();
  const pool = new BrowserPool(hooks.poolForwarder);
  const sessions = new SessionManager(pool, hooks.sessionForwarder);
  const runs = new RunManager({ pool, sessions });
  const executor = new StepExecutor();
  hooks.bind({
    pool: runs.poolHooks,
    session: {
      opened: (session) => runs.sessionHooks.opened?.(session),
      closed: async ({ session, summary }) => {
        await runs.sessionHooks.closed?.({ session, summary });
        executor.forget({ sessionId: session.sessionId });
        const location = session.runId === null ? null : runs.locateRun({ runId: session.runId });
        if (location !== null && summary.conditionEvents.length > 0) {
          await appendConditionEvents({ path: location.paths.conditionsJsonl, events: summary.conditionEvents }).catch((error: unknown) => {
            console.error(`[runner] could not persist condition events: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      },
    },
  });
  let server: ServerType | null = null;
  let shutdownPromise: Promise<void> | null = null;
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const shutdown = (): Promise<void> => {
    shutdownPromise ??= (async () => {
      await runs.abandonActiveRun({ reason: "runner daemon stopped while the run was active" }).catch(() => undefined);
      await sessions.shutdown();
      const listening = server;
      if (listening !== null) {
        await new Promise<void>((resolve) => {
          listening.close(() => resolve());
          if ("closeAllConnections" in listening) {
            listening.closeAllConnections();
          }
        });
      }
      resolveClosed();
    })();
    return shutdownPromise;
  };

  const daemon: DaemonControl = {
    port,
    pid: process.pid,
    activeRunId: () => runs.activeRunId(),
    requestShutdown: () => {
      setImmediate(() => void shutdown());
    },
  };
  const registry = createCommandRegistry({ sessions, runs, daemon, executor });
  const app = createRunnerApp({ registry, daemon });

  await new Promise<void>((resolve, reject) => {
    server = serve({ fetch: app.fetch, port, hostname: LOOPBACK_HOST }, () => resolve());
    server.once("error", reject);
  });
  return { port, pid: process.pid, shutdown, closed };
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? DEFAULT_RUNNER_PORT);
  const running = await startRunnerServer({ port });
  console.log(`runner listening on http://${LOOPBACK_HOST}:${running.port} (pid ${running.pid})`);
  for (const signal of shutdownSignals()) {
    process.once(signal, () => void running.shutdown());
  }
  await running.closed;
  process.exit(0);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
