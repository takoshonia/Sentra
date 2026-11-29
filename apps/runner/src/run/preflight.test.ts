import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RunMode, RunnerRequest, TargetMode } from "@sentra/contracts";
import { validateInitRequest } from "./preflight";

type RunInitRequest = Extract<RunnerRequest, { command: "run init" }>;

interface InitRequestOverrides {
  appUrl?: string;
  targetMode?: TargetMode;
  allowWrites?: boolean;
  startCommand?: string;
  mode?: RunMode;
  requestedBrowserSlots?: number;
}

function initRequest(overrides: InitRequestOverrides = {}): RunInitRequest {
  return {
    command: "run init",
    name: "public-url",
    appUrl: "http://127.0.0.1:5173",
    repoPath: "/repo",
    startCommand: "npm run dev -- --port {port}",
    scope: { kind: "all" },
    mode: "report-only",
    agents: ["functional"],
    engines: ["chromium"],
    requestedBrowserSlots: 1,
    ...overrides,
  };
}

describe("run init target host", () => {
  it("denies a public hostname for a local run", () => {
    const result = validateInitRequest({ request: initRequest({ appUrl: "https://example.com:443" }) });
    assert.ok(!result.ok);
    assert.equal(result.error.code, "host-not-local");
    assert.equal(result.error.message, "Sentra only tests local apps");
  });

  it("allows a public hostname when the request asks for a public target", () => {
    const result = validateInitRequest({
      request: initRequest({
        appUrl: "https://example.com",
        targetMode: "public",
        startCommand: "",
        requestedBrowserSlots: 2,
      }),
    });
    assert.ok(result.ok);
    assert.equal(result.value.targetMode, "public");
    assert.equal(result.value.allowWrites, false);
    assert.equal(result.value.port, 0);
  });

  it("keeps the local default for a request without a target mode", () => {
    const result = validateInitRequest({ request: initRequest() });
    assert.ok(result.ok);
    assert.equal(result.value.targetMode, "local");
    assert.equal(result.value.port, 5173);
  });
});

describe("public target init rules", () => {
  const publicBase: InitRequestOverrides = {
    appUrl: "https://example.com",
    targetMode: "public",
    startCommand: "",
  };

  it("rejects a public target that is not report-only", () => {
    const result = validateInitRequest({ request: initRequest({ ...publicBase, mode: "fix" }) });
    assert.ok(!result.ok);
    assert.equal(result.error.code, "invalid-request");
    assert.match(result.error.message, /report-only/);
  });

  it("allows four browser slots on a read-only public target", () => {
    const result = validateInitRequest({ request: initRequest({ ...publicBase, requestedBrowserSlots: 4 }) });
    assert.ok(result.ok);
    assert.equal(result.value.requestedBrowserSlots, 4);
    assert.equal(result.value.allowWrites, false);
  });

  it("rejects four browser slots when a public run may write, naming the two-slot cap", () => {
    const result = validateInitRequest({ request: initRequest({ ...publicBase, requestedBrowserSlots: 4, allowWrites: true }) });
    assert.ok(!result.ok);
    assert.equal(result.error.code, "invalid-request");
    assert.match(result.error.message, /at most 2 browser slots \(writes enabled\)/);
  });

  it("allows two browser slots on a write-enabled public target", () => {
    const result = validateInitRequest({ request: initRequest({ ...publicBase, requestedBrowserSlots: 2, allowWrites: true }) });
    assert.ok(result.ok);
    assert.equal(result.value.allowWrites, true);
    assert.equal(result.value.requestedBrowserSlots, 2);
  });

  it("rejects five browser slots on a read-only public target, naming the four-slot cap", () => {
    const result = validateInitRequest({ request: initRequest({ ...publicBase, requestedBrowserSlots: 5 }) });
    assert.ok(!result.ok);
    assert.equal(result.error.code, "invalid-request");
    assert.match(result.error.message, /at most 4 browser slots \(read-only\)/);
  });

  it("rejects a public target that carries a start command", () => {
    const result = validateInitRequest({ request: initRequest({ ...publicBase, startCommand: "npm run dev" }) });
    assert.ok(!result.ok);
    assert.equal(result.error.code, "invalid-request");
    assert.match(result.error.message, /startCommand must be empty/);
  });
});

describe("local target init rules", () => {
  it("rejects a local target without a start command", () => {
    const result = validateInitRequest({ request: initRequest({ startCommand: "" }) });
    assert.ok(!result.ok);
    assert.equal(result.error.code, "invalid-request");
    assert.match(result.error.message, /start command/);
  });

  it("rejects a local target whose app URL has no explicit port", () => {
    const result = validateInitRequest({ request: initRequest({ appUrl: "http://127.0.0.1" }) });
    assert.ok(!result.ok);
    assert.equal(result.error.code, "invalid-request");
    assert.match(result.error.message, /explicit port/);
  });

  it("carries allowWrites through for a local run", () => {
    const result = validateInitRequest({ request: initRequest({ allowWrites: true }) });
    assert.ok(result.ok);
    assert.equal(result.value.allowWrites, true);
  });
});
