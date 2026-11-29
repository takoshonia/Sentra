import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LocalPlanDecisionResponseSchema, LocalRunErrorSchema, PlanPreviewSchema } from "@sentra/contracts";
import type { PlanPreview, RunnerResponse } from "@sentra/contracts";
import { createLocalPlanController } from "./local-run.controller";
import type { PlanDecideProxy, PlanDecideProxyParams } from "./local-run.controller";

/**
 * `POST /plan` is the dashboard's approval of a plan preview. The runner is injected: no daemon, no
 * app and no browser, so each case is one decision of the controller.
 */

const RUNNER_PORT = 5199;
const RUN_ID = "local-103000";

function preview({ state }: { state: PlanPreview["state"] }): PlanPreview {
  return PlanPreviewSchema.parse({
    runId: RUN_ID,
    createdAt: "2026-11-29T10:00:00.000Z",
    expiresAt: "2026-11-29T10:00:05.000Z",
    state,
    pages: [
      { page: "/", url: "http://localhost:3000/", executionKeys: ["FN-AUTO-1-DB"] },
      { page: "/pricing", url: "http://localhost:3000/pricing", executionKeys: ["FN-AUTO-2-DB"] },
    ],
    profileIds: ["desktop-baseline", "mobile-layout"],
    checks: 2,
    approvedExecutionKeys: state === "approved" ? ["FN-AUTO-1-DB"] : null,
    decidedAt: state === "waiting" ? null : "2026-11-29T10:00:02.000Z",
  });
}

interface PostPlanParams {
  app: ReturnType<typeof createLocalPlanController>;
  body: unknown;
}

function postPlan({ app, body }: PostPlanParams): Promise<Response> {
  return Promise.resolve(
    app.request("/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function okDecide({ calls }: { calls: PlanDecideProxyParams[] }): PlanDecideProxy {
  const approved = preview({ state: "approved" });
  return async (params) => {
    calls.push(params);
    const response: RunnerResponse = {
      command: "plan decide",
      ok: true,
      result: { preview: approved, keptExecutionKeys: ["FN-AUTO-1-DB"] },
    };
    return response;
  };
}

describe("local plan controller", () => {
  it("forwards the decision, pages and profiles to the runner and returns the preview", async () => {
    const calls: PlanDecideProxyParams[] = [];
    const app = createLocalPlanController({ runnerPort: RUNNER_PORT, decide: okDecide({ calls }) });
    const response = await postPlan({
      app,
      body: { runId: RUN_ID, decision: "approve", pages: ["/", "/pricing"], profileIds: ["desktop-baseline"] },
    });

    assert.equal(response.status, 200);
    assert.deepEqual(LocalPlanDecisionResponseSchema.parse(await response.json()), {
      preview: preview({ state: "approved" }),
      keptExecutionKeys: ["FN-AUTO-1-DB"],
    });
    assert.deepEqual(calls, [
      {
        port: RUNNER_PORT,
        request: {
          command: "plan decide",
          runId: RUN_ID,
          decision: "approve",
          pages: ["/", "/pricing"],
          profileIds: ["desktop-baseline"],
        },
      },
    ]);
  });

  it("omits pages and profiles the dashboard did not send", async () => {
    const calls: PlanDecideProxyParams[] = [];
    const app = createLocalPlanController({ runnerPort: RUNNER_PORT, decide: okDecide({ calls }) });
    const response = await postPlan({ app, body: { runId: RUN_ID, decision: "cancel" } });

    assert.equal(response.status, 200);
    assert.deepEqual(calls[0]?.request, { command: "plan decide", runId: RUN_ID, decision: "cancel" });
  });

  it("rejects an invalid body with 400 and calls no runner", async () => {
    const calls: PlanDecideProxyParams[] = [];
    const app = createLocalPlanController({ runnerPort: RUNNER_PORT, decide: okDecide({ calls }) });

    for (const body of [{ runId: RUN_ID, decision: "maybe" }, { decision: "approve" }, { runId: "", decision: "approve" }]) {
      const response = await postPlan({ app, body });
      assert.equal(response.status, 400);
      assert.equal(
        LocalRunErrorSchema.parse(await response.json()).error,
        "Send runId, decision approve or cancel, and optional pages and profileIds.",
      );
    }
    assert.deepEqual(calls, []);
  });

  it("maps a refused decision to 409 with the runner's message", async () => {
    const app = createLocalPlanController({
      runnerPort: RUNNER_PORT,
      decide: async () => ({
        command: "plan decide",
        ok: false,
        error: { code: "invalid-decision", message: "pages must belong to the preview" },
      }),
    });
    const response = await postPlan({ app, body: { runId: RUN_ID, decision: "approve", pages: ["/nope"] } });

    assert.equal(response.status, 409);
    assert.equal(LocalRunErrorSchema.parse(await response.json()).error, "pages must belong to the preview");
  });
});
