import type { APIRequestContext } from "playwright";

/**
 * Run-scoped link checker for read-only auto-checks. Each same-origin URL is requested at most once per run,
 * however many pages link to it, so a 40-page crawl of one site costs one request per distinct link.
 *
 * Safety: callers pass same-origin URLs only (the auto-check collects them with `collectSameOriginLinks`), the
 * requests are `HEAD`/`GET`, time out after 3 s and are capped at 6 in flight. A `GET` is only used when the
 * server rejects `HEAD` with 405 or 501, because some servers do not implement HEAD.
 */

export interface AutoCheckLinkResult {
  url: string;
  /** Null when the request threw; `error` then carries the message. */
  status: number | null;
  error: string | null;
}

export interface LinkChecker {
  /** Memoized per URL: the second and later checks of one URL reuse the first request's result. */
  check(url: string): Promise<AutoCheckLinkResult>;
}

export interface CreateLinkCheckerParams {
  /**
   * The run's request context. A promise is accepted so the checker can be created lazily while the context
   * is still being opened; it is awaited on the first check and reused for the whole run.
   */
  request: APIRequestContext | Promise<APIRequestContext>;
}

export const LINK_CHECK_TIMEOUT_MS = 3_000;
export const MAX_CONCURRENT_LINK_CHECKS = 6;
/** Servers that do not implement `HEAD` answer one of these; only then is `GET` tried. */
const HEAD_NOT_SUPPORTED: ReadonlySet<number> = new Set([405, 501]);
const MAX_ERROR_CHARS = 200;
const MAX_REDIRECTS = 5;

function messageOf({ error }: { error: unknown }): string {
  const message = error instanceof Error ? (error.message.split("\n")[0] ?? error.name) : String(error);
  return message.length > MAX_ERROR_CHARS ? `${message.slice(0, MAX_ERROR_CHARS)}...` : message;
}

async function requestOnce({
  request,
  url,
  method,
}: {
  request: APIRequestContext;
  url: string;
  method: "HEAD" | "GET";
}): Promise<number> {
  const response = await request.fetch(url, {
    method,
    timeout: LINK_CHECK_TIMEOUT_MS,
    failOnStatusCode: false,
    maxRedirects: MAX_REDIRECTS,
  });
  const status = response.status();
  // The body is never evidence here; disposing keeps a GET fallback from buffering a whole page.
  await response.dispose().catch(() => undefined);
  return status;
}

async function fetchLinkStatus({ request, url }: { request: APIRequestContext; url: string }): Promise<AutoCheckLinkResult> {
  try {
    const headStatus = await requestOnce({ request, url, method: "HEAD" });
    if (!HEAD_NOT_SUPPORTED.has(headStatus)) {
      return { url, status: headStatus, error: null };
    }
    return { url, status: await requestOnce({ request, url, method: "GET" }), error: null };
  } catch (error) {
    return { url, status: null, error: messageOf({ error }) };
  }
}

export function createLinkChecker({ request }: CreateLinkCheckerParams): LinkChecker {
  const results = new Map<string, Promise<AutoCheckLinkResult>>();
  const waiting: Array<() => void> = [];
  let inFlight = 0;

  const acquire = async (): Promise<void> => {
    if (inFlight < MAX_CONCURRENT_LINK_CHECKS) {
      inFlight += 1;
      return;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
  };

  const release = (): void => {
    const next = waiting.shift();
    if (next !== undefined) {
      // Hand the slot straight over: the counter stays where it is.
      next();
      return;
    }
    inFlight -= 1;
  };

  return {
    check(url: string): Promise<AutoCheckLinkResult> {
      const memoized = results.get(url);
      if (memoized !== undefined) {
        return memoized;
      }
      const pending = (async (): Promise<AutoCheckLinkResult> => {
        await acquire();
        try {
          // A context that cannot be opened is a failed link check, never a thrown one.
          return await fetchLinkStatus({ request: await request, url });
        } catch (error) {
          return { url, status: null, error: messageOf({ error }) };
        } finally {
          release();
        }
      })();
      results.set(url, pending);
      return pending;
    },
  };
}
