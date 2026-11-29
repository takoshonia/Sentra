import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RunnerCommandSchema } from "@sentra/contracts";
import { StepExecutor } from "../browser/execute-step";
import { BrowserPool } from "../browser/pool";
import { SessionManager } from "../browser/session-manager";
import { RunManager } from "../run/run-manager";
import { createCommandRegistry } from "./registry";

/** Adding a runner command is deliberate: it changes the contract, the registry and this count together. */
const REGISTERED_COMMAND_COUNT = 32;

function buildRegistry() {
  const pool = new BrowserPool();
  const sessions = new SessionManager(pool);
  const runs = new RunManager({ pool, sessions });
  return createCommandRegistry({
    sessions,
    runs,
    executor: new StepExecutor(),
    daemon: { port: 5181, pid: process.pid, activeRunId: () => null, requestShutdown: () => undefined },
  });
}

describe("command registry", () => {
  it("registers every declared runner command", () => {
    const registry = buildRegistry();
    const missing = RunnerCommandSchema.options.filter((command) => !registry.has(command));
    assert.deepEqual(missing, []);
  });

  it("keeps the registered command count deliberate", () => {
    assert.equal(RunnerCommandSchema.options.length, REGISTERED_COMMAND_COUNT);
  });

  it("registers the plan preview commands", () => {
    const registry = buildRegistry();
    assert.ok(registry.has("plan preview"));
    assert.ok(registry.has("plan decide"));
  });
});
