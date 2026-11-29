import type { Page, Response } from "playwright";
import type { ConditionEvent, ObservedError, PlanExecution, ScenarioAction, ScenarioOutcome, StepLogEntry } from "@sentra/contracts";
import type { AutoCheckLinkResult } from "../run/link-checker";
import type { ActiveRunView } from "../run/run-manager";
import type { RunPaths } from "../run/run-folder";
import { resolveScreenshotLocation, writeScreenshotExclusive } from "../run/screenshots";
import { runGeometryChecks } from "../visual/checks";
import type { RawGeometryIssue } from "../visual/checks";
import type { ExecutionSession } from "./execution-session";
import type { ExecuteStepParams, ExtraEvidenceParams, StepExecutor, StepExtraEvidence, StepIdentity } from "./execute-step";

/**
 * Read-only generated auto-check of one discovered route: open it, scroll and hover the navigation, follow
 * one same-origin navigation link, then assert the main-document status, uncaught errors, layout geometry,
 * loaded images and same-origin links. Every interaction is a logged step with its own screenshot. All checks
 * are passive GETs; nothing is written.
 */

export type { AutoCheckLinkResult } from "../run/link-checker";

const MAX_CHECKED_LINKS = 20;
const MAX_LISTED_ITEMS = 3;
const MAX_IMAGES = 200;
const IGNORED_ERROR_PREFIX = "Failed to load resource";
/** Readable scroll stops, one step each. */
const SCROLL_PERCENTS: readonly number[] = [34, 67, 100];
const MAX_HOVER_LINKS = 3;
const MAX_NAV_TEXT_CHARS = 60;
const MAX_NAV_CANDIDATES = 200;
/** A full-page capture is bounded in height and downscaled so one page stays a small file. */
export const FULL_PAGE_MAX_HEIGHT_CSS_PX = 6_000;
export const FULL_PAGE_MAX_WIDTH_PX = 1_200;
const FULL_PAGE_TIMEOUT_MS = 10_000;
const MAX_REASON_CHARS = 200;

const NO_USAGE = { inputTokens: null, outputTokens: null, costUsd: null } as const;

/**
 * Readable step names. The dashboard shows `instruction` verbatim, so no step may mention the internal
 * "auto-check" mechanism; the user sees what happened on the page.
 */
export const AUTO_CHECK_INSTRUCTIONS = {
  open: ({ path }: { path: string }): string => `Open ${path}`,
  scroll: "Scroll page",
  hover: ({ text }: { text: string }): string => `Hover menu: ${text}`,
  click: ({ text }: { text: string }): string => `Click link: ${text}`,
  snapshot: "Check page",
} as const;

export interface AutoCheckImageState {
  src: string;
  complete: boolean;
  naturalWidth: number;
}

/** What the click of one navigation link observed. */
export interface AutoCheckNavigation {
  /** The opened path of the clicked link. */
  path: string;
  /** Null when the navigation produced no document response (client-side routing). */
  status: number | null;
  /** Errors drained by the click step; only product errors count. */
  errors: ObservedError[];
  /** The click step's own failure, if the link could not be activated. */
  error: string | null;
}

/** Everything the checks observed; pure input for `summarizeAutoChecks`. */
export interface AutoCheckEvidence {
  path: string;
  status: number | null;
  errors: ObservedError[];
  issues: RawGeometryIssue[];
  images: AutoCheckImageState[];
  links: AutoCheckLinkResult[];
  /** Absent when no safe navigation link was clicked. */
  navigation?: AutoCheckNavigation;
}

export interface AutoCheckSummary {
  status: "PASS" | "FAIL";
  observed: string;
  reasons: string[];
}

export type AutoCheckOutcome = Omit<ScenarioOutcome, "attemptId">;

export interface CollectLinksParams {
  hrefs: string[];
  currentUrl: string;
  limit: number;
}

export interface OpenPathParams {
  url: string;
}

export interface RunAutoCheckParams {
  execution: PlanExecution;
  session: ExecutionSession;
  executor: StepExecutor;
  run: ActiveRunView;
  identity: StepIdentity;
  actionTimeoutMs: number;
  /** Test seam for the single full-page capture. */
  fullPageCapture?: FullPageCapture;
}

function listSome({ values }: { values: string[] }): string {
  const listed = values.slice(0, MAX_LISTED_ITEMS).join(", ");
  return values.length > MAX_LISTED_ITEMS ? `${listed} (+${values.length - MAX_LISTED_ITEMS} more)` : listed;
}

/** Uncaught page/console errors that are neither injected faults nor browser resource-load noise. */
function productErrors({ errors }: { errors: ObservedError[] }): ObservedError[] {
  return errors.filter(
    (error) =>
      (error.kind === "page" || error.kind === "console") &&
      !error.injected &&
      !error.text.startsWith(IGNORED_ERROR_PREFIX),
  );
}

function brokenImages({ images }: { images: AutoCheckImageState[] }): AutoCheckImageState[] {
  return images.filter((image) => !image.complete || image.naturalWidth === 0);
}

function failedLinks({ links }: { links: AutoCheckLinkResult[] }): AutoCheckLinkResult[] {
  return links.filter((link) => link.status === null || link.status >= 400);
}

function describeLinkFailure({ link }: { link: AutoCheckLinkResult }): string {
  return link.status === null ? `GET ${link.url} ${link.error ?? "failed"}` : `GET ${link.url} ${link.status}`;
}

/** Deterministic verdict and message from the collected evidence. */
export function summarizeAutoChecks({ evidence }: { evidence: AutoCheckEvidence }): AutoCheckSummary {
  const reasons: string[] = [];
  if (evidence.status === null) {
    reasons.push(`no HTTP status for ${evidence.path}`);
  } else if (evidence.status >= 400) {
    reasons.push(`HTTP ${evidence.status} for ${evidence.path}`);
  }
  const errors = productErrors({ errors: evidence.errors });
  if (errors.length > 0) {
    reasons.push(`${errors.length} console/page errors: ${listSome({ values: errors.map((error) => error.text) })}`);
  }
  if (evidence.issues.length > 0) {
    reasons.push(`layout issues: ${listSome({ values: evidence.issues.map((issue) => `${issue.kind} ${issue.selector}`) })}`);
  }
  const images = brokenImages({ images: evidence.images });
  if (images.length > 0) {
    reasons.push(`broken images: ${listSome({ values: images.map((image) => image.src) })}`);
  }
  const links = failedLinks({ links: evidence.links });
  if (links.length > 0) {
    reasons.push(`broken links: ${listSome({ values: links.map((link) => describeLinkFailure({ link })) })}`);
  }
  const navigation = evidence.navigation;
  if (navigation !== undefined) {
    if (navigation.error !== null) {
      reasons.push(`clicking ${navigation.path} failed: ${navigation.error}`);
    }
    if (navigation.status !== null && navigation.status >= 400) {
      reasons.push(`HTTP ${navigation.status} after clicking ${navigation.path}`);
    }
    const navigationErrors = productErrors({ errors: navigation.errors });
    if (navigationErrors.length > 0) {
      reasons.push(
        `${navigationErrors.length} console/page errors after clicking ${navigation.path}: ${listSome({ values: navigationErrors.map((error) => error.text) })}`,
      );
    }
  }
  if (reasons.length > 0) {
    return { status: "FAIL", observed: `FAIL: ${reasons.join("; ")}`, reasons };
  }
  return {
    status: "PASS",
    observed: `PASS: auto-check ${evidence.path}: status ${String(evidence.status)}, no console errors, no layout issues, images loaded, ${evidence.links.length}/${evidence.links.length} links OK`,
    reasons,
  };
}

/**
 * Same-origin HTTP(S) links of the page, deduplicated, minus the current URL and fragment-only targets,
 * capped so a link-heavy page stays bounded. Third-party links are never requested.
 */
export function collectSameOriginLinks({ hrefs, currentUrl, limit }: CollectLinksParams): string[] {
  let current: URL;
  try {
    current = new URL(currentUrl);
  } catch {
    return [];
  }
  if (current.protocol !== "http:" && current.protocol !== "https:") {
    return [];
  }
  const currentKey = new URL(current.href);
  currentKey.hash = "";
  const seen = new Set<string>([currentKey.href]);
  const links: string[] = [];
  for (const href of hrefs) {
    if (links.length >= limit) {
      break;
    }
    let resolved: URL;
    try {
      resolved = new URL(href, current);
    } catch {
      continue;
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      continue;
    }
    if (resolved.origin !== current.origin) {
      continue;
    }
    resolved.hash = "";
    if (seen.has(resolved.href)) {
      continue;
    }
    seen.add(resolved.href);
    links.push(resolved.href);
  }
  return links;
}

/** The auto-check URL as an `open` path, so the step executor resolves it against the session's transport origin. */
export function openPathFor({ url }: OpenPathParams): string {
  const target = new URL(url);
  return `${target.pathname}${target.search}`;
}

// ---------------------------------------------------------------------------
// Navigation links: hover and click candidates
// ---------------------------------------------------------------------------

/** One element the page reported from inside a navigation container. */
export interface NavLinkCandidate {
  tagName: string;
  text: string;
  /** The raw `href` attribute, so the selector can match the attribute again. */
  href: string;
  type: string | null;
  role: string | null;
  visible: boolean;
  insideNavigation: boolean;
  insideForm: boolean;
  hasDownloadAttribute: boolean;
  opensInNewTab: boolean;
}

/** A safe same-origin navigation link. */
export interface NavLink {
  /** Trimmed visible text, at most 60 characters. */
  text: string;
  /** Absolute, hash-stripped, same-origin URL. */
  href: string;
  /** Exact selector for the anchor; it repeats the safety predicates for the resolved element. */
  selector: string;
}

export interface SelectNavLinksParams {
  candidates: NavLinkCandidate[];
  currentUrl: string;
  limit: number;
}

function navLinkSelector({ href }: { href: string }): string {
  return `a[href=${JSON.stringify(href)}]:not([target="_blank"]):not([download]):not([role="button"]):not(form a)`;
}

/**
 * Safety filter for hover/click candidates. Only `a[href]` inside a navigation container, visible, with text;
 * never a button, input or submit control, nothing inside a form, no `[role="button"]`, no `javascript:` href,
 * no download, no new tab, and never an off-origin URL. The current page is skipped, fragment-only links too.
 */
export function selectNavLinks({ candidates, currentUrl, limit }: SelectNavLinksParams): NavLink[] {
  let current: URL;
  try {
    current = new URL(currentUrl);
  } catch {
    return [];
  }
  if (current.protocol !== "http:" && current.protocol !== "https:") {
    return [];
  }
  const currentKey = new URL(current.href);
  currentKey.hash = "";
  const seenTexts = new Set<string>();
  const links: NavLink[] = [];
  for (const candidate of candidates) {
    if (links.length >= limit) {
      break;
    }
    if (candidate.tagName.toLowerCase() !== "a") {
      continue;
    }
    if (candidate.type !== null && candidate.type.toLowerCase() === "submit") {
      continue;
    }
    if (candidate.role !== null && candidate.role.toLowerCase() === "button") {
      continue;
    }
    if (candidate.insideForm || candidate.hasDownloadAttribute || candidate.opensInNewTab) {
      continue;
    }
    if (!candidate.visible || !candidate.insideNavigation) {
      continue;
    }
    const rawHref = candidate.href.trim();
    // A value with a quote or backslash cannot be matched by a CSS attribute string; never click it.
    if (rawHref === "" || rawHref.startsWith("#") || /^javascript:/i.test(rawHref) || /["\\\n]/.test(rawHref)) {
      continue;
    }
    const text = candidate.text.trim();
    if (text === "") {
      continue;
    }
    const clipped = text.slice(0, MAX_NAV_TEXT_CHARS);
    if (seenTexts.has(clipped)) {
      continue;
    }
    let resolved: URL;
    try {
      resolved = new URL(rawHref, current);
    } catch {
      continue;
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      continue;
    }
    if (resolved.origin !== current.origin) {
      continue;
    }
    resolved.hash = "";
    if (resolved.href === currentKey.href) {
      continue;
    }
    seenTexts.add(clipped);
    links.push({ text: clipped, href: resolved.href, selector: navLinkSelector({ href: rawHref }) });
  }
  return links;
}

const NAV_CANDIDATES_SCRIPT = `(() => {
  const NAV = 'header nav, nav, [role="navigation"], .nav, .navbar, [class*="nav-list"]';
  const candidates = [];
  for (const element of document.querySelectorAll('a[href], button, input, [role="button"]')) {
    if (candidates.length >= ${MAX_NAV_CANDIDATES}) break;
    if (element.closest(NAV) === null) continue;
    const style = window.getComputedStyle(element);
    candidates.push({
      tagName: element.tagName.toLowerCase(),
      text: (element.innerText || element.textContent || '').trim().slice(0, 120),
      href: element.getAttribute('href') || '',
      type: element.getAttribute('type'),
      role: element.getAttribute('role'),
      visible: element.getClientRects().length > 0 && style.visibility !== 'hidden' && style.display !== 'none',
      insideNavigation: true,
      insideForm: element.closest('form') !== null,
      hasDownloadAttribute: element.hasAttribute('download'),
      opensInNewTab: (element.getAttribute('target') || '').toLowerCase() === '_blank'
    });
  }
  return candidates;
})()`;

function isNavLinkCandidate(value: unknown): value is NavLinkCandidate {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.tagName === "string" &&
    typeof record.text === "string" &&
    typeof record.href === "string" &&
    (typeof record.type === "string" || record.type === null) &&
    (typeof record.role === "string" || record.role === null) &&
    typeof record.visible === "boolean" &&
    typeof record.insideNavigation === "boolean" &&
    typeof record.insideForm === "boolean" &&
    typeof record.hasDownloadAttribute === "boolean" &&
    typeof record.opensInNewTab === "boolean"
  );
}

export async function collectNavLinks({ page, currentUrl, limit }: { page: Page; currentUrl: string; limit: number }): Promise<NavLink[]> {
  const value: unknown = await page.evaluate(NAV_CANDIDATES_SCRIPT).catch(() => []);
  const candidates = Array.isArray(value) ? value.filter(isNavLinkCandidate) : [];
  return selectNavLinks({ candidates, currentUrl, limit });
}

// ---------------------------------------------------------------------------
// Full-page capture
// ---------------------------------------------------------------------------

export type FullPageCapture = (params: { page: Page }) => Promise<Buffer>;

export interface FullPageClipParams {
  contentWidth: number;
  contentHeight: number;
}

/** CSS-pixel capture box plus the raster scale that keeps the stored PNG small. */
export interface FullPageClip {
  width: number;
  height: number;
  scale: number;
}

/** Height is capped at 6000 CSS px and the width downscaled to at most 1200 px, preserving aspect ratio. */
export function fullPageClip({ contentWidth, contentHeight }: FullPageClipParams): FullPageClip {
  const width = Math.max(1, Math.round(contentWidth));
  const height = Math.min(Math.max(1, Math.round(contentHeight)), FULL_PAGE_MAX_HEIGHT_CSS_PX);
  const scale = Math.min(1, FULL_PAGE_MAX_WIDTH_PX / width);
  return { width, height, scale: Math.max(0.01, Math.round(scale * 10_000) / 10_000) };
}

interface SizeLike {
  width: number;
  height: number;
}

function isSizeLike(value: unknown): value is SizeLike {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.width === "number" && typeof record.height === "number";
}

function contentSizeOf({ metrics }: { metrics: unknown }): SizeLike {
  if (typeof metrics === "object" && metrics !== null) {
    const record = metrics as Record<string, unknown>;
    if (isSizeLike(record.cssContentSize)) {
      return record.cssContentSize;
    }
    if (isSizeLike(record.contentSize)) {
      return record.contentSize;
    }
  }
  throw new Error("the page reported no content size");
}

async function withCaptureDeadline<Value>({ promise }: { promise: Promise<Value> }): Promise<Value> {
  let timer: NodeJS.Timeout | null = null;
  const deadline = new Promise<Value>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`full-page capture exceeded ${FULL_PAGE_TIMEOUT_MS} ms`)), FULL_PAGE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * One full-page PNG of the loaded page. Playwright's `screenshot({ fullPage: true })` can neither cap the
 * height nor downscale, so the capture runs through CDP with an explicit clip (and `captureBeyondViewport`)
 * covering at most 6000 CSS px of the document, at a scale that keeps the stored image at most 1200 px wide.
 */
export const captureFullPagePng: FullPageCapture = ({ page }) =>
  withCaptureDeadline({
    promise: (async (): Promise<Buffer> => {
      const cdp = await page.context().newCDPSession(page);
      try {
        const metrics: unknown = await cdp.send("Page.getLayoutMetrics");
        const size = contentSizeOf({ metrics });
        const clip = fullPageClip({ contentWidth: size.width, contentHeight: size.height });
        const shot: unknown = await cdp.send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: clip.width, height: clip.height, scale: clip.scale },
        });
        if (typeof shot !== "object" || shot === null || !("data" in shot) || typeof shot.data !== "string") {
          throw new Error("the browser returned no PNG data");
        }
        return Buffer.from(shot.data, "base64");
      } finally {
        await cdp.detach().catch(() => undefined);
      }
    })(),
  });

export interface FullPageEvidenceParams {
  page: Page;
  paths: RunPaths;
  identity: StepIdentity;
  stepIndex: number;
  /** Test seam; production uses `captureFullPagePng`. */
  capture?: FullPageCapture;
}

function describeCaptureError({ error }: { error: unknown }): string {
  const message = error instanceof Error ? (error.message.split("\n")[0] ?? error.name) : String(error);
  return message.length > MAX_REASON_CHARS ? `${message.slice(0, MAX_REASON_CHARS)}...` : message;
}

/**
 * The run's single full-page capture, written next to the step screenshots with the same naming rules. A
 * failure is recorded on the step and never changes the auto-check's verdict.
 */
export async function captureFullPageEvidence({ page, paths, identity, stepIndex, capture = captureFullPagePng }: FullPageEvidenceParams): Promise<StepExtraEvidence> {
  const resolved = resolveScreenshotLocation({
    paths,
    scenarioKey: identity.scenarioKey,
    purpose: identity.purpose,
    attemptId: identity.attemptId,
    stepIndex,
    bugId: identity.bugId,
  });
  if (!resolved.ok) {
    return { fullPageScreenshot: { status: "failed", reason: resolved.reason } };
  }
  const location = { ...resolved.location, baseName: `${resolved.location.baseName}-fullpage` };
  try {
    const data = await capture({ page });
    const path = await writeScreenshotExclusive({ location, data });
    return { fullPageScreenshot: { status: "captured", path } };
  } catch (error) {
    return { fullPageScreenshot: { status: "failed", reason: describeCaptureError({ error }) } };
  }
}

// ---------------------------------------------------------------------------
// Evidence collection
// ---------------------------------------------------------------------------

interface DocumentStatusListener {
  status(): number | null;
  stop(): void;
}

/** Installed before the open, so the final main-frame navigation response is seen even when `goto` is hidden. */
function captureDocumentStatus({ page }: { page: Page }): DocumentStatusListener {
  let seen: number | null = null;
  const mainFrame = page.mainFrame();
  const onResponse = (response: Response): void => {
    if (!response.request().isNavigationRequest() || response.frame() !== mainFrame) {
      return;
    }
    seen = response.status();
  };
  page.on("response", onResponse);
  return { status: () => seen, stop: () => page.off("response", onResponse) };
}

const NAVIGATION_STATUS_SCRIPT = `(() => { const entry = performance.getEntriesByType("navigation")[0]; return entry && typeof entry.responseStatus === "number" && entry.responseStatus > 0 ? entry.responseStatus : null; })()`;

async function navigationResponseStatus({ page }: { page: Page }): Promise<number | null> {
  const value: unknown = await page.evaluate(NAVIGATION_STATUS_SCRIPT).catch(() => null);
  return typeof value === "number" ? value : null;
}

const HREF_SCRIPT = `(() => Array.from(document.querySelectorAll("a[href]"), (anchor) => anchor.href).slice(0, 500))()`;

async function collectHrefs({ page }: { page: Page }): Promise<string[]> {
  const value: unknown = await page.evaluate(HREF_SCRIPT);
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : [];
}

const IMAGE_STATE_SCRIPT = `(() => Array.from(document.images, (image) => ({ src: image.currentSrc || image.src, complete: image.complete, naturalWidth: image.naturalWidth })).slice(0, ${MAX_IMAGES}))()`;

function isImageState(value: unknown): value is AutoCheckImageState {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.src === "string" && typeof record.complete === "boolean" && typeof record.naturalWidth === "number";
}

async function collectImages({ page }: { page: Page }): Promise<AutoCheckImageState[]> {
  const value: unknown = await page.evaluate(IMAGE_STATE_SCRIPT);
  return Array.isArray(value) ? value.filter(isImageState) : [];
}

function expectedInjectionIds({ events }: { events: ConditionEvent[] }): string[] {
  return events.filter((event) => event.origin === "expected-injection" && event.firedAt !== null).map((event) => event.id);
}

function unshapedPageEventIds({ events }: { events: ConditionEvent[] }): string[] {
  return events.filter((event) => event.condition === "unshaped-page").map((event) => event.id);
}

function blocked({ execution, reason }: { execution: PlanExecution; reason: string }): AutoCheckOutcome {
  return {
    executionKey: execution.executionKey,
    status: "BLOCKED",
    observed: `BLOCKED: ${reason}`,
    firedConditionIds: [],
    blockedReason: reason,
    unshapedPageEventIds: [],
  };
}

type CommonStepParams = Omit<ExecuteStepParams, "action" | "extraEvidence">;

/**
 * Clicks the chosen navigation link as a logged step, then verifies the document it landed on: a status of 400
 * or more and fresh uncaught product errors become reasons for the auto-check to fail.
 */
async function clickNavigationLink({
  common,
  executor,
  session,
  link,
}: {
  common: CommonStepParams;
  executor: StepExecutor;
  session: ExecutionSession;
  link: NavLink;
}): Promise<AutoCheckNavigation> {
  const path = openPathFor({ url: link.href });
  const documentStatus = captureDocumentStatus({ page: session.page });
  let entryErrors: ObservedError[] = [];
  let clickError: string | null = null;
  try {
    const result = await executor.execute({
      ...common,
      action: { kind: "click", target: { by: "selector", value: link.selector }, instruction: AUTO_CHECK_INSTRUCTIONS.click({ text: link.text }) },
    });
    entryErrors = result.entry.errors;
    clickError = result.entry.errorText;
  } finally {
    documentStatus.stop();
  }
  const status = documentStatus.status() ?? (await navigationResponseStatus({ page: session.page }));
  return { path, status, errors: entryErrors, error: clickError };
}

/**
 * Open the auto-check URL through the step executor, interact visibly and safely (three scrolls, hovers over
 * the navigation, one same-origin navigation click), run the passive checks and finish with a "Check page"
 * snapshot that carries one full-page capture. At most nine steps: open + 3 scrolls + 3 hovers + click +
 * snapshot. Thrown errors are infrastructure, never product findings.
 */
export async function runAutoCheck(params: RunAutoCheckParams): Promise<AutoCheckOutcome> {
  const { execution, session, executor, run, identity, actionTimeoutMs, fullPageCapture } = params;
  const autoCheck = execution.autoCheck;
  if (autoCheck === undefined) {
    return blocked({ execution, reason: "auto-check requires execution.autoCheck.url" });
  }
  const common: CommonStepParams = {
    session,
    paths: run.paths,
    identity,
    caller: { modelLabel: null, usage: { ...NO_USAGE } },
    actionTimeoutMs,
    canonicalBaseUrl: run.config.appUrl,
    settle: "full",
  };
  try {
    const path = openPathFor({ url: autoCheck.url });
    const documentStatus = captureDocumentStatus({ page: session.page });
    const openAction: ScenarioAction = { kind: "open", path, instruction: AUTO_CHECK_INSTRUCTIONS.open({ path }) };
    let openEntry: StepLogEntry;
    try {
      openEntry = (await executor.execute({ ...common, action: openAction })).entry;
    } finally {
      documentStatus.stop();
    }
    const status = documentStatus.status() ?? (await navigationResponseStatus({ page: session.page }));

    const loadedUrl = session.page.url();
    const navLinks = await collectNavLinks({ page: session.page, currentUrl: loadedUrl, limit: MAX_HOVER_LINKS });
    const clickLink = navLinks[0] ?? null;

    const geometry = await runGeometryChecks({ page: session.page });
    const images = await collectImages({ page: session.page });
    const hrefs = await collectHrefs({ page: session.page });
    const linkTargets = collectSameOriginLinks({ hrefs, currentUrl: loadedUrl, limit: MAX_CHECKED_LINKS }).filter(
      // The clicked link is verified by its own navigation; never report it twice.
      (url) => url !== clickLink?.href,
    );
    // Link checks start now and are awaited after the visible steps, so the user never watches a still page.
    const linkChecks = linkTargets.map((url) =>
      run.linkChecker.check(url).catch((error: unknown): AutoCheckLinkResult => ({
        url,
        status: null,
        error: error instanceof Error ? error.message : String(error),
      })),
    );

    for (const percent of SCROLL_PERCENTS) {
      const scrollAction: ScenarioAction = { kind: "scroll", percent, instruction: AUTO_CHECK_INSTRUCTIONS.scroll };
      await executor.execute({ ...common, action: scrollAction });
    }
    for (const link of navLinks) {
      const hoverAction: ScenarioAction = {
        kind: "hover",
        target: { by: "selector", value: link.selector },
        instruction: AUTO_CHECK_INSTRUCTIONS.hover({ text: link.text }),
      };
      await executor.execute({ ...common, action: hoverAction });
    }
    const navigation = clickLink === null ? undefined : await clickNavigationLink({ common, executor, session, link: clickLink });

    const snapshotAction: ScenarioAction = { kind: "snapshot", instruction: AUTO_CHECK_INSTRUCTIONS.snapshot };
    await executor.execute({
      ...common,
      action: snapshotAction,
      extraEvidence: ({ stepIndex }: ExtraEvidenceParams) =>
        captureFullPageEvidence({
          page: session.page,
          paths: run.paths,
          identity,
          stepIndex,
          ...(fullPageCapture === undefined ? {} : { capture: fullPageCapture }),
        }),
    });

    const summary = summarizeAutoChecks({
      evidence: {
        path,
        status,
        errors: openEntry.errors,
        issues: geometry.issues,
        images,
        links: await Promise.all(linkChecks),
        ...(navigation === undefined ? {} : { navigation }),
      },
    });
    const events = session.conditionEvents();
    return {
      executionKey: execution.executionKey,
      status: summary.status,
      observed: summary.observed,
      firedConditionIds: expectedInjectionIds({ events }),
      blockedReason: null,
      unshapedPageEventIds: unshapedPageEventIds({ events }),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return blocked({ execution, reason: `infrastructure error: ${reason ?? "unknown"}` });
  }
}
