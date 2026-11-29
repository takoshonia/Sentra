import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { APIRequestContext, APIResponse } from "playwright";
import { MAX_CONCURRENT_LINK_CHECKS, createLinkChecker } from "./link-checker";

interface FetchCall {
  url: string;
  method: string;
}

interface StubRequest {
  request: APIRequestContext;
  calls: FetchCall[];
}

function response({ status }: { status: number }): APIResponse {
  return { status: () => status, dispose: async (): Promise<void> => undefined } as unknown as APIResponse;
}

/** A request context whose `fetch` answers from the given handler and records every call. */
function stubRequest({ handle }: { handle: (call: FetchCall) => Promise<APIResponse> }): StubRequest {
  const calls: FetchCall[] = [];
  const request = {
    fetch: async (url: string, options?: { method?: string }): Promise<APIResponse> => {
      const call = { url, method: options?.method ?? "GET" };
      calls.push(call);
      return handle(call);
    },
  } as unknown as APIRequestContext;
  return { request, calls };
}

describe("createLinkChecker", () => {
  it("requests one URL once however many times it is checked", async () => {
    const { request, calls } = stubRequest({ handle: async () => response({ status: 200 }) });
    const checker = createLinkChecker({ request });
    const first = checker.check("http://localhost:3000/about");
    const second = checker.check("http://localhost:3000/about");
    const [left, right] = await Promise.all([first, second]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "HEAD");
    assert.deepEqual(left, { url: "http://localhost:3000/about", status: 200, error: null });
    assert.deepEqual(right, left);
  });

  it(`keeps at most ${MAX_CONCURRENT_LINK_CHECKS} requests in flight`, async () => {
    let inFlight = 0;
    let peak = 0;
    let releaseAll = (): void => undefined;
    const barrier = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const { request, calls } = stubRequest({
      handle: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await barrier;
        inFlight -= 1;
        return response({ status: 200 });
      },
    });
    const checker = createLinkChecker({ request });
    const pending = Array.from({ length: 12 }, (_unused, index) => checker.check(`http://localhost:3000/link-${String(index)}`));
    await new Promise((done) => setTimeout(done, 20));
    assert.equal(inFlight, MAX_CONCURRENT_LINK_CHECKS);
    assert.equal(calls.length, MAX_CONCURRENT_LINK_CHECKS);
    releaseAll();
    const results = await Promise.all(pending);
    assert.equal(results.length, 12);
    assert.equal(peak, MAX_CONCURRENT_LINK_CHECKS);
    assert.ok(results.every((result) => result.status === 200));
  });

  it("turns a timeout into a failed result instead of rejecting", async () => {
    const { request } = stubRequest({
      handle: async () => {
        throw new Error("apiRequestContext.fetch: Timeout 3000ms exceeded.");
      },
    });
    const checker = createLinkChecker({ request });
    const result = await checker.check("http://localhost:3000/slow");
    assert.equal(result.status, null);
    assert.equal(result.error, "apiRequestContext.fetch: Timeout 3000ms exceeded.");
  });

  it("falls back to GET only when HEAD answers 405 or 501", async () => {
    for (const headStatus of [405, 501]) {
      const { request, calls } = stubRequest({
        handle: async ({ method }) => response({ status: method === "HEAD" ? headStatus : 200 }),
      });
      const checker = createLinkChecker({ request });
      const result = await checker.check("http://localhost:3000/head-unsupported");
      assert.deepEqual(calls.map((call) => call.method), ["HEAD", "GET"]);
      assert.equal(result.status, 200);
      assert.equal(result.error, null);
    }
    const { request, calls } = stubRequest({ handle: async () => response({ status: 500 }) });
    const checker = createLinkChecker({ request });
    const result = await checker.check("http://localhost:3000/broken");
    assert.deepEqual(calls.map((call) => call.method), ["HEAD"]);
    assert.equal(result.status, 500);
  });
});
