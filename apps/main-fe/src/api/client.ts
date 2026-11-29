import {
  LocalPlanDecisionResponseSchema,
  LocalRunCapabilitySchema,
  LocalRunErrorSchema,
  LocalStartRunAcceptedSchema,
  RunDetailSchema,
  RunEventSchema,
  RunListItemSchema,
  RunListSchema,
} from "@sentra/contracts";
import type {
  LocalPlanDecisionRequest,
  LocalPlanDecisionResponse,
  LocalRunCapability,
  LocalStartRunAccepted,
  RunDetail,
  RunEvent,
  RunList,
  RunListItem,
} from "@sentra/contracts";

/** A hosted dashboard page: `/r/<cloudRunId>`, the same id rule as `CloudRunIdSchema`. */
const CLOUD_RUN_PAGE_PATTERN = /^\/r\/(c[0-9a-f]{24})\/?$/;

/**
 * Vite proxies `/api` to apps/api and strips it. On a hosted run page the dashboard is served by
 * Sentra Cloud and reads that one cloud run's API, mounted at `/api/c/<cloudRunId>`.
 */
export const API_BASE = apiBaseFor({ pathname: window.location.pathname });

/** True on a hosted run page (`/r/<cloudRunId>`), false for the local dashboard. */
export const IS_HOSTED_RUN_PAGE = CLOUD_RUN_PAGE_PATTERN.test(window.location.pathname);

interface ApiBaseParams {
  pathname: string;
}

function apiBaseFor({ pathname }: ApiBaseParams): string {
  const match = CLOUD_RUN_PAGE_PATTERN.exec(pathname);
  const cloudRunId = match?.[1];
  return cloudRunId === undefined ? "/api" : `/api/c/${cloudRunId}`;
}

/** The part of a contract schema this module uses. Every schema in `@sentra/contracts` satisfies it. */
interface Parser<T> {
  safeParse: (input: unknown) => { success: true; data: T } | { success: false; error: { message: string } };
}

/** The API answered but not with the contract, or did not answer at all. Never thrown: callers branch on `kind`. */
export type ApiResult<T> =
  | { kind: "ok"; data: T }
  | { kind: "unreachable"; reason: string }
  | { kind: "invalid"; message: string };

interface FetchParsedParams<T> {
  path: string;
  schema: Parser<T>;
}

async function fetchParsed<T>({ path, schema }: FetchParsedParams<T>): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, { headers: { accept: "application/json" } });
  } catch (error) {
    return { kind: "unreachable", reason: error instanceof Error ? error.message : "network error" };
  }
  // A dev proxy with no upstream answers 5xx; a static host without the proxy answers index.html
  // or a JSON 404 (Vercel). Both mean "no API" so the dashboard can fall back to simulation.
  if (response.status >= 500 || response.status === 404) {
    return { kind: "unreachable", reason: `HTTP ${response.status}` };
  }
  if (!(response.headers.get("content-type") ?? "").includes("json")) {
    return { kind: "unreachable", reason: "no JSON API behind /api" };
  }
  if (!response.ok) return { kind: "invalid", message: `HTTP ${response.status} for ${path}` };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: "invalid", message: `Response for ${path} is not JSON` };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) return { kind: "invalid", message: `Response for ${path} does not match the contract: ${parsed.error.message}` };
  return { kind: "ok", data: parsed.data };
}

export function fetchRunList(): Promise<ApiResult<RunList>> {
  return fetchParsed({ path: "/runs", schema: RunListSchema });
}

export function fetchRunDetail(runId: string): Promise<ApiResult<RunDetail>> {
  return fetchParsed({ path: `/runs/${encodeURIComponent(runId)}`, schema: RunDetailSchema });
}

/** Loopback dashboards only: hosted dashboards have no `/local` API, so this comes back unreachable there. */
export function fetchLocalRunCapability(): Promise<ApiResult<LocalRunCapability>> {
  return fetchParsed({ path: "/local/capability", schema: LocalRunCapabilitySchema });
}

export interface StartLocalRunParams {
  url: string;
  ownershipConfirmed: boolean;
}

/** Starts a report-only run of one URL. The local API enforces ownership, bot walls and the slot cap. */
export async function startLocalRun({ url, ownershipConfirmed }: StartLocalRunParams): Promise<ApiResult<LocalStartRunAccepted>> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/local/run`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ url, ownershipConfirmed }),
    });
  } catch (error) {
    return { kind: "unreachable", reason: error instanceof Error ? error.message : "network error" };
  }
  // A missing endpoint means "no local API" (Vite dev, hosted). A 502 from the endpoint is a real
  // answer ("cannot reach the target"), so its JSON message must reach the form.
  if (response.status === 404) return { kind: "unreachable", reason: `HTTP ${response.status}` };
  if (!(response.headers.get("content-type") ?? "").includes("json")) {
    return { kind: "unreachable", reason: "no JSON API behind /api" };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: "invalid", message: "Response for /local/run is not JSON" };
  }
  if (!response.ok) {
    const parsedError = LocalRunErrorSchema.safeParse(body);
    return { kind: "invalid", message: parsedError.success ? parsedError.data.error : `HTTP ${response.status}` };
  }
  const parsed = LocalStartRunAcceptedSchema.safeParse(body);
  if (!parsed.success) {
    return { kind: "invalid", message: `Response for /local/run does not match the contract: ${parsed.error.message}` };
  }
  return { kind: "ok", data: parsed.data };
}

export interface DecideLocalPlanParams {
  runId: string;
  decision: "approve" | "cancel";
  /** Pathnames to keep; omitted keeps every page. */
  pages?: string[];
  /** Profile ids to keep; omitted keeps every profile. */
  profileIds?: string[];
}

/**
 * The dashboard's decision on the auto-check plan preview. Loopback dashboards only: hosted pages never
 * reach this endpoint, and a 404 means no local stack is serving the dashboard.
 */
export async function decideLocalPlan({ runId, decision, pages, profileIds }: DecideLocalPlanParams): Promise<ApiResult<LocalPlanDecisionResponse>> {
  const request: LocalPlanDecisionRequest = {
    runId,
    decision,
    ...(pages === undefined ? {} : { pages }),
    ...(profileIds === undefined ? {} : { profileIds }),
  };
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/local/plan`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(request),
    });
  } catch (error) {
    return { kind: "unreachable", reason: error instanceof Error ? error.message : "network error" };
  }
  if (response.status === 404) return { kind: "unreachable", reason: `HTTP ${response.status}` };
  if (!(response.headers.get("content-type") ?? "").includes("json")) {
    return { kind: "unreachable", reason: "no JSON API behind /api" };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: "invalid", message: "Response for /local/plan is not JSON" };
  }
  if (!response.ok) {
    const parsedError = LocalRunErrorSchema.safeParse(body);
    return { kind: "invalid", message: parsedError.success ? parsedError.data.error : `HTTP ${response.status}` };
  }
  const parsed = LocalPlanDecisionResponseSchema.safeParse(body);
  if (!parsed.success) {
    return { kind: "invalid", message: `Response for /local/plan does not match the contract: ${parsed.error.message}` };
  }
  return { kind: "ok", data: parsed.data };
}

export function runEventsUrl(runId: string): string {
  return `${API_BASE}/runs/${encodeURIComponent(runId)}/events`;
}

export interface RunFileUrlParams {
  runId: string;
  /** Path relative to the run folder. */
  relativePath: string;
}

export function runFileUrl({ runId, relativePath }: RunFileUrlParams): string {
  const encoded = relativePath.split("/").map(encodeURIComponent).join("/");
  return `${API_BASE}/runs/${encodeURIComponent(runId)}/files/${encoded}`;
}

export interface RunEventHandlers {
  onStep: (event: RunEvent) => void;
  onRunChanged: (item: RunListItem) => void;
  /** A payload failed its schema. The stream stays open. */
  onInvalid: (message: string) => void;
}

/** Subscribes to `GET /runs/:id/events`. The browser reconnects with Last-Event-ID; callers dedupe by `seq`. */
export function subscribeRunEvents({ runId, handlers }: { runId: string; handlers: RunEventHandlers }): () => void {
  const source = new EventSource(runEventsUrl(runId));
  source.onmessage = (message: MessageEvent<string>) => {
    const parsed = parseJson({ text: message.data, schema: RunEventSchema });
    if (parsed.kind === "ok") handlers.onStep(parsed.data);
    else handlers.onInvalid(parsed.message);
  };
  source.addEventListener("run", (message) => {
    const parsed = parseJson({ text: (message as MessageEvent<string>).data, schema: RunListItemSchema });
    if (parsed.kind === "ok") handlers.onRunChanged(parsed.data);
    else handlers.onInvalid(parsed.message);
  });
  return () => source.close();
}

type ParseResult<T> = { kind: "ok"; data: T } | { kind: "invalid"; message: string };

function parseJson<T>({ text, schema }: { text: string; schema: Parser<T> }): ParseResult<T> {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: "invalid", message: "Event payload is not JSON" };
  }
  const parsed = schema.safeParse(body);
  return parsed.success ? { kind: "ok", data: parsed.data } : { kind: "invalid", message: `Event payload does not match the contract: ${parsed.error.message}` };
}
