import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crawlLimitsFor, crawlLimitsWith, crawlWorkersFor, PUBLIC_CRAWL_WORKERS } from "./crawl";

describe("crawl limits per target", () => {
  it("caps a public site at 20 pages and depth 2", () => {
    assert.deepEqual(crawlLimitsFor("public"), { maxPages: 20, maxDepth: 2 });
  });

  it("keeps the full 50-page, depth-3 budget for a local run", () => {
    assert.deepEqual(crawlLimitsFor("local"), { maxPages: 50, maxDepth: 3 });
  });

  it("lets a run lower the page cap but never raise the target's own limit", () => {
    assert.deepEqual(crawlLimitsWith({ limits: crawlLimitsFor("local"), maxPages: 5 }), { maxPages: 5, maxDepth: 3 });
    assert.deepEqual(crawlLimitsWith({ limits: crawlLimitsFor("public"), maxPages: 50 }), { maxPages: 20, maxDepth: 2 });
    assert.deepEqual(crawlLimitsWith({ limits: crawlLimitsFor("local") }), { maxPages: 50, maxDepth: 3 });
    assert.deepEqual(crawlLimitsWith({ limits: crawlLimitsFor("local"), maxPages: 0 }), { maxPages: 1, maxDepth: 3 });
  });
});

describe("crawl worker count", () => {
  it("uses 4 workers for a public site even when checks run on fewer slots", () => {
    assert.equal(crawlWorkersFor({ targetMode: "public", effectiveSlots: 1 }), PUBLIC_CRAWL_WORKERS);
    assert.equal(crawlWorkersFor({ targetMode: "public", effectiveSlots: 2 }), PUBLIC_CRAWL_WORKERS);
  });

  it("never exceeds the effective slots or 4 for a local run, and at least 1", () => {
    assert.equal(crawlWorkersFor({ targetMode: "local", effectiveSlots: 1 }), 1);
    assert.equal(crawlWorkersFor({ targetMode: "local", effectiveSlots: 3 }), 3);
    assert.equal(crawlWorkersFor({ targetMode: "local", effectiveSlots: 8 }), 4);
    assert.equal(crawlWorkersFor({ targetMode: "local", effectiveSlots: 0 }), 1);
  });
});
