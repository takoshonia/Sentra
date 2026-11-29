import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Page } from "playwright";
import type { ObservedError } from "@sentra/contracts";
import { runPathsFor } from "../run/run-folder";
import {
  AUTO_CHECK_INSTRUCTIONS,
  FULL_PAGE_MAX_HEIGHT_CSS_PX,
  FULL_PAGE_MAX_WIDTH_PX,
  captureFullPageEvidence,
  collectSameOriginLinks,
  fullPageClip,
  openPathFor,
  selectNavLinks,
  summarizeAutoChecks,
} from "./auto-check";
import type { AutoCheckEvidence, AutoCheckImageState, AutoCheckLinkResult, NavLinkCandidate } from "./auto-check";
import type { StepIdentity } from "./execute-step";

const PATH = "/pricing";

function evidence({ overrides = {} as Partial<AutoCheckEvidence> }: { overrides?: Partial<AutoCheckEvidence> } = {}): AutoCheckEvidence {
  return {
    path: PATH,
    status: 200,
    errors: [],
    issues: [],
    images: [{ src: "http://localhost:3000/logo.png", complete: true, naturalWidth: 64 }],
    links: [{ url: "http://localhost:3000/about", status: 200, error: null }],
    ...overrides,
  };
}

function error({ kind, text, injected = false }: { kind: ObservedError["kind"]; text: string; injected?: boolean }): ObservedError {
  return { kind, text, injected };
}

function link({ url, status, error: message = null }: { url: string; status: number | null; error?: string | null }): AutoCheckLinkResult {
  return { url, status, error: message };
}

function image({ src, complete = true, naturalWidth = 10 }: { src: string; complete?: boolean; naturalWidth?: number }): AutoCheckImageState {
  return { src, complete, naturalWidth };
}

describe("summarizeAutoChecks", () => {
  it("passes when status, errors, layout, images and links are clean", () => {
    const summary = summarizeAutoChecks({ evidence: evidence() });
    assert.equal(summary.status, "PASS");
    assert.equal(summary.reasons.length, 0);
    assert.equal(summary.observed, `PASS: auto-check ${PATH}: status 200, no console errors, no layout issues, images loaded, 1/1 links OK`);
  });

  it("fails on a 500 main-document status", () => {
    const summary = summarizeAutoChecks({ evidence: evidence({ overrides: { status: 500 } }) });
    assert.equal(summary.status, "FAIL");
    assert.match(summary.observed, /HTTP 500 for \/pricing/);
  });

  it("fails when no HTTP status was captured", () => {
    const summary = summarizeAutoChecks({ evidence: evidence({ overrides: { status: null } }) });
    assert.equal(summary.status, "FAIL");
    assert.match(summary.observed, /no HTTP status for \/pricing/);
  });

  it("fails on a console error but ignores injected faults and resource-load noise", () => {
    const failing = summarizeAutoChecks({
      evidence: evidence({ overrides: { errors: [error({ kind: "console", text: "TypeError: x is undefined" })] } }),
    });
    assert.equal(failing.status, "FAIL");
    assert.match(failing.observed, /1 console\/page errors: TypeError: x is undefined/);

    const ignored = summarizeAutoChecks({
      evidence: evidence({
        overrides: {
          errors: [
            error({ kind: "console", text: "injected failure", injected: true }),
            error({ kind: "page", text: "injected page failure", injected: true }),
            error({ kind: "console", text: "Failed to load resource: the server responded with 404" }),
            error({ kind: "request", text: "GET http://localhost:3000/x: HTTP 404" }),
          ],
        },
      }),
    });
    assert.equal(ignored.status, "PASS");
  });

  it("fails on a broken image and lists its URL", () => {
    const summary = summarizeAutoChecks({
      evidence: evidence({ overrides: { images: [image({ src: "http://localhost:3000/missing.png", complete: false, naturalWidth: 0 })] } }),
    });
    assert.equal(summary.status, "FAIL");
    assert.match(summary.observed, /broken images: http:\/\/localhost:3000\/missing\.png/);
  });

  it("fails on a 404 link and names method, URL and status", () => {
    const summary = summarizeAutoChecks({
      evidence: evidence({ overrides: { links: [link({ url: "http://localhost:3000/gone", status: 404 })] } }),
    });
    assert.equal(summary.status, "FAIL");
    assert.match(summary.observed, /broken links: GET http:\/\/localhost:3000\/gone 404/);
  });

  it("fails on a link whose request threw", () => {
    const summary = summarizeAutoChecks({
      evidence: evidence({ overrides: { links: [link({ url: "http://localhost:3000/boom", status: null, error: "socket hang up" })] } }),
    });
    assert.equal(summary.status, "FAIL");
    assert.match(summary.observed, /GET http:\/\/localhost:3000\/boom socket hang up/);
  });

  it("fails on a layout issue with its kind and selector", () => {
    const summary = summarizeAutoChecks({
      evidence: evidence({
        overrides: {
          issues: [{ kind: "overflow", selector: "div.hero", otherSelector: null, box: { x: 0, y: 0, width: 900, height: 20 }, detail: "wider than viewport" }],
        },
      }),
    });
    assert.equal(summary.status, "FAIL");
    assert.match(summary.observed, /layout issues: overflow div\.hero/);
  });

  it("caps each failure list at three items", () => {
    const summary = summarizeAutoChecks({
      evidence: evidence({
        overrides: {
          links: [
            link({ url: "http://localhost:3000/a", status: 404 }),
            link({ url: "http://localhost:3000/b", status: 404 }),
            link({ url: "http://localhost:3000/c", status: 404 }),
            link({ url: "http://localhost:3000/d", status: 500 }),
          ],
        },
      }),
    });
    assert.match(summary.observed, /\+1 more/);
  });
});

describe("collectSameOriginLinks", () => {
  it("keeps same-origin links, dedupes, drops current/fragment/non-HTTP and third-party links, and caps the list", () => {
    const hrefs = [
      "http://localhost:3000/",
      "http://localhost:3000/about",
      "http://localhost:3000/about",
      "http://localhost:3000/about#team",
      "#section",
      "mailto:hi@example.com",
      "tel:+123",
      "http://elsewhere.example.com/third-party",
      "https://localhost:3000/tls",
      ...Array.from({ length: 25 }, (_unused, index) => `http://localhost:3000/page-${String(index)}`),
    ];
    const links = collectSameOriginLinks({ hrefs, currentUrl: "http://localhost:3000/", limit: 20 });
    assert.equal(links.length, 20);
    assert.equal(links[0], "http://localhost:3000/about");
    assert.equal(links[1], "http://localhost:3000/page-0");
    assert.equal(links.includes("http://elsewhere.example.com/third-party"), false);
    assert.equal(links.includes("https://localhost:3000/tls"), false);
    assert.equal(links.includes("http://localhost:3000/"), false);
    assert.equal(new Set(links).size, 20);
  });

  it("returns nothing when the current URL is not HTTP(S)", () => {
    assert.deepEqual(collectSameOriginLinks({ hrefs: ["http://localhost:3000/x"], currentUrl: "about:blank", limit: 20 }), []);
  });
});

describe("openPathFor", () => {
  it("turns the absolute auto-check URL into a path the executor resolves on the transport origin", () => {
    assert.equal(openPathFor({ url: "http://localhost:5180/pricing?plan=pro" }), "/pricing?plan=pro");
    assert.equal(openPathFor({ url: "http://localhost:5180" }), "/");
  });
});

describe("AUTO_CHECK_INSTRUCTIONS", () => {
  it("names every auto-check step readably and never after the internal mechanism", () => {
    const instructions = [
      AUTO_CHECK_INSTRUCTIONS.open({ path: "/pricing" }),
      AUTO_CHECK_INSTRUCTIONS.scroll,
      AUTO_CHECK_INSTRUCTIONS.hover({ text: "Pricing" }),
      AUTO_CHECK_INSTRUCTIONS.click({ text: "Pricing" }),
      AUTO_CHECK_INSTRUCTIONS.snapshot,
    ];
    assert.deepEqual(instructions, ["Open /pricing", "Scroll page", "Hover menu: Pricing", "Click link: Pricing", "Check page"]);
    for (const instruction of instructions) {
      assert.equal(instruction.includes("auto-check"), false);
    }
  });
});

describe("summarizeAutoChecks with a clicked navigation link", () => {
  it("passes when the clicked page answered under 400 with no product errors", () => {
    const summary = summarizeAutoChecks({
      evidence: evidence({ overrides: { navigation: { path: "/pricing", status: 200, errors: [], error: null } } }),
    });
    assert.equal(summary.status, "PASS");
    assert.deepEqual(summary.reasons, []);
  });

  it("fails with a readable reason when the clicked page answered 500", () => {
    const summary = summarizeAutoChecks({
      evidence: evidence({ overrides: { navigation: { path: "/pricing", status: 500, errors: [], error: null } } }),
    });
    assert.equal(summary.status, "FAIL");
    assert.match(summary.observed, /HTTP 500 after clicking \/pricing/);
  });

  it("fails on a new product error from the click step but ignores injected faults", () => {
    const failing = summarizeAutoChecks({
      evidence: evidence({
        overrides: {
          navigation: { path: "/pricing", status: 200, errors: [error({ kind: "page", text: "TypeError: cart is undefined" })], error: null },
        },
      }),
    });
    assert.equal(failing.status, "FAIL");
    assert.match(failing.observed, /1 console\/page errors after clicking \/pricing: TypeError: cart is undefined/);

    const injected = summarizeAutoChecks({
      evidence: evidence({
        overrides: {
          navigation: { path: "/pricing", status: 200, errors: [error({ kind: "page", text: "injected", injected: true })], error: null },
        },
      }),
    });
    assert.equal(injected.status, "PASS");
  });

  it("fails when the link could not be activated at all", () => {
    const summary = summarizeAutoChecks({
      evidence: evidence({ overrides: { navigation: { path: "/pricing", status: null, errors: [], error: "element is not visible" } } }),
    });
    assert.equal(summary.status, "FAIL");
    assert.match(summary.observed, /clicking \/pricing failed: element is not visible/);
  });
});

function navCandidate(overrides: Partial<NavLinkCandidate> = {}): NavLinkCandidate {
  return {
    tagName: "a",
    text: "Pricing",
    href: "/pricing",
    type: null,
    role: null,
    visible: true,
    insideNavigation: true,
    insideForm: false,
    hasDownloadAttribute: false,
    opensInNewTab: false,
    ...overrides,
  };
}

describe("selectNavLinks", () => {
  it("keeps a visible same-origin navigation anchor and targets it by its own href attribute", () => {
    const links = selectNavLinks({
      candidates: [navCandidate()],
      currentUrl: "http://localhost:3000/",
      limit: 3,
    });
    assert.deepEqual(links, [
      {
        text: "Pricing",
        href: "http://localhost:3000/pricing",
        selector: 'a[href="/pricing"]:not([target="_blank"]):not([download]):not([role="button"]):not(form a)',
      },
    ]);
  });

  it("never chooses a button, a submit control or anything inside a form", () => {
    const links = selectNavLinks({
      candidates: [
        navCandidate({ tagName: "button", href: "/submit", type: "submit" }),
        navCandidate({ tagName: "input", href: "/submit", type: "submit" }),
        navCandidate({ tagName: "div", role: "button", href: "/act" }),
        navCandidate({ tagName: "a", role: "button", href: "/act" }),
        navCandidate({ tagName: "a", href: "/checkout", insideForm: true }),
      ],
      currentUrl: "http://localhost:3000/",
      limit: 3,
    });
    assert.deepEqual(links, []);
  });

  it("never chooses an off-origin link, a new-tab or download link, or a javascript: href", () => {
    const links = selectNavLinks({
      candidates: [
        navCandidate({ text: "Partner", href: "https://elsewhere.example.com/pricing" }),
        navCandidate({ text: "Docs", href: "/docs", opensInNewTab: true }),
        navCandidate({ text: "Asset", href: "/report.pdf", hasDownloadAttribute: true }),
        navCandidate({ text: "Nothing", href: "javascript:void(0)" }),
        navCandidate({ text: "Mail", href: "mailto:hi@example.com" }),
        navCandidate({ text: "Anchor", href: "#section" }),
        navCandidate({ text: "Hidden", href: "/hidden", visible: false }),
        navCandidate({ text: "Outside", href: "/outside", insideNavigation: false }),
        navCandidate({ text: "Current", href: "http://localhost:3000/" }),
      ],
      currentUrl: "http://localhost:3000/",
      limit: 3,
    });
    assert.deepEqual(links, []);
  });

  it("dedupes by text, caps the list and truncates long labels to 60 characters", () => {
    const longText = "A very long navigation label that keeps going and going beyond sixty characters";
    const links = selectNavLinks({
      candidates: [
        navCandidate({ text: "Pricing", href: "/pricing" }),
        navCandidate({ text: "Pricing", href: "/pricing-2" }),
        navCandidate({ text: "About", href: "/about" }),
        navCandidate({ text: "Contact", href: "/contact" }),
        navCandidate({ text: longText, href: "/long" }),
      ],
      currentUrl: "http://localhost:3000/",
      limit: 3,
    });
    assert.deepEqual(links.map((entry) => entry.text), ["Pricing", "About", "Contact"]);
    const longLinks = selectNavLinks({ candidates: [navCandidate({ text: longText, href: "/long" })], currentUrl: "http://localhost:3000/", limit: 3 });
    assert.equal(longLinks[0]?.text.length, 60);
  });
});

describe("fullPageClip", () => {
  it("caps the captured height at 6000 CSS px and downscales the width to 1200 px", () => {
    const clip = fullPageClip({ contentWidth: 1440, contentHeight: 20_000 });
    assert.equal(clip.height, FULL_PAGE_MAX_HEIGHT_CSS_PX);
    assert.equal(clip.width, 1440);
    assert.equal(Math.round(clip.width * clip.scale), FULL_PAGE_MAX_WIDTH_PX);
  });

  it("keeps a short narrow page at its natural size", () => {
    assert.deepEqual(fullPageClip({ contentWidth: 390, contentHeight: 844 }), { width: 390, height: 844, scale: 1 });
  });
});

describe("captureFullPageEvidence", () => {
  const identity: StepIdentity = {
    runId: "run-1",
    agent: "functional",
    scenarioId: "FN-PAGE-1",
    executionKey: "FN-PAGE-1-DB",
    scenarioKey: "FN-PAGE-1-DB",
    purpose: "test",
    attemptId: "attempt-1",
    bugId: undefined,
    targetInstance: "dev",
    inRepro: false,
  };

  function runFolder(): { paths: ReturnType<typeof runPathsFor>; cleanup: () => void } {
    const repoPath = mkdtempSync(join(tmpdir(), "sentra-auto-check-"));
    return { paths: runPathsFor({ repoPath, runId: "run-1" }), cleanup: () => rmSync(repoPath, { recursive: true, force: true }) };
  }

  it("writes exactly one bounded full-page record for a tall page", async () => {
    const { paths, cleanup } = runFolder();
    try {
      // A 9000 CSS-px document is captured at the 6000 px cap, so the record is one bounded file.
      assert.equal(fullPageClip({ contentWidth: 1600, contentHeight: 9_000 }).height, FULL_PAGE_MAX_HEIGHT_CSS_PX);
      let captures = 0;
      const result = await captureFullPageEvidence({
        page: { } as unknown as Page,
        paths,
        identity,
        stepIndex: 8,
        capture: async () => {
          captures += 1;
          return Buffer.alloc(4_096, 1);
        },
      });
      assert.equal(captures, 1);
      const record = result.fullPageScreenshot;
      assert.equal(record?.status, "captured");
      assert.equal(Object.keys(result).length, 1);
      if (record?.status !== "captured") {
        throw new Error("expected a captured full-page record");
      }
      assert.match(record.path, /-fullpage\.png$/);
      assert.equal(readFileSync(record.path).byteLength, 4_096);
    } finally {
      cleanup();
    }
  });

  it("records a capture failure without failing the auto-check", async () => {
    const { paths, cleanup } = runFolder();
    try {
      const result = await captureFullPageEvidence({
        page: {} as unknown as Page,
        paths,
        identity,
        stepIndex: 8,
        capture: async () => {
          throw new Error("the browser returned no PNG data");
        },
      });
      assert.deepEqual(result.fullPageScreenshot, { status: "failed", reason: "the browser returned no PNG data" });
      assert.equal(summarizeAutoChecks({ evidence: evidence() }).status, "PASS");
    } finally {
      cleanup();
    }
  });
});
