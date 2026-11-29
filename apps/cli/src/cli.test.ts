import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LocalRunArgs } from "./commands/local-run";
import { MAX_SLOTS, USAGE, parseInvocation, resolveSlots } from "./cli-args";

/**
 * The parser is pure, so it is tested without a run: which flags a local run accepts, how `model`
 * subcommands dispatch, how slots are resolved and what the help text promises.
 */

interface LocalInvocation {
  args: LocalRunArgs;
  noAi: boolean;
}

const DEFAULT_ARGS: LocalRunArgs = {
  url: null,
  slots: null,
  maxPages: 20,
  profiles: ["desktop-baseline", "mobile-layout"],
  once: false,
  headed: false,
  open: true,
  recalibrate: false,
  yes: false,
  allowWrites: false,
};

function localOf({ argv }: { argv: readonly string[] }): LocalInvocation {
  const parsed = parseInvocation({ argv });
  if (parsed.kind !== "ok" || parsed.command.kind !== "local") {
    throw new Error(`expected a local run, got ${JSON.stringify(parsed)}`);
  }
  return { args: parsed.command.args, noAi: parsed.command.noAi };
}

function errorOf({ argv }: { argv: readonly string[] }): string {
  const parsed = parseInvocation({ argv });
  if (parsed.kind !== "error") {
    throw new Error(`expected an error, got ${JSON.stringify(parsed)}`);
  }
  return parsed.message;
}

function modelOf({ argv }: { argv: readonly string[] }): string {
  const parsed = parseInvocation({ argv });
  if (parsed.kind !== "ok" || parsed.command.kind !== "model") {
    throw new Error(`expected a model command, got ${JSON.stringify(parsed)}`);
  }
  return parsed.command.command.kind;
}

describe("local run flags", () => {
  it("defaults to a plain local run with the vision model allowed", () => {
    assert.deepEqual(localOf({ argv: [] }), { args: DEFAULT_ARGS, noAi: false });
  });

  it("accepts --no-ai on its own", () => {
    assert.deepEqual(localOf({ argv: ["--no-ai"] }), { args: DEFAULT_ARGS, noAi: true });
  });

  it("accepts --no-ai next to other flags, in any order", () => {
    const invocation = localOf({ argv: ["--no-ai", "--once", "--url", "http://localhost:3000"] });
    assert.equal(invocation.noAi, true);
    assert.deepEqual(invocation.args, { ...DEFAULT_ARGS, once: true, url: "http://localhost:3000" });
  });

  it("rejects --no-ai with a value", () => {
    assert.equal(errorOf({ argv: ["--no-ai=1"] }), "unknown option: --no-ai");
  });

  it("parses --yes and --allow-writes next to a live-site URL", () => {
    const invocation = localOf({ argv: ["--url", "https://example.com", "--yes", "--allow-writes"] });
    assert.deepEqual(invocation.args, {
      ...DEFAULT_ARGS,
      url: "https://example.com",
      yes: true,
      allowWrites: true,
    });
  });

  it("keeps --yes and --allow-writes false by default", () => {
    const invocation = localOf({ argv: ["--url", "https://example.com"] });
    assert.equal(invocation.args.yes, false);
    assert.equal(invocation.args.allowWrites, false);
  });

  it("tells ci users to set ai.localModel instead", () => {
    assert.match(errorOf({ argv: ["ci", "--no-ai"] }), /ai.*localModel.*off/);
    assert.match(errorOf({ argv: ["gate", "--no-ai"] }), /ai.*localModel.*off/);
  });
});

describe("--slots", () => {
  it("accepts an integer in both forms", () => {
    assert.equal(localOf({ argv: ["--slots", "3"] }).args.slots, 3);
    assert.equal(localOf({ argv: ["--slots=2"] }).args.slots, 2);
  });

  it("leaves slots null when the flag is absent", () => {
    assert.equal(localOf({ argv: [] }).args.slots, null);
  });

  it("rejects 0, 9, a fraction and junk, naming the flag", () => {
    for (const value of ["0", "9", "1.5", "two"]) {
      assert.match(errorOf({ argv: ["--slots", value] }), /--slots must be an integer 1-8, got:/);
    }
  });

  it("rejects a missing value", () => {
    assert.equal(errorOf({ argv: ["--slots"] }), "--slots needs a value");
  });
});

describe("resolveSlots", () => {
  it("defaults a local run to 4 and honours the whole 1-8 range", () => {
    assert.deepEqual(resolveSlots({ flag: null, env: undefined, publicRun: false, allowWrites: false }), {
      kind: "ok",
      resolution: { slots: 4, source: "default" },
    });
    assert.deepEqual(resolveSlots({ flag: MAX_SLOTS, env: undefined, publicRun: false, allowWrites: false }), {
      kind: "ok",
      resolution: { slots: 8, source: "flag" },
    });
    assert.deepEqual(resolveSlots({ flag: 1, env: undefined, publicRun: false, allowWrites: false }), {
      kind: "ok",
      resolution: { slots: 1, source: "flag" },
    });
  });

  it("reads SENTRA_SLOTS and lets the flag win", () => {
    assert.deepEqual(resolveSlots({ flag: null, env: "6", publicRun: false, allowWrites: false }), {
      kind: "ok",
      resolution: { slots: 6, source: "env" },
    });
    assert.deepEqual(resolveSlots({ flag: 2, env: "6", publicRun: false, allowWrites: false }), {
      kind: "ok",
      resolution: { slots: 2, source: "flag" },
    });
  });

  it("rejects junk, 0 and 9 in SENTRA_SLOTS, naming the environment variable", () => {
    for (const env of ["", "junk", "0", "9", "1.5"]) {
      const result = resolveSlots({ flag: null, env, publicRun: false, allowWrites: false });
      assert.ok(result.kind === "error", `expected an error for ${JSON.stringify(env)}`);
      assert.match(result.message, /SENTRA_SLOTS must be an integer 1-8, got:/);
    }
  });

  it("caps a read-only live site at 4 slots", () => {
    assert.deepEqual(resolveSlots({ flag: null, env: undefined, publicRun: true, allowWrites: false }), {
      kind: "ok",
      resolution: { slots: 4, source: "default" },
    });
    assert.deepEqual(resolveSlots({ flag: 8, env: undefined, publicRun: true, allowWrites: false }), {
      kind: "ok",
      resolution: { slots: 4, source: "flag" },
    });
    assert.deepEqual(resolveSlots({ flag: 2, env: undefined, publicRun: true, allowWrites: false }), {
      kind: "ok",
      resolution: { slots: 2, source: "flag" },
    });
  });

  it("caps a writing live site at 2 slots, default included", () => {
    assert.deepEqual(resolveSlots({ flag: null, env: undefined, publicRun: true, allowWrites: true }), {
      kind: "ok",
      resolution: { slots: 2, source: "default" },
    });
    assert.deepEqual(resolveSlots({ flag: 8, env: undefined, publicRun: true, allowWrites: true }), {
      kind: "ok",
      resolution: { slots: 2, source: "flag" },
    });
    assert.deepEqual(resolveSlots({ flag: null, env: "4", publicRun: true, allowWrites: true }), {
      kind: "ok",
      resolution: { slots: 2, source: "env" },
    });
  });
});

describe("--max-pages", () => {
  it("defaults to 20 and accepts the 1-50 bounds in both forms", () => {
    assert.equal(localOf({ argv: [] }).args.maxPages, 20);
    assert.equal(localOf({ argv: ["--max-pages", "5"] }).args.maxPages, 5);
    assert.equal(localOf({ argv: ["--max-pages=50"] }).args.maxPages, 50);
    assert.equal(localOf({ argv: ["--max-pages", "1"] }).args.maxPages, 1);
  });

  it("rejects 0, 51, a fraction and junk with the exact message", () => {
    for (const value of ["0", "51", "1.5", "ten"]) {
      assert.equal(errorOf({ argv: ["--max-pages", value] }), `--max-pages must be an integer 1-50, got: ${value}`);
    }
  });

  it("rejects a missing value", () => {
    assert.equal(errorOf({ argv: ["--max-pages"] }), "--max-pages needs a value");
  });
});

describe("--profiles", () => {
  it("defaults to both built-in profiles", () => {
    assert.deepEqual(localOf({ argv: [] }).args.profiles, ["desktop-baseline", "mobile-layout"]);
  });

  it("maps aliases to profile ids and keeps the given order", () => {
    assert.deepEqual(localOf({ argv: ["--profiles", "mobile,desktop"] }).args.profiles, ["mobile-layout", "desktop-baseline"]);
    assert.deepEqual(localOf({ argv: ["--profiles=desktop"] }).args.profiles, ["desktop-baseline"]);
    assert.deepEqual(localOf({ argv: ["--profiles", "mobile"] }).args.profiles, ["mobile-layout"]);
  });

  it("tolerates spaces around the commas", () => {
    assert.deepEqual(localOf({ argv: ["--profiles", "desktop, mobile"] }).args.profiles, ["desktop-baseline", "mobile-layout"]);
  });

  it("rejects an empty list", () => {
    assert.match(errorOf({ argv: ["--profiles", ""] }), /--profiles needs at least one of desktop or mobile/);
    assert.match(errorOf({ argv: ["--profiles="] }), /--profiles needs at least one of desktop or mobile/);
  });

  it("rejects an empty entry inside the list", () => {
    assert.match(errorOf({ argv: ["--profiles", "desktop,"] }), /--profiles contains an empty value/);
  });

  it("rejects an unknown alias, naming it", () => {
    assert.equal(errorOf({ argv: ["--profiles", "tablet"] }), "--profiles only accepts desktop or mobile, got: tablet");
  });

  it("rejects a repeated alias", () => {
    assert.equal(errorOf({ argv: ["--profiles", "desktop,desktop"] }), "--profiles lists desktop twice");
  });
});

describe("model commands", () => {
  it("dispatches install, status and remove", () => {
    assert.equal(modelOf({ argv: ["model", "install"] }), "install");
    assert.equal(modelOf({ argv: ["model", "status"] }), "status");
    assert.equal(modelOf({ argv: ["model", "remove"] }), "remove");
  });

  it("asks for a target when none is given", () => {
    assert.match(errorOf({ argv: ["model"] }), /model needs a target: install, status, remove/);
  });

  it("rejects an unknown subcommand", () => {
    assert.equal(errorOf({ argv: ["model", "download"] }), "unknown model command: download");
  });

  it("rejects extra arguments", () => {
    assert.equal(errorOf({ argv: ["model", "install", "--force"] }), "model install takes no arguments");
  });
});

describe("help text", () => {
  it("mentions the model commands and --no-ai", () => {
    for (const line of ["model install", "model status", "model remove", "--no-ai"]) {
      assert.ok(USAGE.includes(line), `help text is missing ${line}`);
    }
  });

  it("mentions --yes and --allow-writes", () => {
    for (const line of ["--yes", "--allow-writes"]) {
      assert.ok(USAGE.includes(line), `help text is missing ${line}`);
    }
  });

  it("documents --slots, SENTRA_SLOTS and the live-site cap", () => {
    assert.match(USAGE, /--slots <n>\s+Browser sessions to run at once, 1-8/);
    assert.ok(USAGE.includes("SENTRA_SLOTS"), "help text is missing SENTRA_SLOTS");
    assert.match(USAGE, /live site gets at most 4,\s+or 2 with --allow-writes/);
  });

  it("documents --max-pages and --profiles with their defaults", () => {
    assert.match(USAGE, /--max-pages <n> Pages a URL run discovers and checks, 1-50\. Default 20\./);
    assert.match(USAGE, /--profiles <list> Customer types to test, comma-separated: desktop, mobile\. Default both\./);
  });

  it("describes --url as testing an app or a deployed URL", () => {
    assert.match(USAGE, /--url <url>\s+Test an app or a deployed URL; start nothing/);
  });

  it("promises no download on --no-ai", () => {
    assert.match(USAGE, /--no-ai\s+Do not download or start the vision model/);
  });
});
