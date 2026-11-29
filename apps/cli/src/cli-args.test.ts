import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseInvocation } from "./cli-args";
import type { ParseResult } from "./cli-args";

interface ExpectErrorParams {
  result: ParseResult;
  includes: string;
}

function expectError({ result, includes }: ExpectErrorParams): void {
  assert.equal(result.kind, "error");
  if (result.kind === "error") {
    assert.ok(result.message.includes(includes), result.message);
  }
}

describe("parseInvocation: runner", () => {
  it("passes every word after `runner` through unchanged", () => {
    const argv = ["runner", "run", "init", "--name", "demo", "--scope", "all", "--json", '{"mode":"fix"}', "--recalibrate"];
    assert.deepEqual(parseInvocation({ argv }), {
      kind: "ok",
      command: { kind: "runner", args: argv.slice(1) },
    });
  });

  it("keeps runner-only flags such as --foreground and --help for the runner", () => {
    assert.deepEqual(parseInvocation({ argv: ["runner", "daemon", "start", "--foreground", "--port", "5299"] }), {
      kind: "ok",
      command: { kind: "runner", args: ["daemon", "start", "--foreground", "--port", "5299"] },
    });
    assert.deepEqual(parseInvocation({ argv: ["runner", "--help"] }), {
      kind: "ok",
      command: { kind: "runner", args: ["--help"] },
    });
  });

  it("passes an empty argument list so the runner prints its usage", () => {
    assert.deepEqual(parseInvocation({ argv: ["runner"] }), { kind: "ok", command: { kind: "runner", args: [] } });
  });
});

describe("parseInvocation: local crawl options", () => {
  it("returns the crawl defaults on a bare invocation", () => {
    const parsed = parseInvocation({ argv: [] });
    assert.equal(parsed.kind, "ok");
    if (parsed.kind !== "ok" || parsed.command.kind !== "local") return;
    assert.equal(parsed.command.args.maxPages, 20);
    assert.deepEqual(parsed.command.args.profiles, ["desktop-baseline", "mobile-layout"]);
  });

  it("carries parsed --max-pages and --profiles on a URL run", () => {
    const parsed = parseInvocation({ argv: ["--url", "https://example.com", "--max-pages", "7", "--profiles", "mobile"] });
    assert.equal(parsed.kind, "ok");
    if (parsed.kind !== "ok" || parsed.command.kind !== "local") return;
    assert.equal(parsed.command.args.maxPages, 7);
    assert.deepEqual(parsed.command.args.profiles, ["mobile-layout"]);
  });
});

describe("parseInvocation: init", () => {
  it("parses init claude with and without --force", () => {
    assert.deepEqual(parseInvocation({ argv: ["init", "claude"] }), {
      kind: "ok",
      command: { kind: "init-claude", force: false },
    });
    assert.deepEqual(parseInvocation({ argv: ["init", "claude", "--force"] }), {
      kind: "ok",
      command: { kind: "init-claude", force: true },
    });
  });

  it("still parses init github", () => {
    assert.deepEqual(parseInvocation({ argv: ["init", "github", "--force"] }), {
      kind: "ok",
      command: { kind: "init-github", force: true },
    });
  });

  it("rejects an unknown option of init claude", () => {
    expectError({ result: parseInvocation({ argv: ["init", "claude", "--yes"] }), includes: "init claude: --yes" });
  });

  it("rejects a missing or unknown init target", () => {
    expectError({ result: parseInvocation({ argv: ["init"] }), includes: "`github` or `claude`" });
    expectError({ result: parseInvocation({ argv: ["init", "cursor"] }), includes: "`github` or `claude`" });
  });
});
