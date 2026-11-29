import { existsSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { createApp } from "@sentra/api/public";
import { DEFAULT_RUNNER_PORT, findFreePort, startRunnerServer } from "@sentra/runner/public";
import { createLocalPlanController, createLocalRunController } from "./local-run.controller";
import type { StartLocalRunParams } from "./local-run.controller";

/**
 * Runs the runner server and, optionally, the dashboard plus its API inside the CLI process: no
 * `tsx` spawn, so `startDaemon` sees a healthy runner of its own. The dashboard is the built
 * `apps/main-fe/dist`, served with `index.html` as the fallback for client-side routes, and it
 * reaches the API through `/api/...` on the same origin.
 *
 * Nothing is registered on process signals: the calling command owns shutdown and calls `stop()`.
 */

const LOOPBACK_HOST = "127.0.0.1";
const DEFAULT_DASHBOARD_PORT = 5180;
const CONNECT_TIMEOUT_MS = 1_000;
const DASHBOARD_NOT_BUNDLED = "Dashboard not bundled; results stay in the terminal and the report.";

export interface StartLocalStackParams {
  /** Repository under test; the dashboard API reads its run folders. */
  repoPath: string;
  /** Built dashboard folder (an `index.html` plus assets). */
  dashboardDir: string;
  /** False in CI: the runner still starts, no dashboard is served. */
  serveDashboard: boolean;
  /** Dashboard port to use when free. Defaults to 5180; a free port is picked when it is taken. */
  preferredDashboardPort?: number;
  /**
   * Starts a run asked for by the loopback dashboard. Omitted by hosted and CI stacks, whose
   * dashboard never gets the endpoint.
   */
  startRun?: (params: StartLocalRunParams) => Promise<void>;
}

export interface LocalStack {
  runnerPort: number;
  /**
   * Dashboard origin with a trailing slash (`http://127.0.0.1:5180/`), so a caller appends
   * `api/health` or a route directly. Null when no dashboard is served or the bundle is missing.
   */
  dashboardUrl: string | null;
  /** Closes the dashboard listener, then the runner. Idempotent. */
  stop(): Promise<void>;
}

interface PortParams {
  port: number;
}

interface ChoosePortParams {
  preferred: number;
}

interface IsApiPathParams {
  path: string;
}

interface DashboardAppParams {
  dashboardDir: string;
  /** The runner daemon this stack started; the plan decision endpoint proxies to it. */
  runnerPort: number;
  startRun?: (params: StartLocalRunParams) => Promise<void>;
}

/**
 * Mirrors `scripts/start.mjs`: a bind test alone is not enough on Windows, where a specific bind can
 * succeed next to another process's wildcard listener, so the port must also not accept connections.
 */
function canListen({ port }: PortParams): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen({ port, host: LOOPBACK_HOST, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

function isAccepting({ port }: PortParams): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ port, host: LOOPBACK_HOST });
    const settle = (accepting: boolean): void => {
      socket.destroy();
      resolve(accepting);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS);
    socket.once("connect", () => settle(true));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
  });
}

async function isPortFree({ port }: PortParams): Promise<boolean> {
  return (await canListen({ port })) && !(await isAccepting({ port }));
}

async function choosePort({ preferred }: ChoosePortParams): Promise<number> {
  return (await isPortFree({ port: preferred })) ? preferred : findFreePort();
}

function isApiPath({ path }: IsApiPathParams): boolean {
  return path === "/api" || path.startsWith("/api/");
}

/** `/api/*` is the API; every other path is a file of the built dashboard, falling back to `index.html`. */
function createDashboardApp({ dashboardDir, runnerPort, startRun }: DashboardAppParams): Hono {
  const app = new Hono();
  // Mounted first: `/api/local/*` belongs to this controller, not to the API's `/api/*` routes.
  if (startRun !== undefined) {
    app.route("/api/local", createLocalRunController({ startRun }));
    app.route("/api/local", createLocalPlanController({ runnerPort }));
  }
  app.route("/api", createApp());
  app.use("*", serveStatic({ root: dashboardDir }));
  app.get("*", async (c, next) => {
    if (isApiPath({ path: c.req.path })) {
      return next();
    }
    return serveStatic({ root: dashboardDir, path: "index.html" })(c, next);
  });
  return app;
}

interface ListenDashboardParams {
  app: Hono;
  port: number;
}

function listenDashboard({ app, port }: ListenDashboardParams): Promise<ServerType> {
  return new Promise<ServerType>((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port, hostname: LOOPBACK_HOST }, () => resolve(server));
    server.once("error", reject);
  });
}

/**
 * Starts the runner, and the dashboard plus its API when asked. `dashboardUrl` is
 * `http://127.0.0.1:<port>/` (a trailing slash), so callers append `api/health` or a route.
 */
export async function startLocalStack({
  repoPath,
  dashboardDir,
  serveDashboard,
  preferredDashboardPort = DEFAULT_DASHBOARD_PORT,
  startRun,
}: StartLocalStackParams): Promise<LocalStack> {
  const runnerPort = await choosePort({ preferred: DEFAULT_RUNNER_PORT });
  // Read by the runner client of the composite, which only has the environment to discover the daemon.
  process.env.SENTRA_RUNNER_PORT = String(runnerPort);
  const runner = await startRunnerServer({ port: runnerPort });

  let dashboardServer: ServerType | null = null;
  let dashboardUrl: string | null = null;
  if (serveDashboard && !existsSync(join(dashboardDir, "index.html"))) {
    console.log(DASHBOARD_NOT_BUNDLED);
  } else if (serveDashboard) {
    // Read by the API at `createApp()` time to locate the run folders; set before the call.
    process.env.SENTRA_REPO = repoPath;
    const dashboardPort = await choosePort({ preferred: preferredDashboardPort });
    dashboardServer = await listenDashboard({
      app: createDashboardApp({ dashboardDir, runnerPort, startRun }),
      port: dashboardPort,
    });
    dashboardUrl = `http://${LOOPBACK_HOST}:${dashboardPort}/`;
  }

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    stopped = true;
    const server = dashboardServer;
    dashboardServer = null;
    if (server !== null) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ("closeAllConnections" in server) {
          server.closeAllConnections();
        }
      });
    }
    await runner.shutdown();
  };

  return { runnerPort, dashboardUrl, stop };
}
