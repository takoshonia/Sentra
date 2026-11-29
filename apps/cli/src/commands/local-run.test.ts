import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ScenarioPlanSchema } from "@sentra/contracts";
import type { HandTestFile, IssueGroup, PlanExecution } from "@sentra/contracts";
import { listBuiltInProfiles } from "@sentra/runner/public";
import { runScopeFor, testsForRun } from "./local-run";
import { exitCodeFor, firstTestCurrentUrl, pageForExecution, printRunResults, problemLines, readRunResults } from "./run-results";

/**
 * The decisions `runLocal` makes before it touches an app: which folder a run is scoped to, and which
 * tests it hands to plan compile.
 */

const CART_TEST: HandTestFile = { name: "FN-CART", profiles: ["desktop-baseline"], steps: [{ open: "/" }] };

describe("runScopeFor", () => {
  it("uses the git root in local mode", () => {
    assert.deepEqual(
      runScopeFor({ gitRoot: "/repo", cwd: "/repo/apps/web", targetMode: "local" }),
      { kind: "ok", repoPath: "/repo" },
    );
  });

  it("uses the git root in public mode too", () => {
    assert.deepEqual(
      runScopeFor({ gitRoot: "/repo", cwd: "/repo/apps/web", targetMode: "public" }),
      { kind: "ok", repoPath: "/repo" },
    );
  });

  it("uses the current folder for a public run without a git repository", () => {
    assert.deepEqual(
      runScopeFor({ gitRoot: null, cwd: "/plain/folder", targetMode: "public" }),
      { kind: "ok", repoPath: "/plain/folder" },
    );
  });

  it("still needs git for a local run without a git repository", () => {
    assert.deepEqual(runScopeFor({ gitRoot: null, cwd: "/plain/folder", targetMode: "local" }), { kind: "needs-git" });
  });
});

describe("testsForRun", () => {
  it("passes a repository with no test files an empty list, never an invented home test", () => {
    const planned = testsForRun({ tests: [], testsDir: "demo/tests" });

    assert.deepEqual(planned.tests, []);
    assert.match(planned.notice ?? "", /No tests in demo\/tests\//);
  });

  it("keeps the repository's own tests untouched", () => {
    const planned = testsForRun({ tests: [CART_TEST], testsDir: "demo/tests" });

    assert.deepEqual(planned.tests, [CART_TEST]);
    assert.equal(planned.notice, null);
  });
});

describe("pageForExecution", () => {
  const execution = { flow: "Checkout", autoCheck: { url: "https://shop.test/checkout?step=2" } };

  it("prefers the generated check's path", () => {
    assert.equal(pageForExecution({ execution, stepCurrentUrl: "https://shop.test/cart" }), "/checkout");
  });

  it("falls back to the first test step, then to the flow name", () => {
    assert.equal(pageForExecution({ execution: { flow: "Checkout" }, stepCurrentUrl: "https://shop.test/cart" }), "/cart");
    assert.equal(pageForExecution({ execution: { flow: "Checkout" }, stepCurrentUrl: null }), "Checkout");
  });
});

describe("firstTestCurrentUrl", () => {
  it("skips non-test and unreadable lines and returns the first test step's URL", () => {
    const lines = [
      "",
      "not json",
      JSON.stringify({ purpose: "map", currentUrl: "https://shop.test/catalog" }),
      JSON.stringify({ purpose: "test", currentUrl: "https://shop.test/cart" }),
      JSON.stringify({ purpose: "test", currentUrl: "https://shop.test/checkout" }),
    ];
    assert.equal(firstTestCurrentUrl({ lines }), "https://shop.test/cart");
    assert.equal(firstTestCurrentUrl({ lines: [] }), null);
  });
});

function group({ title, pages, customerTypes }: { title: string; pages: string[]; customerTypes: IssueGroup["customerTypes"] }): IssueGroup {
  return {
    id: title,
    kind: "check",
    title,
    what: "What a customer saw.",
    expected: "What should have happened.",
    message: title,
    pages,
    customerTypes,
    executionKeys: ["FN-CART-DB"],
    observed: title,
    count: pages.length,
  };
}

describe("problemLines", () => {
  it("prints one line per problem, never one per page", () => {
    const lines = problemLines({
      problems: [group({ title: "Text cut off", pages: ["/", "/cart", "/checkout"], customerTypes: ["Desktop", "Mobile"] })],
    });

    assert.deepEqual(lines, ["FAIL (Desktop, Mobile): Text cut off on 3 pages: /, /cart, /checkout"]);
  });

  it("says page in the singular", () => {
    const lines = problemLines({ problems: [group({ title: "Text cut off", pages: ["/"], customerTypes: ["Desktop"] })] });

    assert.deepEqual(lines, ["FAIL (Desktop): Text cut off on 1 page: /"]);
  });

  it("lists at most five pages and says how many are hidden", () => {
    const pages = ["/a", "/b", "/c", "/d", "/e", "/f", "/g"];
    const [line = ""] = problemLines({ problems: [group({ title: "Broken link", pages, customerTypes: ["Desktop"] })] });

    assert.match(line, /on 7 pages: \/a, \/b, \/c, \/d, \/e \(\+2 more\)$/);
  });
});

describe("exitCodeFor", () => {
  const results = {
    customerTypeCount: 2,
    checkCount: 3,
    executedCount: 3,
    failures: [],
    problems: [group({ title: "Text cut off", pages: ["/"], customerTypes: ["Desktop"] })],
  };

  it("fails only when a problem exists and failOnProblems is on", () => {
    assert.equal(exitCodeFor({ results, failOnProblems: true }), 1);
    assert.equal(exitCodeFor({ results, failOnProblems: false }), 0);
    assert.equal(exitCodeFor({ results: { ...results, problems: [] }, failOnProblems: true }), 0);
  });
});

const workDirs: string[] = [];

after(() => {
  for (const directory of workDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface FindingsRowFixture {
  id: string;
  status: string;
  observed: string;
}

function findingsText({ rows }: { rows: readonly FindingsRowFixture[] }): string {
  const lines = ["# Findings", "", "## Results", "", "| ID | Status | Observed | Evidence |", "|---|---|---|---|"];
  for (const row of rows) {
    lines.push(`| ${row.id} | ${row.status} | ${row.observed} |  |`);
  }
  return `${lines.join("\n")}\n`;
}

/** The smallest plan that validates: one functional execution on the built-in desktop profile. */
function planExecution(): PlanExecution {
  const profile = listBuiltInProfiles().find((entry) => entry.id === "desktop-baseline");
  if (profile === undefined) {
    throw new Error("the built-in desktop-baseline profile is missing");
  }
  return {
    executionKey: "FN-CART-DB",
    scenarioId: "FN-CART",
    engine: "chromium",
    profile,
    agent: "functional",
    flow: "Checkout",
    setup: [{ kind: "open", path: "/cart", instruction: "Open the cart" }],
    actions: [{ kind: "open", path: "/cart", instruction: "Open the cart" }],
    checks: [],
    timings: { actionTimeoutMs: 10_000, executionTimeoutMs: 60_000 },
    triggers: [],
    expectedResult: {},
    routeIds: ["route-cart"],
    fixture: { required: false },
    support: { status: "supported" },
  };
}

/** A run folder whose FN and VS findings report the same observation on two keys. */
function parityRunFolder(): string {
  const runFolder = mkdtempSync(join(tmpdir(), "sentra-parity-run-"));
  workDirs.push(runFolder);
  const plan = ScenarioPlanSchema.parse({
    runId: "run-parity",
    flows: [{ name: "Checkout", routeIds: ["route-cart"] }],
    scope: { kind: "all" },
    scenarios: [{ id: "FN-CART", agent: "functional", flow: "Checkout", title: "Place an order" }],
    executions: [planExecution()],
  });
  writeFileSync(join(runFolder, "plan.json"), JSON.stringify(plan), "utf8");
  for (const [folder, id] of [["FN", "FN-CART-DB"], ["VS", "VS-CART-ML"]] as const) {
    mkdirSync(join(runFolder, folder), { recursive: true });
    writeFileSync(
      join(runFolder, folder, "findings.md"),
      findingsText({ rows: [{ id, status: "**FAIL**", observed: "Text cut off in the cart" }] }),
      "utf8",
    );
  }
  return runFolder;
}

describe("readRunResults grouped problems", () => {
  it("groups an identical VS and FN FAIL row into one problem line", () => {
    const read = readRunResults({ runFolder: parityRunFolder() });
    assert.equal(read.kind, "ok");
    if (read.kind !== "ok") return;

    assert.equal(read.results.problems.length, 1);
    const [problem] = read.results.problems;
    assert.deepEqual(problem?.executionKeys, ["FN-CART-DB", "VS-CART-ML"]);
    assert.deepEqual(problem?.pages, ["Checkout", "unknown page"]);
    assert.deepEqual(problem?.customerTypes, ["Desktop"]);

    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...values: unknown[]): void => {
      lines.push(values.map((value) => String(value)).join(" "));
    };
    try {
      printRunResults({ results: read.results });
    } finally {
      console.log = originalLog;
    }
    const failLines = lines.filter((line) => line.includes("FAIL ("));
    assert.equal(failLines.length, 1, lines.join("\n"));
    assert.match(failLines[0] ?? "", /^ {2}FAIL \(Desktop\): Text cut off in the cart on 2 pages: Checkout, unknown page$/);
  });
});
