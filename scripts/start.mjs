#!/usr/bin/env node
// Starts the Sentra demo stack: fixture app, runner daemon, API, dashboard.
// Node built-ins only. Never kills anything it did not start.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const demoAppDir = path.join(rootDir, ".demo", "app");
const fixtureDir = path.join(rootDir, "apps", "runner", "test-fixtures", "verification-app");

const IS_WINDOWS = process.platform === "win32";
// Exit code of a console process ended by Ctrl-C on Windows (STATUS_CONTROL_C_EXIT), unsigned and signed.
const WINDOWS_CTRL_C_EXIT_CODES = [3221225786, -1073741510];
const WINDOWS_CTRL_C_GRACE_MS = 300;
const HEALTH_TIMEOUT_MS = 60_000;
const KILL_GRACE_MS = 5_000;
const TAIL_LINES = 20;

function readPort({ name, fallback }) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    console.error(`[start] ${name}=${raw} is not a valid port`);
    process.exit(1);
  }
  return value;
}

const ports = {
  app: readPort({ name: "DEMO_APP_PORT", fallback: 5190 }),
  runner: readPort({ name: "SENTRA_RUNNER_PORT", fallback: 5182 }),
  api: readPort({ name: "API_PORT", fallback: 5181 }),
  dashboard: readPort({ name: "FE_PORT", fallback: 5180 }),
};
const portEnvNames = { app: "DEMO_APP_PORT", runner: "SENTRA_RUNNER_PORT", api: "API_PORT", dashboard: "FE_PORT" };
const serviceLabels = { app: "demo app", runner: "runner daemon", api: "API", dashboard: "dashboard" };

function fail(message) {
  console.error(`[start] ${message}`);
  process.exit(1);
}

function git(args, options = {}) {
  return spawnSync("git", args, { cwd: demoAppDir, encoding: "utf8", ...options });
}

function prepareDemoApp() {
  const hasCommit = () =>
    existsSync(path.join(demoAppDir, ".git")) && git(["rev-parse", "--verify", "HEAD"]).status === 0;
  if (existsSync(demoAppDir)) {
    if (hasCommit()) {
      console.log("[start] reusing .demo/app");
      return;
    }
    fail(".demo/app exists but is not a git repo with a commit. Delete .demo/ and run again.");
  }
  console.log("[start] creating .demo/app from the verification fixture");
  mkdirSync(path.dirname(demoAppDir), { recursive: true });
  cpSync(fixtureDir, demoAppDir, { recursive: true });
  const steps = [
    ["init", "--quiet"],
    ["add", "-A"],
    [
      "-c", "user.name=sentra-demo",
      "-c", "user.email=sentra-demo@localhost",
      "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=/dev/null",
      "commit", "--quiet", "--no-verify", "-m", "baseline",
    ],
  ];
  for (const args of steps) {
    const result = git(args);
    if (result.status !== 0) fail(`git ${args.at(-1)} failed in .demo/app: ${result.stderr || result.error}`);
  }
}

function canListen({ port, host }) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    // EADDRNOTAVAIL (no IPv6 loopback) means nothing can be in the way on that host.
    probe.once("error", (error) => resolve(error.code !== "EADDRINUSE" && error.code !== "EACCES"));
    probe.listen({ port, host, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

/** Windows lets a specific bind succeed next to another process's wildcard listener, so also try to connect. */
function isAccepting({ port, host }) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const settle = (accepting) => {
      socket.destroy();
      resolve(accepting);
    };
    socket.setTimeout(1000);
    socket.once("connect", () => settle(true));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
  });
}

async function preflightPorts() {
  const seen = new Map();
  let failed = false;
  for (const [key, port] of Object.entries(ports)) {
    if (seen.has(port)) {
      console.error(`[start] ${serviceLabels[key]} and ${serviceLabels[seen.get(port)]} both use port ${port}.`);
      failed = true;
      continue;
    }
    seen.set(port, key);
    const free =
      (await canListen({ port, host: "127.0.0.1" })) &&
      (await canListen({ port, host: "::1" })) &&
      !(await isAccepting({ port, host: "127.0.0.1" })) &&
      !(await isAccepting({ port, host: "::1" }));
    if (!free) {
      console.error(
        `[start] port ${port} (${serviceLabels[key]}) is already in use. Free it or override: ${portEnvNames[key]}=<port> npm start`,
      );
      failed = true;
    }
  }
  if (failed) process.exit(1);
}

function checkChromium() {
  const probe = spawnSync(
    process.execPath,
    ["-e", "import('playwright').then((m) => console.log(m.chromium.executablePath()))"],
    { cwd: path.join(rootDir, "apps", "runner"), encoding: "utf8" },
  );
  const executable = probe.stdout.trim();
  if (probe.status !== 0 || executable === "" || !existsSync(executable)) {
    fail("Playwright Chromium is not installed. Run: npm run install:browsers -w @sentra/runner");
  }
}

/** The services run on node directly (no npm/npx): npm and npx are .cmd shims on Windows, which spawn cannot run without a shell. */
const tsxLoader = import.meta.resolve("tsx");

function resolveViteBin() {
  const requireFromFrontend = createRequire(path.join(rootDir, "apps", "main-fe", "package.json"));
  const packageJsonPath = requireFromFrontend.resolve("vite/package.json");
  const { bin } = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  return path.join(path.dirname(packageJsonPath), typeof bin === "string" ? bin : bin.vite);
}
const viteBin = resolveViteBin();

const children = [];
let shuttingDown = false;

function spawnService({ key, command, args, cwd, env }) {
  const label = serviceLabels[key];
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    // POSIX: own process group so the whole tree can be signalled. Windows: no detached (it opens a console); the tree is killed with taskkill.
    detached: !IS_WINDOWS,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const entry = { key, label, child, tail: [], exited: false };
  const onData = (stream) => {
    let pending = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        entry.tail.push(line);
        if (entry.tail.length > TAIL_LINES) entry.tail.shift();
        console.log(`[${key}] ${line}`);
      }
    });
  };
  onData(child.stdout);
  onData(child.stderr);
  child.on("error", (error) => {
    entry.tail.push(String(error));
    void handleChildDeath({ entry, detail: String(error) });
  });
  child.on("exit", (code, signal) => {
    entry.exited = true;
    if (shuttingDown) return;
    if (IS_WINDOWS && WINDOWS_CTRL_C_EXIT_CODES.includes(code)) return;
    void handleChildDeath({ entry, detail: `exited with ${signal ?? `code ${code}`}` });
  });
  children.push(entry);
}

function signalGroup({ entry, signal }) {
  if (entry.exited || entry.child.pid === undefined) return;
  if (IS_WINDOWS) {
    // Windows has no process groups and SIGTERM/SIGKILL are hard kills anyway: kill the whole tree (/T) by pid.
    spawnSync("taskkill", ["/T", "/F", "/PID", String(entry.child.pid)], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(-entry.child.pid, signal);
  } catch {
    // group already gone
  }
}

async function stopAll() {
  shuttingDown = true;
  for (const entry of [...children].reverse()) signalGroup({ entry, signal: "SIGTERM" });
  if (IS_WINDOWS) return;
  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline && children.some((entry) => !entry.exited)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (const entry of children) signalGroup({ entry, signal: "SIGKILL" });
}

async function handleChildDeath({ entry, detail }) {
  if (shuttingDown) return;
  if (IS_WINDOWS) {
    // Ctrl-C reaches the children through the shared console as well. Give our own SIGINT handler time to win.
    await new Promise((resolve) => setTimeout(resolve, WINDOWS_CTRL_C_GRACE_MS));
    if (shuttingDown) return;
  }
  console.error(`\n[start] ${entry.label} (${entry.key}) ${detail}. Stopping the rest. Last output:`);
  for (const line of entry.tail) console.error(`  ${line}`);
  await stopAll();
  process.exit(1);
}

async function waitHealthy({ entry, url, check }) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (shuttingDown) return;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (response.ok && (check === undefined || (await check(response)))) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  console.error(`\n[start] ${entry.label} did not become healthy at ${url} within ${HEALTH_TIMEOUT_MS / 1000}s. Last output:`);
  for (const line of entry.tail) console.error(`  ${line}`);
  await stopAll();
  process.exit(1);
}

async function main() {
  prepareDemoApp();
  await preflightPorts();
  checkChromium();

  const absoluteDemoApp = demoAppDir;
  spawnService({
    key: "app",
    command: process.execPath,
    args: ["server.mjs", "--port", String(ports.app)],
    cwd: demoAppDir,
    env: {},
  });
  spawnService({
    key: "runner",
    command: process.execPath,
    args: ["--import", tsxLoader, path.join("apps", "runner", "src", "cli.ts"), "daemon", "start", "--foreground", "--port", String(ports.runner)],
    cwd: rootDir,
    env: { SENTRA_RUNNER_PORT: String(ports.runner), PORT: String(ports.runner) },
  });
  spawnService({
    key: "api",
    command: process.execPath,
    args: ["--import", tsxLoader, path.join("src", "index.ts")],
    cwd: path.join(rootDir, "apps", "api"),
    env: { PORT: String(ports.api), SENTRA_REPO: absoluteDemoApp },
  });
  spawnService({
    key: "dashboard",
    command: process.execPath,
    args: [viteBin],
    cwd: path.join(rootDir, "apps", "main-fe"),
    env: { FE_PORT: String(ports.dashboard), API_PORT: String(ports.api) },
  });

  const [app, runner, api, dashboard] = children;
  await Promise.all([
    waitHealthy({
      entry: app,
      url: `http://127.0.0.1:${ports.app}/__identity`,
      check: async (response) => (await response.json()).fixture === "sentra-verification-app",
    }),
    waitHealthy({ entry: runner, url: `http://127.0.0.1:${ports.runner}/health` }),
    waitHealthy({ entry: api, url: `http://localhost:${ports.api}/health` }),
    waitHealthy({ entry: dashboard, url: `http://localhost:${ports.dashboard}/` }),
  ]);
  if (shuttingDown) return;

  console.log(`
[start] all services healthy
  dashboard   http://localhost:${ports.dashboard}
  API         http://localhost:${ports.api}
  runner      http://127.0.0.1:${ports.runner}
  demo app    http://127.0.0.1:${ports.app}
  demo repo   ${demoAppDir}

Now run: npm test   (in another terminal; Ctrl-C here stops everything)`);
}

async function onSignal() {
  if (shuttingDown) return;
  console.log("\n[start] stopping...");
  await stopAll();
  process.exit(0);
}
// SIGINT: Ctrl-C. SIGTERM: POSIX only in practice (emulated on Windows). SIGBREAK: Ctrl-Break on Windows. SIGHUP: console window closed on Windows.
const stopSignals = IS_WINDOWS ? ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] : ["SIGINT", "SIGTERM"];
for (const stopSignal of stopSignals) process.on(stopSignal, onSignal);

main().catch(async (error) => {
  console.error(`[start] ${error instanceof Error ? error.message : String(error)}`);
  await stopAll();
  process.exit(1);
});
