/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  customerTypeForProfile,
  groupIssues,
  issueKindFor,
  issueTitle,
  normalizeIssueMessage,
  splitObservedReasons,
} from "./issues.js";
import type { IssueInput } from "./issues.js";

const MIXED_CONTENT = (origin: string): string =>
  `FAIL: 1 console/page errors: Mixed Content: The page at '${origin}/' was loaded over HTTPS, but requested an insecure resource 'http://ads.example/slot'. This request has been blocked; the content must be served over HTTPS.`;

describe("issues: customer type", () => {
  it("maps every profile except mobile-layout to Desktop", () => {
    assert.equal(customerTypeForProfile({ profileId: "mobile-layout" }), "Mobile");
    assert.equal(customerTypeForProfile({ profileId: "desktop-baseline" }), "Desktop");
    assert.equal(customerTypeForProfile({ profileId: "slow-connection" }), "Desktop");
  });
});

describe("issues: normalization", () => {
  it("removes urls, query strings, hashes and id-only digits and collapses whitespace", () => {
    const normalized = normalizeIssueMessage({
      text: "FAIL:   broken links: GET http://localhost:3000/gone?ref=1#top 404 at step 3   on attempt 12 ",
    });
    assert.equal(normalized, "broken links: GET 404 at step on attempt");
  });

  it("strips the leading FAIL prefix only", () => {
    assert.equal(normalizeIssueMessage({ text: "FAIL: layout issues: overflow div.hero" }), "layout issues: overflow div.hero");
    assert.equal(normalizeIssueMessage({ text: "PASS: nothing to see" }), "PASS: nothing to see");
  });

  it("normalizes the same mixed content error on different origins to one message", () => {
    assert.equal(
      normalizeIssueMessage({ text: MIXED_CONTENT("https://shop.example") }),
      normalizeIssueMessage({ text: MIXED_CONTENT("https://staging.example") }),
    );
  });
});

describe("issues: kind", () => {
  it("classifies the runner's reason clauses", () => {
    assert.equal(issueKindFor({ text: "1 console/page errors: TypeError: x is undefined" }), "console");
    assert.equal(issueKindFor({ text: "Mixed Content: the content must be served over HTTPS" }), "console");
    assert.equal(issueKindFor({ text: "layout issues: clipped-text .cta" }), "layout");
    assert.equal(issueKindFor({ text: "layout issues: overflow div.hero" }), "layout");
    assert.equal(issueKindFor({ text: "broken links: GET http://localhost:3000/gone 404" }), "link");
    assert.equal(issueKindFor({ text: "action step 5 (click: Add to cart): expectation not met" }), "check");
    assert.equal(issueKindFor({ text: "HTTP 500 for /pricing" }), "check");
    assert.equal(issueKindFor({ text: "no HTTP status for /pricing" }), "check");
  });
});

describe("issues: title", () => {
  it("uses the agreed plain-English rules", () => {
    assert.equal(
      issueTitle({ message: "Refused to frame 'https://ads.example/' because it violates CSP", kind: "console" }),
      "Blocked ad frame (Content Security Policy)",
    );
    assert.equal(issueTitle({ message: MIXED_CONTENT("https://shop.example"), kind: "console" }), "Mixed content");
    assert.equal(issueTitle({ message: "layout issues: clipped-text .cta", kind: "layout" }), "Text cut off");
    assert.equal(issueTitle({ message: "layout issues: overflow div.hero", kind: "layout" }), "Content overflows the viewport");
    assert.equal(issueTitle({ message: "layout issues: overlap .row > .cell", kind: "layout" }), "Elements overlap");
    assert.equal(
      issueTitle({ message: "broken links: GET http://localhost:3000/gone?a=1 404", kind: "link" }),
      "Broken link: /gone",
    );
    assert.equal(
      issueTitle({ message: "action step 5 (click: Apply): expectation not met", kind: "check" }),
      "Expected result not met",
    );
  });

  it("falls back to 77 characters plus an ellipsis", () => {
    const message = "x".repeat(100);
    const title = issueTitle({ message, kind: "check" });
    assert.equal(title.length, 78);
    assert.equal(title, `${"x".repeat(77)}…`);
  });

  it("keeps a short fallback intact", () => {
    const message = "2 broken images: /a.png, /b.png";
    assert.equal(issueTitle({ message, kind: "link" }), "2 broken images: /a.png, /b.png");
  });
});

describe("issues: reason split", () => {
  it("splits an auto-check failure into its reasons", () => {
    assert.deepEqual(
      splitObservedReasons({
        observed:
          "FAIL: HTTP 500 for /pricing; 1 console/page errors: TypeError: x is undefined; layout issues: clipped-text .cta; broken images: http://localhost:3000/missing.png; broken links: GET http://localhost:3000/gone 404",
      }),
      [
        "HTTP 500 for /pricing",
        "1 console/page errors: TypeError: x is undefined",
        "layout issues: clipped-text .cta",
        "broken images: http://localhost:3000/missing.png",
        "broken links: GET http://localhost:3000/gone 404",
      ],
    );
  });

  it("keeps a semicolon inside one console message", () => {
    assert.deepEqual(splitObservedReasons({ observed: MIXED_CONTENT("https://shop.example") }), [
      MIXED_CONTENT("https://shop.example").replace("FAIL: ", ""),
    ]);
  });

  it("returns the whole scenario failure as one clause", () => {
    assert.deepEqual(
      splitObservedReasons({ observed: "FAIL: action step 5 (click: Add to cart): expectation not met" }),
      ["action step 5 (click: Add to cart): expectation not met"],
    );
  });
});

describe("issues: grouping", () => {
  const input = ({ page, profileId = "desktop-baseline", observed }: { page: string; profileId?: string; observed: string }): IssueInput => ({
    executionKey: `FN-PAGE-${page}`,
    page,
    profileId,
    observed,
  });

  it("groups the same mixed content message from three pages into one issue", () => {
    const pages = ["https://a.example/shop", "https://a.example/cart", "https://a.example/help"];
    const groups = groupIssues({
      issues: pages.map((page) => input({ page, observed: MIXED_CONTENT(new URL(page).origin) })),
    });

    assert.equal(groups.length, 1);
    const group = groups[0];
    assert.ok(group);
    assert.equal(group.count, 3);
    assert.deepEqual(group.pages, pages);
    assert.deepEqual(group.customerTypes, ["Desktop"]);
    assert.equal(group.title, "Mixed content");
    assert.equal(group.kind, "console");
  });

  it("merges the click-verification copy of the same error into the page's group", () => {
    const home = "https://a.example/";
    const category = "https://a.example/catalogue/books";
    const message = (page: string): string =>
      `Mixed Content: The page at '${page}' was loaded over HTTPS, but requested an insecure script 'http://ads.example/x.js'. This request has been blocked; the content must be served over HTTPS.`;
    const groups = groupIssues({
      issues: [
        input({ page: home, observed: `FAIL: 1 console/page errors: ${message(home)}` }),
        input({
          page: category,
          observed: `FAIL: 1 console/page errors: ${message(category)}; 1 console/page errors after clicking /catalogue/books: ${message(category)}`,
        }),
      ],
    });

    assert.equal(groups.length, 1);
    assert.equal(groups[0]?.count, 2);
    assert.deepEqual(groups[0]?.pages, [home, category]);
  });

  it("keeps one group per kind and message, and counts pages once", () => {
    const groups = groupIssues({
      issues: [
        input({ page: "https://a.example/one", observed: "FAIL: layout issues: clipped-text .cta" }),
        input({ page: "https://a.example/two", observed: "FAIL: layout issues: clipped-text .cta" }),
        input({ page: "https://a.example/two", observed: "FAIL: layout issues: clipped-text .cta; broken links: GET https://a.example/x 404" }),
        input({ page: "https://a.example/phone", profileId: "mobile-layout", observed: "FAIL: layout issues: clipped-text .cta" }),
      ],
    });

    const layout = groups.find((group) => group.kind === "layout");
    const link = groups.find((group) => group.kind === "link");
    assert.ok(layout);
    assert.ok(link);
    assert.equal(layout.count, 3);
    assert.equal(layout.pages.length, 3);
    assert.deepEqual(layout.customerTypes, ["Desktop", "Mobile"]);
    assert.equal(link.count, 1);
  });

  it("sorts groups by affected pages, then title", () => {
    const groups = groupIssues({
      issues: [
        input({ page: "https://a.example/one", observed: "FAIL: HTTP 500 for /pricing" }),
        input({ page: "https://a.example/two", observed: "FAIL: HTTP 500 for /pricing" }),
        input({ page: "https://a.example/three", observed: "FAIL: broken links: GET https://a.example/gone 404" }),
      ],
    });
    assert.equal(groups[0]?.kind, "check");
    assert.equal(groups[1]?.kind, "link");
  });

  it("returns nothing for no issues", () => {
    assert.deepEqual(groupIssues({ issues: [] }), []);
  });
});
