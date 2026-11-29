import { randomUUID } from "node:crypto";
import type { BrowserProfile, TargetMode } from "@sentra/contracts";
import type { StepExecutor } from "../browser/execute-step";
import type { SessionManager } from "../browser/session-manager";
import type { ActiveRunView } from "../run/run-manager";

export interface CrawlPage { url: string; depth: number }
export interface CrawlResult {
  pages: CrawlPage[];
  pagesVisited: number;
  truncated: boolean;
  gaps: string[];
}
export interface CrawlLimits { maxPages: number; maxDepth: number }
export interface CrawlWorkerParams { targetMode: TargetMode; effectiveSlots: number }
export interface CrawlParams {
  run: ActiveRunView;
  sessions: SessionManager;
  executor: StepExecutor;
  profile: BrowserProfile;
  /** Parallel page workers; the caller raises the scheduler and pool to this count first. */
  workers?: number;
  /** The caller's page cap; the target's own limit still wins when it is lower. */
  maxPages?: number | undefined;
}
interface QueueEntry extends CrawlPage { kind: "page" | "sitemap" }
interface DocumentLinks { links: string[]; sitemapUrls: string[]; sitemapIndexes: string[]; sitemap: boolean; clipped: boolean }
interface VisitParams { item: QueueEntry; pageNumber: number }
export interface CanonicalCrawlUrlParams { href: string; baseUrl: string; origin: string }
const DOWNLOAD = /\.(?:pdf|zip|gz|tar|7z|rar|exe|dmg|pkg|iso|csv|tsv|xlsx?|docx?|pptx?|png|jpe?g|gif|webp|svg|ico|mp[34]|webm|woff2?|ttf)(?:$|\/)/i;
const MAX_LINKS_PER_DOCUMENT = 1000;
const MAX_QUEUE = 5000;
/** Public crawling is capped here; local runs use the full crawl budget. */
export const PUBLIC_CRAWL_WORKERS = 4;
class MapEvidenceError extends Error {}

/** A public site is not the developer's disposable fixture: fewer pages, shallower, never beyond depth 2. */
export function crawlLimitsFor(targetMode: TargetMode): CrawlLimits {
  return targetMode === "public" ? { maxPages: 20, maxDepth: 2 } : { maxPages: 50, maxDepth: 3 };
}

export interface CrawlLimitsWithParams {
  limits: CrawlLimits;
  /** A caller's own page cap; never raises the target's limit. */
  maxPages?: number | undefined;
}

/** The target's limits, tightened by a requested page cap. */
export function crawlLimitsWith({ limits, maxPages }: CrawlLimitsWithParams): CrawlLimits {
  if (maxPages === undefined) return limits;
  return { ...limits, maxPages: Math.max(1, Math.min(limits.maxPages, Math.floor(maxPages))) };
}

/** Public crawling always runs 4 workers; a local run never exceeds its effective slots or 4. */
export function crawlWorkersFor({ targetMode, effectiveSlots }: CrawlWorkerParams): number {
  if (targetMode === "public") return PUBLIC_CRAWL_WORKERS;
  return Math.max(1, Math.min(PUBLIC_CRAWL_WORKERS, Math.floor(effectiveSlots)));
}

/** Used for crawling and coverage: fragments do not identify another loaded page. */
export function canonicalCrawlUrl({ href, baseUrl, origin }: CanonicalCrawlUrlParams): string | null {
  try {
    const url = new URL(href, baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== origin || url.username !== "" || url.password !== "") return null;
    url.hash = "";
    return url.href;
  } catch { return null; }
}

/** Navigation/evidence is exclusively through P4. DOM inspection here is passive, never an action. */
export async function crawlApp({ run, sessions, executor, profile, workers, maxPages }: CrawlParams): Promise<CrawlResult> {
  const limits = crawlLimitsWith({ limits: crawlLimitsFor(run.config.targetMode), maxPages: maxPages ?? run.config.maxPages });
  const workerCount = Math.max(1, Math.floor(workers ?? crawlWorkersFor({ targetMode: run.config.targetMode, effectiveSlots: run.scheduler.stats().effectiveSlots })));
  const origin = new URL(run.config.appUrl).origin;
  const startUrl = canonicalCrawlUrl({ href: run.config.appUrl, baseUrl: run.config.appUrl, origin });
  if (startUrl === null) throw new Error("Map requires a same-origin HTTP(S) app URL without credentials");
  const queue: QueueEntry[] = [{ url: startUrl, depth: 0, kind: "page" }, { url: new URL("/sitemap.xml", origin).href, depth: 0, kind: "sitemap" }];
  const scheduled = new Set(queue.map((entry) => entry.url));
  const pages = new Map<string, CrawlPage>();
  const gaps = new Set<string>([
    `Sitemap document loads count toward the ${limits.maxPages}-load crawl cap; mapping visits never count as initial-test coverage`,
    "Off-origin/non-HTTP links, fragment-only duplicates, download attributes and known download extensions are excluded; sitemap edges consume crawl depth",
  ]);
  let pagesVisited = 0;
  /** Queue entries handed to a worker, so parallel workers can never pass the page cap together. */
  let reserved = 0;
  let truncated = false;
  let cursor = 0;
  let stopping = false;
  const halt = ({ gap }: { gap: string }): void => {
    truncated = true;
    stopping = true;
    gaps.add(gap);
  };
  const enqueue = (entry: QueueEntry): void => {
    if (scheduled.has(entry.url)) return;
    if (DOWNLOAD.test(new URL(entry.url).pathname)) {
      gaps.add(`Skipped download candidate: ${entry.url}`);
      return;
    }
    if (entry.depth > limits.maxDepth) {
      truncated = true;
      gaps.add(`Depth cap ${limits.maxDepth}: unvisited ${entry.url}`);
      return;
    }
    if (queue.length >= MAX_QUEUE) {
      truncated = true;
      gaps.add(`Discovery queue cap ${MAX_QUEUE}: additional URLs omitted`);
      return;
    }
    scheduled.add(entry.url);
    queue.push(entry);
  };

  const visit = async ({ item, pageNumber }: VisitParams): Promise<void> => {
    const lease = await run.scheduler.acquire({ workClass: "general", signal: run.limits.signal, waitTimeoutMs: Math.max(1, run.limits.msUntilExecutionDeadline()) }).catch((error: unknown) => {
      halt({ gap: `Crawl browser slot unavailable: ${error instanceof Error ? error.message : String(error)}` });
      return null;
    });
    if (lease === null) return;
    let sessionId: string | null = null;
    let closePromise: Promise<void> | null = null;
    const closeSession = (): Promise<void> => {
      if (sessionId === null) return Promise.resolve();
      if (closePromise === null) {
        const closingId = sessionId;
        closePromise = sessions.close(closingId).then(() => undefined).finally(() => executor.forget({ sessionId: closingId }));
        // Abort listeners cannot return promises. Cleanup below still awaits the original rejection.
        void closePromise.catch(() => undefined);
      }
      return closePromise;
    };
    const onAbort = (): void => { void closeSession(); };
    run.limits.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const attemptId = `page-${String(pageNumber).padStart(3, "0")}-${randomUUID().slice(0, 8)}`;
      const session = await sessions.open({
        runId: run.config.runId, attemptId, executionKey: null, targetInstance: "dev",
        baseUrl: run.config.appUrl, profile, fixture: { declared: false },
        targetMode: run.config.targetMode, allowWrites: run.config.allowWrites,
      });
      sessionId = session.sessionId;
      if (!run.limits.admitWork().admitted) {
        onAbort();
        halt({ gap: `Crawl stopped before navigation at ${item.url}: run stopped or deadline passed` });
        return;
      }
      pagesVisited++;
      const result = await executor.execute({
        session, paths: run.paths,
        identity: { runId: run.config.runId, agent: "runner", scenarioId: null, executionKey: null, scenarioKey: null, purpose: "map", attemptId, bugId: undefined, targetInstance: "dev", inRepro: false },
        action: { kind: "open", path: item.url, instruction: item.kind === "sitemap" ? "Read same-origin sitemap for route discovery" : "Load same-origin page for route discovery" },
        caller: { modelLabel: null, usage: { inputTokens: null, outputTokens: null, costUsd: null } },
        actionTimeoutMs: Math.max(1, Math.min(run.limits.limits.actionTimeoutMs, run.limits.msUntilExecutionDeadline())),
        canonicalBaseUrl: run.config.appUrl, settle: "full",
      }).catch((error: unknown) => { throw new MapEvidenceError(`Required P4 step evidence failed: ${String(error)}`, { cause: error }); });
      if (!result.entry.navigationSucceeded || result.entry.currentUrl === null || result.entry.errorText !== null) {
        gaps.add(`Unresolved crawl URL ${item.url}: ${result.entry.errorText ?? "navigation did not succeed"}`);
        return;
      }
      const loadedUrl = canonicalCrawlUrl({ href: result.entry.currentUrl, baseUrl: startUrl, origin });
      if (loadedUrl === null) {
        gaps.add(`Navigation did not resolve on configured origin: ${item.url}`);
        return;
      }
      if (!run.limits.admitWork().admitted) {
        halt({ gap: `Crawl stopped after loading ${item.url}; link discovery incomplete` });
        return;
      }
      const documentLinks: DocumentLinks = await session.page.evaluate((limit: number) => {
        const locations = Array.from(document.getElementsByTagNameNS("*", "loc"));
        const sitemap = document.getElementsByTagNameNS("*", "urlset").length > 0 || document.getElementsByTagNameNS("*", "sitemapindex").length > 0;
        const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]:not([download])"));
        return {
          links: anchors.slice(0, limit).map((anchor) => anchor.href),
          sitemapUrls: locations.filter((location) => location.parentElement?.localName === "url").slice(0, limit).map((location) => location.textContent?.trim() ?? ""),
          sitemapIndexes: locations.filter((location) => location.parentElement?.localName === "sitemap").slice(0, limit).map((location) => location.textContent?.trim() ?? ""),
          sitemap, clipped: anchors.length > limit || locations.length > limit,
        };
      }, MAX_LINKS_PER_DOCUMENT);
      if (documentLinks.clipped) {
        truncated = true;
        gaps.add(`Document link cap ${MAX_LINKS_PER_DOCUMENT}: discovery incomplete at ${loadedUrl}`);
      }
      if (item.kind === "sitemap" && !documentLinks.sitemap) {
        gaps.add(`Sitemap absent or unsupported at ${loadedUrl}; only XML urlset/sitemapindex is supported`);
        return;
      }
      if (item.kind === "page" && !documentLinks.sitemap) pages.set(loadedUrl, { url: loadedUrl, depth: item.depth });
      for (const href of [...documentLinks.links, ...documentLinks.sitemapUrls]) {
        const url = canonicalCrawlUrl({ href, baseUrl: loadedUrl, origin });
        if (url !== null) enqueue({ url, depth: item.depth + 1, kind: "page" });
      }
      for (const href of documentLinks.sitemapIndexes) {
        const url = canonicalCrawlUrl({ href, baseUrl: loadedUrl, origin });
        if (url !== null) enqueue({ url, depth: item.depth + 1, kind: "sitemap" });
        else gaps.add("Sitemap contains off-origin or unsupported child sitemap; skipped");
      }
    } catch (error) {
      // A log failure is fatal: do not return a successful map without its required evidence. Stop the other
      // workers from taking new URLs and let in-flight visits close their sessions before it is rethrown.
      if (error instanceof MapEvidenceError) {
        truncated = true;
        stopping = true;
        throw error;
      }
      truncated = true;
      gaps.add(`Unresolved crawl URL ${item.url}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      run.limits.signal.removeEventListener("abort", onAbort);
      try { await closeSession(); }
      finally { lease.release(); }
    }
  };

  // Shared queue, N workers: the crawl is I/O-bound, so parallel contexts cut the wall clock without changing
  // what is discovered. Every counter above is mutated synchronously before the next await.
  const worker = async (): Promise<void> => {
    while (!stopping) {
      const item = queue[cursor];
      if (item === undefined || reserved >= limits.maxPages) return;
      const admission = run.limits.admitWork();
      if (!admission.admitted) {
        halt({ gap: `Crawl stopped: ${admission.reason}` });
        return;
      }
      cursor++;
      reserved++;
      await visit({ item, pageNumber: reserved });
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
  const fatal = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (fatal !== undefined) {
    throw fatal.reason;
  }
  if (cursor < queue.length) {
    truncated = true;
    gaps.add(`Crawl incomplete: ${reserved >= limits.maxPages ? `page cap ${limits.maxPages}` : "stopped"}; ${queue.length - cursor} queued URLs unvisited`);
    for (const item of queue.slice(cursor)) gaps.add(`Unvisited ${item.kind} at depth ${item.depth}: ${item.url}`);
  }
  return { pages: [...pages.values()], pagesVisited, truncated, gaps: [...gaps].sort() };
}
