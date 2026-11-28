#!/usr/bin/env node
// `npm test`: runs the demo hand tests through the runner CLI. Cross-platform (no shell, no glob, no npx).
// Port: DEMO_APP_PORT (default 5190). Extra arguments are forwarded to `sentra-runner test` (e.g. --name x).
// Node built-ins only.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testsDir = path.join(rootDir, "demo", "tests");
const demoAppDir = path.join(rootDir, ".demo", "app");
const cliPath = path.join(rootDir, "apps", "runner", "src", "cli.ts");
const DEFAULT_APP_PORT = 5190;

function fail(message) {
  console.error(`[test] ${message}`);
  process.exit(2);
}

const rawPort = process.env.DEMO_APP_PORT;
const port = rawPort === undefined || rawPort === "" ? DEFAULT_APP_PORT : Number(rawPort);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`DEMO_APP_PORT=${rawPort} is not a valid port`);

const testFiles = readdirSync(testsDir)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => path.join(testsDir, file));
if (testFiles.length === 0) fail(`no *.json test files in ${testsDir}`);

let tsxLoader;
try {
  tsxLoader = import.meta.resolve("tsx");
} catch {
  fail("tsx is not installed. Run: npm install");
}

const result = spawnSync(
  process.execPath,
  [
    "--import",
    tsxLoader,
    cliPath,
    "test",
    ...testFiles,
    "--app",
    `http://127.0.0.1:${port}`,
    "--repo",
    demoAppDir,
    ...process.argv.slice(2),
  ],
  { cwd: rootDir, stdio: "inherit" },
);
if (result.error !== undefined) fail(String(result.error));
process.exit(result.status ?? 1);
