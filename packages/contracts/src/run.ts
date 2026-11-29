import * as z from "zod";
import type { RunInput } from "./index.js";

/**
 * Run contracts (`/sentra`). Every shape that crosses a boundary in a run:
 * runner <-> CLI, runner <-> run folder files, skill <-> files.
 *
 * Fields marked `// P0-dependent` wait for `docs/sentra-run/teams/team-a/p0-findings.md`.
 * Nullable fields (tokens, cost, URLs, screenshots) are never defaulted: null means "not recorded".
 */

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

const IdSchema = z.string().min(1);
const HashSchema = z.string().min(1);
const TimestampSchema = z.iso.datetime();
const NonNegativeIntSchema = z.number().int().nonnegative();
const PositiveIntSchema = z.number().int().positive();
const PortSchema = z.number().int().min(1).max(65535);

export const EngineSchema = z.enum(["chromium", "webkit", "firefox"]);
export type Engine = z.infer<typeof EngineSchema>;

export const AgentSchema = z.enum(["functional", "chaos", "visual"]);
export type Agent = z.infer<typeof AgentSchema>;

/** Agent recorded on a step. `runner` covers map crawl, calibration and repro/verify harness steps. */
export const StepAgentSchema = z.enum(["functional", "chaos", "visual", "runner"]);
export type StepAgent = z.infer<typeof StepAgentSchema>;

export const SeveritySchema = z.enum(["critical", "high", "medium", "low"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const FindingStatusSchema = z.enum(["PASS", "FAIL", "SKIPPED", "BLOCKED"]);
export type FindingStatus = z.infer<typeof FindingStatusSchema>;

export const ReproTargetSchema = z.enum(["dev", "worktree-before", "worktree-after"]);
export type ReproTarget = z.infer<typeof ReproTargetSchema>;

export const StepPurposeSchema = z.enum(["map", "test", "triage", "repro", "verify", "calibration"]);
export type StepPurpose = z.infer<typeof StepPurposeSchema>;

export const ViewportSchema = z.object({
  width: PositiveIntSchema,
  height: PositiveIntSchema,
});
export type Viewport = z.infer<typeof ViewportSchema>;

export const PointSchema = z.object({
  x: z.number().nonnegative(),
  y: z.number().nonnegative(),
});
export type Point = z.infer<typeof PointSchema>;

/** Same-origin relative request path. Absolute URLs, protocol-relative paths and wildcards are rejected. */
export const RelativePathSchema = z
  .string()
  .refine(
    (value) =>
      value.startsWith("/") && !value.startsWith("//") && !value.includes("://") && !value.includes("*"),
    { message: "relative path must start with a single '/', carry no origin and no wildcard" },
  );
export type RelativePath = z.infer<typeof RelativePathSchema>;

/** Repository-relative file path (no absolute path, no parent traversal). */
export const RepoRelativePathSchema = z
  .string()
  .min(1)
  .refine((value) => !value.startsWith("/") && !value.split("/").includes(".."), {
    message: "path must be repository-relative",
  });

export const HttpMethodSchema = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]);
export type HttpMethod = z.infer<typeof HttpMethodSchema>;

export const RelativeRequestMatchSchema = z.object({
  method: HttpMethodSchema,
  relativePath: RelativePathSchema,
  occurrence: PositiveIntSchema,
});
export type RelativeRequestMatch = z.infer<typeof RelativeRequestMatchSchema>;

export const ConditionTriggerSchema = z.discriminatedUnion("kind", [
  /**
   * `stepIndex` counts continuously from 0 across setup, then actions, then checks of one execution
   * (matches the runner's step log). Request occurrences count from session open, setup included.
   */
  z.object({ kind: z.literal("after-step"), stepIndex: NonNegativeIntSchema }),
  z.object({ kind: z.literal("request"), match: RelativeRequestMatchSchema }),
  z.object({ kind: z.literal("pending-request"), match: RelativeRequestMatchSchema }),
]);
export type ConditionTrigger = z.infer<typeof ConditionTriggerSchema>;

export const FixtureIdentitySchema = z.object({
  fixtureId: IdSchema,
  stateSeed: IdSchema,
  resetId: IdSchema,
});
export type FixtureIdentity = z.infer<typeof FixtureIdentitySchema>;

// ---------------------------------------------------------------------------
// Browser profile
// ---------------------------------------------------------------------------

export const ProfileRefSchema = z.object({
  id: IdSchema,
  revision: PositiveIntSchema,
  resolvedHash: HashSchema,
});
export type ProfileRef = z.infer<typeof ProfileRefSchema>;

export const ScreenSettingsSchema = z
  .object({
    viewport: ViewportSchema,
    deviceScaleFactor: z.number().positive(),
    touch: z.boolean(),
    input: z.enum(["mouse", "touch"]),
  })
  .refine((screen) => screen.touch === (screen.input === "touch"), {
    message: "touch screens must use touch input and non-touch screens mouse input",
    path: ["input"],
  });
export type ScreenSettings = z.infer<typeof ScreenSettingsSchema>;

export const NetworkSettingsSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("normal") }),
  z.object({
    mode: z.literal("throttled"),
    /** P0: bandwidth/latency is a per-page CDP control, not per context. */
    scope: z.literal("page"),
    addedLatencyMs: NonNegativeIntSchema,
    downloadKbitPerSecond: z.number().positive(),
    uploadKbitPerSecond: z.number().positive(),
  }),
  z.object({
    mode: z.literal("scheduled-offline"),
    trigger: ConditionTriggerSchema,
    offlineDurationMs: PositiveIntSchema,
  }),
]);
export type NetworkSettings = z.infer<typeof NetworkSettingsSchema>;

export const ApiFaultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("delay"), delayMs: PositiveIntSchema }),
  z
    .object({
      kind: z.literal("application-timeout"),
      appTimeoutMs: PositiveIntSchema,
      holdMs: PositiveIntSchema,
    })
    .refine((fault) => fault.holdMs > fault.appTimeoutMs, {
      message: "held request must outlast the application timeout",
      path: ["holdMs"],
    }),
  z.object({
    kind: z.literal("http-error"),
    status: z.number().int().min(400).max(599),
    body: z.string().nullable(),
  }),
]);
export type ApiFault = z.infer<typeof ApiFaultSchema>;

/** One scoped API injection. Always method + relative path + occurrence + trigger, fixture-only. */
export const ApiRuleSchema = z.object({
  id: IdSchema,
  match: RelativeRequestMatchSchema,
  trigger: ConditionTriggerSchema,
  fixtureOnly: z.literal(true),
  fault: ApiFaultSchema,
});
export type ApiRule = z.infer<typeof ApiRuleSchema>;

/**
 * The behavior has no target of its own: it is executed by the plan execution's explicit
 * `double-click` / `repeat-click` (repeat-action), `reload` (refresh-while-pending) or `back`
 * (back-while-pending) action. `PlanExecutionSchema` rejects a plan without the matching action.
 */
export const UserBehaviorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("normal") }),
  z.object({
    kind: z.literal("repeat-action"),
    action: z.enum(["double-click", "repeat-click"]),
    count: z.number().int().min(2),
    intervalMs: NonNegativeIntSchema,
    trigger: ConditionTriggerSchema,
  }),
  z.object({ kind: z.literal("refresh-while-pending"), trigger: ConditionTriggerSchema }),
  z.object({ kind: z.literal("back-while-pending"), trigger: ConditionTriggerSchema }),
]);
export type UserBehavior = z.infer<typeof UserBehaviorSchema>;

export const CapabilityGapSchema = z.object({
  capability: IdSchema,
  status: z.enum(["supported", "unsupported", "unproven"]),
  reason: IdSchema,
});
export type CapabilityGap = z.infer<typeof CapabilityGapSchema>;

/**
 * P0: the HTTP cache bypasses shaping and service-worker traffic bypasses routing,
 * so service workers are always blocked and shaped profiles must disable the HTTP cache.
 */
export const CachePolicySchema = z.object({
  httpCache: z.enum(["default", "disabled"]),
  serviceWorkers: z.literal("block"),
});
export type CachePolicy = z.infer<typeof CachePolicySchema>;

export const CapabilitySupportSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("supported") }),
  z.object({ status: z.literal("unsupported"), reason: z.string().min(1) }),
]);
export type CapabilitySupport = z.infer<typeof CapabilitySupportSchema>;

/**
 * Immutable once resolved. A change creates a new revision and hash.
 * Engine is independent of screen and conditions. CPU slowdown is Chromium-only.
 */
export const BrowserProfileSchema = z
  .object({
    id: IdSchema,
    revision: PositiveIntSchema,
    resolvedHash: HashSchema,
    engine: EngineSchema,
    screen: ScreenSettingsSchema,
    network: NetworkSettingsSchema,
    apiRules: z.array(ApiRuleSchema),
    user: UserBehaviorSchema,
    /** null = off (default). Approximation, never a device-equivalent claim. */
    cpuSlowdownRate: z.number().gt(1).nullable(),
    cachePolicy: CachePolicySchema,
    /** P0: shaping and CPU are per page, so every execution context holds exactly one page. */
    pagesPerContext: z.literal(1),
    support: CapabilitySupportSchema,
    capabilityGaps: z.array(CapabilityGapSchema),
  })
  .superRefine((profile, ctx) => {
    if (profile.cpuSlowdownRate !== null && profile.engine !== "chromium") {
      ctx.addIssue({
        code: "custom",
        message: "CPU slowdown is Chromium-only",
        path: ["cpuSlowdownRate"],
      });
    }
    const shaped = profile.network.mode !== "normal";
    if (shaped && profile.cachePolicy.httpCache !== "disabled") {
      ctx.addIssue({
        code: "custom",
        message: "throttled and offline profiles must disable the HTTP cache",
        path: ["cachePolicy", "httpCache"],
      });
    }
    // P0-dependent (P13): WebKit/Firefox equivalents are unproven; only Chromium has a bandwidth/latency control.
    if (profile.network.mode === "throttled" && profile.engine !== "chromium") {
      ctx.addIssue({
        code: "custom",
        message: "bandwidth/latency shaping is Chromium-only",
        path: ["network", "mode"],
      });
    }
    const ruleIds = new Set<string>();
    for (const rule of profile.apiRules) {
      if (ruleIds.has(rule.id)) {
        ctx.addIssue({ code: "custom", message: `duplicate API rule id ${rule.id}`, path: ["apiRules"] });
      }
      ruleIds.add(rule.id);
    }
  });
export type BrowserProfile = z.infer<typeof BrowserProfileSchema>;

// ---------------------------------------------------------------------------
// Condition events
// ---------------------------------------------------------------------------

export const ConditionKindSchema = z.enum([
  "network-throttle",
  "network-offline",
  "api-delay",
  "api-timeout",
  "api-http-error",
  "user-action",
  "cpu-slowdown",
  /** A popup or extra page opened during a shaped/CPU profile; it is not shaped. */
  "unshaped-page",
]);
export type ConditionKind = z.infer<typeof ConditionKindSchema>;

export const ConditionMeasurementSchema = z.object({
  metric: z.enum(["latency-ms", "download-kbit-per-second", "upload-kbit-per-second", "duration-ms", "delay-ms"]),
  target: z.number(),
  observed: z.number().nullable(),
});
export type ConditionMeasurement = z.infer<typeof ConditionMeasurementSchema>;

export const ConditionEventSchema = z
  .object({
    id: IdSchema,
    executionKey: IdSchema,
    attemptId: IdSchema,
    profileHash: HashSchema,
    condition: ConditionKindSchema,
    scheduledAt: TimestampSchema,
    firedAt: TimestampSchema.nullable(),
    restoredAt: TimestampSchema.nullable(),
    trigger: ConditionTriggerSchema,
    /** Relative request match and occurrence that actually fired; null for non-request conditions. */
    requestMatch: RelativeRequestMatchSchema.nullable(),
    measurements: z.array(ConditionMeasurementSchema),
    /** Observed counts for user-action events (e.g. from fixture counters); absent when not recorded. */
    observedCounts: z
      .object({ clickCount: NonNegativeIntSchema.nullable(), requestCount: NonNegativeIntSchema.nullable() })
      .optional(),
    /** An intentionally injected condition versus an unexpected error. */
    origin: z.enum(["expected-injection", "unexpected-error"]),
    cleanup: z.enum(["restored", "pending", "failed", "not-required"]),
  })
  .superRefine((event, ctx) => {
    if (event.restoredAt !== null && event.firedAt === null) {
      ctx.addIssue({ code: "custom", message: "restored condition must have fired", path: ["restoredAt"] });
    }
    if (event.condition === "unshaped-page" && event.origin !== "unexpected-error") {
      ctx.addIssue({ code: "custom", message: "an unshaped page is never an expected injection", path: ["origin"] });
    }
    if (event.cleanup === "restored" && event.restoredAt === null) {
      ctx.addIssue({ code: "custom", message: "restored cleanup needs restoredAt", path: ["restoredAt"] });
    }
  });
export type ConditionEvent = z.infer<typeof ConditionEventSchema>;

/** Every event must carry the hash the owning record froze. */
function addProfileHashIssues({
  ctx,
  events,
  profileHash,
  path,
}: {
  ctx: z.RefinementCtx;
  events: readonly ConditionEvent[];
  profileHash: string;
  path: (string | number)[];
}): void {
  events.forEach((event, index) => {
    if (event.profileHash !== profileHash) {
      ctx.addIssue({
        code: "custom",
        message: `condition event ${event.id} profile hash does not match ${profileHash}`,
        path: [...path, index, "profileHash"],
      });
    }
  });
}

/** Original fault selectors must each have a fired event with the same method/path/occurrence. */
function addUncoveredFaultIssues({
  ctx,
  selectors,
  events,
  path,
}: {
  ctx: z.RefinementCtx;
  selectors: readonly RelativeRequestMatch[];
  events: readonly ConditionEvent[];
  path: (string | number)[];
}): void {
  selectors.forEach((selector, index) => {
    const fired = events.some(
      (event) =>
        event.firedAt !== null &&
        event.requestMatch !== null &&
        event.requestMatch.method === selector.method &&
        event.requestMatch.relativePath === selector.relativePath &&
        event.requestMatch.occurrence === selector.occurrence,
    );
    if (!fired) {
      ctx.addIssue({
        code: "custom",
        message: `no fired condition event for ${selector.method} ${selector.relativePath} #${selector.occurrence}`,
        path: [...path, index],
      });
    }
  });
}

// ---------------------------------------------------------------------------
// Limits, scope, lifecycle
// ---------------------------------------------------------------------------

/**
 * Locked defaults are the maxima: fixture-only configuration may lower them, never expand them.
 * Execution 30 min, cleanup grace 2 min, action 10 s, startup/repro 60 s, fix agent 5 min,
 * three model testing roles, two fix authors.
 */
export const RunLimitsSchema = z.object({
  executionBudgetMs: PositiveIntSchema.max(30 * 60 * 1000),
  cleanupGraceMs: PositiveIntSchema.max(2 * 60 * 1000),
  actionTimeoutMs: PositiveIntSchema.max(10 * 1000),
  startupTimeoutMs: PositiveIntSchema.max(60 * 1000),
  reproTimeoutMs: PositiveIntSchema.max(60 * 1000),
  fixAgentTimeoutMs: PositiveIntSchema.max(5 * 60 * 1000),
  maxModelTestingRoles: PositiveIntSchema.max(3),
  maxFixAuthors: PositiveIntSchema.max(2),
});
export type RunLimits = z.infer<typeof RunLimitsSchema>;

export const RunScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all") }),
  z.object({ kind: z.literal("named"), flowNames: z.array(z.string().min(1)).min(1) }),
]);
export type RunScope = z.infer<typeof RunScopeSchema>;

export const TargetModeSchema = z.enum(["local", "public"]);
export type TargetMode = z.infer<typeof TargetModeSchema>;

/** A deployed site is shared: a read-only run may open four browser slots, a write-enabled one only two. */
export const PUBLIC_READ_ONLY_SLOT_CAP = 4;
export const PUBLIC_WRITE_SLOT_CAP = 2;

/** Slot ceiling that applies to a public target; local runs are only bounded by the request itself. */
export function publicSlotCap({ allowWrites }: { allowWrites: boolean }): number {
  return allowWrites ? PUBLIC_WRITE_SLOT_CAP : PUBLIC_READ_ONLY_SLOT_CAP;
}

export const TargetUrlSchema = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password;
}, { message: "target URL must use HTTP(S) without embedded credentials" });

/** Match the runner's local targets without resolving DNS or contacting the host. */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "[::1]") return true;
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  const octets = host.split(".").map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const [first, second = 0] = octets;
  return first === 10 || first === 127 || (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31);
}

export function targetModeForUrl(url: string): TargetMode {
  return isLocalOrPrivateHost(new URL(url).hostname) ? "local" : "public";
}

export interface LiveSiteTarget {
  targetMode?: TargetMode;
  appUrl?: string;
  allowWrites?: boolean;
}

export function formatLiveSiteLabel(target: LiveSiteTarget): string | null {
  if (target.targetMode !== "public") return null;
  const url = TargetUrlSchema.safeParse(target.appUrl);
  if (!url.success) return null;
  return `Testing live site: ${new URL(url.data).host} (${target.allowWrites ? "writes enabled" : "read-only"})`;
}

/** Local dashboard only: the CLI's loopback stack can start runs. Hosted dashboards never mount this endpoint. */
export const LocalRunCapabilitySchema = z.object({ canStartRuns: z.literal(true) });
export type LocalRunCapability = z.infer<typeof LocalRunCapabilitySchema>;

export const LocalStartRunRequestSchema = z.object({
  url: TargetUrlSchema,
  /** The user ticked "I own this site or have permission to test it". Required for public hosts. */
  ownershipConfirmed: z.boolean(),
});
export type LocalStartRunRequest = z.infer<typeof LocalStartRunRequestSchema>;

export const LocalStartRunAcceptedSchema = z.object({
  status: z.literal("started"),
  targetMode: TargetModeSchema.default("local"),
});
export type LocalStartRunAccepted = z.infer<typeof LocalStartRunAcceptedSchema>;

export const LocalRunErrorSchema = z.object({ error: z.string().min(1) });
export type LocalRunError = z.infer<typeof LocalRunErrorSchema>;

export const BOT_PROTECTION_MESSAGE = "This site blocks automated browsers; test a preview/staging URL instead";

/** First load of a target: status and document title, both untrusted page data. */
export interface BotProtectionLoad {
  status: number;
  title: string;
}

const BOT_PROTECTION_TITLE_PATTERN =
  /^(?:just a moment(?:[.!… ]*)|checking your browser(?:[.!… ]*)|verify you are human|attention required! \| cloudflare)$/i;

/** Pure check: a bot wall is never evidence about the app under test. */
export function isBotProtection({ status, title }: BotProtectionLoad): boolean {
  if (status === 403 || status === 429) return true;
  return BOT_PROTECTION_TITLE_PATTERN.test(title.trim());
}

export interface TargetHostCheck {
  hostname: string;
  targetMode?: TargetMode | undefined;
}

/** Public targets may point anywhere; every other mode stays on the local/private network. */
export function allowsTargetHost({ hostname, targetMode }: TargetHostCheck): boolean {
  return targetMode === "public" || isLocalOrPrivateHost(hostname);
}

export const RunModeSchema = z.enum(["fix", "report-only"]);
export type RunMode = z.infer<typeof RunModeSchema>;

export const BrowserLocalStateSupportSchema = z.discriminatedUnion("supported", [
  z.object({ supported: z.literal(true) }),
  z.object({ supported: z.literal(false), reason: z.string().min(1) }),
]);
export type BrowserLocalStateSupport = z.infer<typeof BrowserLocalStateSupportSchema>;

export const AllowedMutationRuleSchema = z.object({
  method: HttpMethodSchema,
  relativePath: RelativePathSchema,
});
export type AllowedMutationRule = z.infer<typeof AllowedMutationRuleSchema>;

/** Controlled disposable fixture declaration. Without it, no API injection or server mutation. */
export const FixtureDeclarationSchema = z.discriminatedUnion("declared", [
  z.object({ declared: z.literal(false) }),
  z.object({
    declared: z.literal(true),
    fixtureId: IdSchema,
    instanceOwnership: z.literal("run-owned-disposable"),
    stateSeed: IdSchema,
    allowedMutations: z.array(AllowedMutationRuleSchema),
  }),
]);
export type FixtureDeclaration = z.infer<typeof FixtureDeclarationSchema>;

export const SourceFingerprintSchema = z
  .object({
    hash: HashSchema,
    includesTracked: z.boolean(),
    includesUntracked: z.boolean(),
    /** Recorded, not inferred later. Must contain at least `.git` and `.sentra`. */
    exclusions: z.array(z.string().min(1)),
  })
  .refine((fingerprint) => [".git", ".sentra"].every((name) => fingerprint.exclusions.includes(name)), {
    message: "fingerprint exclusions must record .git and .sentra",
    path: ["exclusions"],
  });
export type SourceFingerprint = z.infer<typeof SourceFingerprintSchema>;

/**
 * How the start command receives its port. `{port}` in the command is required unless the app's
 * PORT-env support was proven by a startup check (Vite ignores PORT).
 */
export const PortBindingSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("external") }),
  z.object({ kind: z.literal("placeholder") }),
  z.object({ kind: z.literal("env"), variable: z.literal("PORT"), startupCheckPassed: z.literal(true) }),
]);
export type PortBinding = z.infer<typeof PortBindingSchema>;

/**
 * Local vision server address handed to the runner (`visionUrl`). Loopback only: the runner must
 * never send screenshots off-machine through this field. Null or absent means vision unavailable.
 */
export const VisionUrlSchema = z.url().refine(
  (value) => {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
      url.port !== "" &&
      (url.pathname === "/" || url.pathname === "") &&
      url.search === "" &&
      url.hash === "" &&
      url.username === "" &&
      url.password === ""
    );
  },
  { message: "vision URL must be an http://127.0.0.1:<port> or http://localhost:<port> origin" },
);
export type VisionUrl = z.infer<typeof VisionUrlSchema>;

/** Why the runner received no `visionUrl`: AI off, model not installed, unsupported platform, or server failed. */
export const VisionUnavailableReasonSchema = z.enum(["off", "not-installed", "unsupported-platform", "server-failed"]);
export type VisionUnavailableReason = z.infer<typeof VisionUnavailableReasonSchema>;

/**
 * A public run starts from a folder that need not be a git repository. `commitSha`, `gitStatus` and the
 * fingerprint hash record that no repository was read instead of inventing a commit.
 */
export const NO_GIT_COMMIT = "no-git-repo";
export const NO_GIT_STATUS = "not a repo";

/** Immutable configuration inside `run.json`. Field names for the run input match `RunInput`. */
export const RunConfigSchema = z
  .object({
    runId: IdSchema,
    name: IdSchema,
    appUrl: z.url(),
    repoPath: z.string().min(1),
    targetMode: TargetModeSchema.default("local"),
    allowWrites: z.boolean().default(false),
    startCommand: z.string(),
    portBinding: PortBindingSchema,
    engines: z.array(EngineSchema).min(1),
    /** Resolved profile revisions frozen for the run. */
    profiles: z.array(ProfileRefSchema).min(1),
    requestedBrowserSlots: z.number().int().min(1).max(50),
    capacityArtifact: z.object({ path: z.string().min(1) }),
    fixture: FixtureDeclarationSchema,
    browserLocalState: BrowserLocalStateSupportSchema,
    scope: RunScopeSchema,
    mode: RunModeSchema,
    agents: z.array(AgentSchema).min(1),
    commitSha: IdSchema,
    gitStatus: z.string(),
    sourceFingerprint: SourceFingerprintSchema,
    startedAt: TimestampSchema,
    executionDeadlineAt: TimestampSchema,
    limits: RunLimitsSchema,
    /** Real browser windows instead of headless. Absent means headless. */
    headed: z.boolean().optional(),
    /** Local vision server the runner may use for healing. Absent in old run folders: defaults to null. */
    visionUrl: VisionUrlSchema.nullable().default(null).optional(),
    /** Why `visionUrl` is null. Absent in old run folders: defaults to null. */
    visionUnavailableReason: VisionUnavailableReasonSchema.nullable().default(null).optional(),
    /** Optional cap on routes the map crawl visits. Never above the target's own crawl limit. */
    maxPages: z.number().int().min(1).max(50).optional(),
    /** Profiles the generated auto-checks may use. Absent means both. */
    autoCheckProfiles: z.array(z.enum(["desktop-baseline", "mobile-layout"])).min(1).optional(),
  })
  .superRefine((config, ctx) => {
    if (new Set(config.engines).size !== config.engines.length) {
      ctx.addIssue({ code: "custom", message: "duplicate engine", path: ["engines"] });
    }
    if (new Set(config.agents).size !== config.agents.length) {
      ctx.addIssue({ code: "custom", message: "duplicate agent", path: ["agents"] });
    }
    if (new Set(config.profiles.map((profile) => profile.id)).size !== config.profiles.length) {
      ctx.addIssue({ code: "custom", message: "duplicate profile id", path: ["profiles"] });
    }
    if (config.autoCheckProfiles !== undefined && new Set(config.autoCheckProfiles).size !== config.autoCheckProfiles.length) {
      ctx.addIssue({ code: "custom", message: "duplicate auto-check profile", path: ["autoCheckProfiles"] });
    }
    if (config.targetMode === "public") {
      const slotCap = publicSlotCap({ allowWrites: config.allowWrites });
      if (config.mode !== "report-only" || config.portBinding.kind !== "external" ||
          config.startCommand !== "" || config.requestedBrowserSlots > slotCap) {
        ctx.addIssue({
          code: "custom",
          message: `public targets require report-only mode, external binding, no start command and at most ${slotCap} browser slots (${config.allowWrites ? "writes enabled" : "read-only"})`,
        });
      }
    }
    if (config.targetMode === "local" && (!config.startCommand || config.portBinding.kind === "external" ||
        !config.sourceFingerprint.includesTracked || !config.sourceFingerprint.includesUntracked)) {
      ctx.addIssue({ code: "custom", message: "local targets require a start command, port binding and source fingerprint" });
    }
    if (config.portBinding.kind === "placeholder" && !config.startCommand.includes("{port}")) {
      ctx.addIssue({
        code: "custom",
        message: "start command needs a {port} placeholder unless PORT-env support was proven",
        path: ["startCommand"],
      });
    }
    if (Date.parse(config.executionDeadlineAt) <= Date.parse(config.startedAt)) {
      ctx.addIssue({ code: "custom", message: "deadline must follow start", path: ["executionDeadlineAt"] });
    }
  });
export type RunConfig = z.infer<typeof RunConfigSchema>;

// Compile-time guard: RunConfig keeps the existing RunInput fields compatible.
export type RunInputCompatibility = Pick<RunConfig, keyof RunInput> extends RunInput ? true : never;

export const RunPhaseSchema = z.enum([
  "preparing",
  "mapping",
  "testing",
  "triage",
  "reproducing",
  "fixing",
  "verifying",
  "reporting",
  "finished",
  "failed",
  "cancelled",
  "timed-out",
]);
export type RunPhase = z.infer<typeof RunPhaseSchema>;

export const ActiveRunPhaseSchema = z.enum([
  "preparing",
  "mapping",
  "testing",
  "triage",
  "reproducing",
  "fixing",
  "verifying",
  "reporting",
]);
export type ActiveRunPhase = z.infer<typeof ActiveRunPhaseSchema>;

export const TerminalStateSchema = z.enum(["finished", "failed", "cancelled", "timed-out"]);
export type TerminalState = z.infer<typeof TerminalStateSchema>;

const UnsuccessfulStateSchema = z.enum(["failed", "cancelled", "timed-out"]);

export const RunStateSchema = z.discriminatedUnion("phase", [
  z.object({ phase: ActiveRunPhaseSchema, enteredAt: TimestampSchema }),
  z.object({ phase: z.literal("finished"), endedAt: TimestampSchema }),
  z.object({ phase: UnsuccessfulStateSchema, endedAt: TimestampSchema, reason: z.string().min(1) }),
]);
export type RunState = z.infer<typeof RunStateSchema>;

export const SourceDriftObservationSchema = z.object({
  checkedAt: TimestampSchema,
  drifted: z.boolean(),
  observedFingerprint: HashSchema,
  changedPaths: z.array(z.string().min(1)),
});
export type SourceDriftObservation = z.infer<typeof SourceDriftObservationSchema>;

/** Phases a run of this mode must complete, in order. Report-only skips fixing and verifying. */
export function plannedPhases({ mode }: { mode: RunMode }): ActiveRunPhase[] {
  const always: ActiveRunPhase[] = ["preparing", "mapping", "testing", "triage", "reproducing"];
  return mode === "fix" ? [...always, "fixing", "verifying", "reporting"] : [...always, "reporting"];
}

/** `run.json`. Partial runs (failed/cancelled/timed-out) are never `finished`. */
export const RunRecordSchema = z
  .object({
    config: RunConfigSchema,
    state: RunStateSchema,
    /** Phases whose evidence is complete. `finished` requires every planned phase. */
    completedPhases: z.array(ActiveRunPhaseSchema),
    sourceDrift: SourceDriftObservationSchema.nullable(),
    updatedAt: TimestampSchema,
  })
  .superRefine((record, ctx) => {
    if (record.state.phase === "finished") {
      const missing = plannedPhases({ mode: record.config.mode }).filter(
        (phase) => !record.completedPhases.includes(phase),
      );
      if (missing.length > 0) {
        ctx.addIssue({
          code: "custom",
          message: `finished run is missing phase evidence: ${missing.join(", ")}`,
          path: ["completedPhases"],
        });
      }
    }
    if ("endedAt" in record.state && Date.parse(record.state.endedAt) < Date.parse(record.config.startedAt)) {
      ctx.addIssue({ code: "custom", message: "end precedes start", path: ["state", "endedAt"] });
    }
  });
export type RunRecord = z.infer<typeof RunRecordSchema>;

// ---------------------------------------------------------------------------
// Runner label
// ---------------------------------------------------------------------------

export const RunnerLabelSchema = z.object({
  runnerKind: z.literal("local"),
  engine: EngineSchema,
  browserName: IdSchema,
  browserVersion: IdSchema,
  /** Chromium launch mode; null for engines without one. */
  launchMode: z
    .enum(["headless-shell", "chromium-new-headless", "headed-chromium", "chrome-new-headless", "chrome-headed"])
    .nullable(),
  /** Diagnostic host OS only. Never evidence of OS or device coverage. */
  os: IdSchema,
  viewport: ViewportSchema,
  touch: z.boolean(),
  /** Screen/touch settings are emulated. */
  emulated: z.boolean(),
  profile: ProfileRefSchema,
  displayText: IdSchema,
});
export type RunnerLabel = z.infer<typeof RunnerLabelSchema>;

// ---------------------------------------------------------------------------
// Actions and expectations (shared by step log, scenario plan and `step`)
// ---------------------------------------------------------------------------

export const ActionKindSchema = z.enum([
  "open",
  "click",
  "double-click",
  "repeat-click",
  "type",
  "press",
  "back",
  "reload",
  "scroll",
  "hover",
  "snapshot",
  "check",
  "condition-trigger",
]);
export type ActionKind = z.infer<typeof ActionKindSchema>;

export const ActionTargetSchema = z.discriminatedUnion("by", [
  z.object({ by: z.literal("selector"), value: IdSchema }),
  z.object({ by: z.literal("text"), value: IdSchema }),
  /** Plain-English description (`clickOn`); resolved by accessible name, then by the local vision model. */
  z.object({ by: z.literal("described"), value: IdSchema }),
  z.object({ by: z.literal("point"), x: z.number().nonnegative(), y: z.number().nonnegative() }),
]);
export type ActionTarget = z.infer<typeof ActionTargetSchema>;

export const ExpectationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text-visible"), text: IdSchema }),
  z.object({ kind: z.literal("url-contains"), text: IdSchema }),
  z.object({ kind: z.literal("selector-present"), selector: IdSchema }),
]);
export type Expectation = z.infer<typeof ExpectationSchema>;

const actionBase = { instruction: IdSchema, expectation: ExpectationSchema.optional() };

export const ScenarioActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("open"), path: IdSchema, ...actionBase }),
  z.object({ kind: z.literal("click"), target: ActionTargetSchema, ...actionBase }),
  z.object({ kind: z.literal("double-click"), target: ActionTargetSchema, ...actionBase }),
  z.object({
    kind: z.literal("repeat-click"),
    target: ActionTargetSchema,
    count: z.number().int().min(2),
    intervalMs: NonNegativeIntSchema,
    ...actionBase,
  }),
  z.object({ kind: z.literal("type"), target: ActionTargetSchema, text: z.string(), ...actionBase }),
  z.object({ kind: z.literal("press"), key: IdSchema, ...actionBase }),
  z.object({ kind: z.literal("back"), ...actionBase }),
  z.object({ kind: z.literal("reload"), ...actionBase }),
  /** Scrolls the document to `percent` of its scrollable height. No navigation, no expectation. */
  z.object({ kind: z.literal("scroll"), percent: z.number().int().min(0).max(100), ...actionBase }),
  /** Moves the pointer to the target without clicking it. */
  z.object({ kind: z.literal("hover"), target: ActionTargetSchema, ...actionBase }),
  z.object({ kind: z.literal("snapshot"), ...actionBase }),
  z.object({ kind: z.literal("check"), instruction: IdSchema, expectation: ExpectationSchema }),
  z.object({ kind: z.literal("condition-trigger"), trigger: ConditionTriggerSchema, ...actionBase }),
]);
export type ScenarioAction = z.infer<typeof ScenarioActionSchema>;

export const ScenarioCheckSchema = z.object({
  description: IdSchema,
  expectation: ExpectationSchema,
});
export type ScenarioCheck = z.infer<typeof ScenarioCheckSchema>;

// ---------------------------------------------------------------------------
// Step log
// ---------------------------------------------------------------------------

export const ConditionSettingRecordSchema = z.object({
  axis: z.enum(["screen", "network", "api", "user", "cpu", "cache"]),
  requested: IdSchema,
  /** null = not applied (yet, or could not be). */
  applied: IdSchema.nullable(),
  /**
   * Optional and additive. `armed` = configured now, executed later by the step executor
   * (distinct from `applied`, which is in effect now). Armed requires `applied: null`.
   */
  status: z.enum(["applied", "armed", "not-applied"]).optional(),
  reason: z.string().min(1).optional(),
}).refine((record) => record.status !== "armed" || record.applied === null, {
  message: "an armed condition is not yet applied",
  path: ["applied"],
});
export type ConditionSettingRecord = z.infer<typeof ConditionSettingRecordSchema>;

export const ObservedErrorSchema = z.object({
  kind: z.enum(["console", "page", "request"]),
  text: IdSchema,
  /** true when it is an intentionally injected fault, not a product error. */
  injected: z.boolean(),
});
export type ObservedError = z.infer<typeof ObservedErrorSchema>;

export const ScreenshotRecordSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("captured"), path: IdSchema }),
  z.object({ status: z.literal("failed"), reason: IdSchema }),
]);
export type ScreenshotRecord = z.infer<typeof ScreenshotRecordSchema>;

/** Cost data is recorded only when the caller passes it. Null is never defaulted to zero. */
export const ModelUsageSchema = z.object({
  inputTokens: NonNegativeIntSchema.nullable(),
  outputTokens: NonNegativeIntSchema.nullable(),
  costUsd: z.number().nonnegative().nullable(),
});
export type ModelUsage = z.infer<typeof ModelUsageSchema>;

export const StepEscalationSchema = z.object({
  secondModelLabel: IdSchema,
  secondClickPoint: PointSchema.nullable(),
  expectationMetBy: z.enum(["first", "second", "neither"]),
});
export type StepEscalation = z.infer<typeof StepEscalationSchema>;

/**
 * Vision-model decision recorded on a step that needed healing (P2). `click-failed` is a
 * `click`/`clickText` whose target was not found; `click-on` is a plain-English `clickOn` step.
 * `healed` with `expectationMet = true` counts as passed and is reported separately.
 */
export const StepHealingSchema = z.object({
  outcome: z.enum(["healed", "not-found", "unavailable", "skipped"]),
  trigger: z.enum(["click-failed", "click-on"]),
  /** The testid, text or description the step asked for. */
  originalTarget: z.string(),
  /** Text sent to the model; empty when the model was never asked. */
  instruction: z.string(),
  /** Center point the model returned, in CSS pixels; null when the model found nothing. */
  clickPoint: PointSchema.nullable(),
  modelLabel: z.string(),
  durationMs: NonNegativeIntSchema,
  /** Short human reason, e.g. why the model was unavailable. */
  note: z.string().nullable(),
});
export type StepHealing = z.infer<typeof StepHealingSchema>;

/** One line of `steps.jsonl`. */
export const StepLogEntrySchema = z
  .object({
    runId: IdSchema,
    sessionId: IdSchema,
    agent: StepAgentSchema,
    engine: EngineSchema,
    profile: ProfileRefSchema,
    /** Logical scenario id (e.g. FN-01); null for map/calibration. */
    scenarioId: IdSchema.nullable(),
    /** Unique engine/profile execution key (e.g. FN-01-DB); null for map/calibration. */
    executionKey: IdSchema.nullable(),
    conditions: z.array(ConditionSettingRecordSchema),
    conditionEventIds: z.array(IdSchema),
    errors: z.array(ObservedErrorSchema),
    /** Findings/screenshot key; null for crawl. */
    scenarioKey: IdSchema.nullable(),
    purpose: StepPurposeSchema,
    attemptId: IdSchema,
    bugId: IdSchema.optional(),
    targetInstance: ReproTargetSchema,
    /** Instance replayed on (P8 baseline/patched instance id); absent for the run's dev target. */
    targetInstanceId: IdSchema.optional(),
    /** Canonical current URL; null on failed navigation. */
    currentUrl: z.url().nullable(),
    transportUrl: z.url(),
    navigationSucceeded: z.boolean(),
    stepIndex: NonNegativeIntSchema,
    timestamp: TimestampSchema,
    actionKind: ActionKindSchema,
    instruction: IdSchema,
    target: ActionTargetSchema.optional(),
    viewport: ViewportSchema,
    clickPoint: PointSchema.nullable(),
    modelLabel: IdSchema.nullable(),
    expectation: ExpectationSchema.optional(),
    expectationMet: z.boolean().nullable(),
    /** Null path only on capture failure, with a reason. */
    screenshot: ScreenshotRecordSchema,
    /**
     * One bounded full-page capture attached to the final step of a read-only auto-check; absent when the
     * caller took none. Never replaces the per-step `screenshot`.
     */
    fullPageScreenshot: ScreenshotRecordSchema.optional(),
    durationMs: z.number().nonnegative(),
    ...ModelUsageSchema.shape,
    escalation: StepEscalationSchema.optional(),
    /** Vision healing decision; absent when the step needed none. Optional so old logs parse. */
    healing: StepHealingSchema.optional(),
    blockedReason: z.string().min(1).optional(),
    inRepro: z.boolean(),
    errorText: IdSchema.nullable(),
  })
  .superRefine((entry, ctx) => {
    if (entry.expectation === undefined && entry.expectationMet !== null) {
      ctx.addIssue({
        code: "custom",
        message: "expectationMet must be null without an expectation",
        path: ["expectationMet"],
      });
    }
    if (entry.navigationSucceeded && entry.currentUrl === null) {
      ctx.addIssue({
        code: "custom",
        message: "successful navigation needs a canonical URL",
        path: ["currentUrl"],
      });
    }
    if (entry.scenarioKey !== null && entry.executionKey === null) {
      ctx.addIssue({ code: "custom", message: "scenario key needs an execution key", path: ["executionKey"] });
    }
  });
export type StepLogEntry = z.infer<typeof StepLogEntrySchema>;

// ---------------------------------------------------------------------------
// Scenario plan
// ---------------------------------------------------------------------------

export const PlanFlowSchema = z.object({
  name: IdSchema,
  routeIds: z.array(IdSchema),
});
export type PlanFlow = z.infer<typeof PlanFlowSchema>;

/**
 * Scenario and execution key format, aligned with qa-run-report's build_report.py key matcher
 * `(?:[A-Z][A-Z0-9]{0,3}-)+[A-Za-z0-9]+`: it only links a key whose segments before the last are
 * uppercase, letter-led and at most 4 characters. The final segment must be letter-led alphanumeric.
 * Examples: `FN-CART`, `FN-CART-DB`, `CH-DBLS-IU2`, `VS-CATP-ML`. `FN-03-DB`, `FN-checkout-DB` and
 * `CH-DBLS-IU-2` do not link and are rejected.
 *
 * `PAGE-<n>` is reserved for the read-only auto-check of one discovered route (`FN-PAGE-1`,
 * `FN-PAGE-1-DB`). A bare `PAGE` segment is never a key, so `FN-PAGE` and `FN-PAGE-x` stay invalid.
 */
const SCENARIO_KEY_PATTERN = /^(FN|CH|VS)-(?:[A-Z][A-Z0-9]{0,3}-)*[A-Z][A-Za-z0-9]*$/;
const AUTO_CHECK_KEY_PATTERN = /^(?:FN|CH|VS)-PAGE-\d+(?:-[A-Z][A-Z0-9]{0,3})*$/;
const RESERVED_AUTO_CHECK_SEGMENT = "PAGE";

function isScenarioKey(key: string): boolean {
  if (AUTO_CHECK_KEY_PATTERN.test(key)) {
    return true;
  }
  return SCENARIO_KEY_PATTERN.test(key) && !key.split("-").includes(RESERVED_AUTO_CHECK_SEGMENT);
}

const SCENARIO_KEY_MESSAGE = "scenario key must follow the qa-run-report key format: <FN|CH|VS>-<segment>[-...], or FN-PAGE-<n> for a discovered-route auto-check";

export const LogicalScenarioSchema = z.object({
  id: z.string().refine(isScenarioKey, { message: SCENARIO_KEY_MESSAGE }),
  agent: AgentSchema,
  flow: IdSchema,
  title: IdSchema,
});
export type LogicalScenario = z.infer<typeof LogicalScenarioSchema>;

export const ExecutionSupportSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("supported") }),
  z.object({ status: z.literal("blocked"), reason: IdSchema }),
  z.object({ status: z.literal("untested"), reason: IdSchema }),
]);
export type ExecutionSupport = z.infer<typeof ExecutionSupportSchema>;

export const FixtureRequirementSchema = z.discriminatedUnion("required", [
  z.object({ required: z.literal(false) }),
  z.object({ required: z.literal(true), fixtureId: IdSchema, stateSeed: IdSchema }),
]);
export type FixtureRequirement = z.infer<typeof FixtureRequirementSchema>;

export const ExpectedResultSchema = z.object({
  loading: IdSchema.optional(),
  error: IdSchema.optional(),
  recovery: IdSchema.optional(),
});
export type ExpectedResult = z.infer<typeof ExpectedResultSchema>;

export const ExecutionTimingsSchema = z.object({
  actionTimeoutMs: PositiveIntSchema,
  executionTimeoutMs: PositiveIntSchema,
});
export type ExecutionTimings = z.infer<typeof ExecutionTimingsSchema>;

export const PlanExecutionSchema = z
  .object({
    /** Unique findings/screenshot key, e.g. FN-01-DB. */
    executionKey: IdSchema,
    scenarioId: IdSchema,
    engine: EngineSchema,
    /** Frozen profile; its hash is carried unchanged to triage, baseline and verification. */
    profile: BrowserProfileSchema,
    agent: AgentSchema,
    flow: IdSchema,
    setup: z.array(ScenarioActionSchema),
    actions: z.array(ScenarioActionSchema).min(1),
    checks: z.array(ScenarioCheckSchema),
    timings: ExecutionTimingsSchema,
    triggers: z.array(ConditionTriggerSchema),
    expectedResult: ExpectedResultSchema,
    routeIds: z.array(IdSchema),
    fixture: FixtureRequirementSchema,
    support: ExecutionSupportSchema,
    /** Set on a generated read-only check of one discovered route; absent for hand-written executions. */
    autoCheck: z.object({ url: z.url() }).optional(),
  })
  .superRefine((execution, ctx) => {
    if (execution.engine !== execution.profile.engine) {
      ctx.addIssue({ code: "custom", message: "execution engine must equal profile engine", path: ["engine"] });
    }
    if (!isScenarioKey(execution.executionKey)) {
      ctx.addIssue({
        code: "custom",
        message: "execution key must be <FN|CH|VS>-<segment>[-...]; segments follow the qa-run-report key format",
        path: ["executionKey"],
      });
    }
    const user = execution.profile.user;
    const hasAction = (kind: ScenarioAction["kind"]): boolean => execution.actions.some((action) => action.kind === kind);
    const userActionMissing =
      (user.kind === "repeat-action" &&
        !execution.actions.some((action) =>
          user.action === "double-click"
            ? action.kind === "double-click"
            : action.kind === "repeat-click" && action.count === user.count && action.intervalMs === user.intervalMs,
        )) ||
      (user.kind === "refresh-while-pending" && !hasAction("reload")) ||
      (user.kind === "back-while-pending" && !hasAction("back"));
    if (userActionMissing) {
      ctx.addIssue({
        code: "custom",
        message: "the profile's user behavior needs a matching explicit action in the plan",
        path: ["actions"],
      });
    }
    if (!execution.executionKey.startsWith(`${execution.scenarioId}-`)) {
      ctx.addIssue({
        code: "custom",
        message: "execution key must extend its scenario id",
        path: ["executionKey"],
      });
    }
    if (execution.profile.apiRules.length > 0 && !execution.fixture.required) {
      ctx.addIssue({
        code: "custom",
        message: "API injection requires a disposable fixture",
        path: ["fixture"],
      });
    }
    const adverse = execution.profile.network.mode !== "normal" || execution.profile.apiRules.length > 0;
    const hasExpectation =
      execution.expectedResult.loading !== undefined ||
      execution.expectedResult.error !== undefined ||
      execution.expectedResult.recovery !== undefined;
    if (adverse && execution.support.status === "supported" && !hasExpectation) {
      ctx.addIssue({
        code: "custom",
        message: "supported adverse execution needs an expected loading/error/recovery result",
        path: ["expectedResult"],
      });
    }
  });
export type PlanExecution = z.infer<typeof PlanExecutionSchema>;

/** `plan.json`. `plan.md` is a rendered view; P6 owns validate/render. */
export const ScenarioPlanSchema = z
  .object({
    runId: IdSchema,
    flows: z.array(PlanFlowSchema),
    scope: RunScopeSchema,
    scenarios: z.array(LogicalScenarioSchema),
    executions: z.array(PlanExecutionSchema),
    /** Author-declared omissions only. Never inferred from a Cartesian product of engines and profiles. */
    omittedCombinations: z
      .array(
        z.object({
          logicalScenarioId: IdSchema,
          engine: EngineSchema,
          profileId: IdSchema,
          reason: IdSchema,
        }),
      )
      .optional(),
  })
  .superRefine((plan, ctx) => {
    const flowNames = new Map<string, string>();
    plan.flows.forEach((flow, index) => {
      const lowered = flow.name.toLowerCase();
      if (flowNames.has(lowered)) {
        ctx.addIssue({ code: "custom", message: `ambiguous flow name ${flow.name}`, path: ["flows", index] });
      }
      flowNames.set(lowered, flow.name);
    });

    const selectedFlows = new Set<string>();
    if (plan.scope.kind === "named") {
      plan.scope.flowNames.forEach((name, index) => {
        const resolved = flowNames.get(name.toLowerCase());
        if (resolved === undefined) {
          ctx.addIssue({ code: "custom", message: `unknown flow in scope: ${name}`, path: ["scope", "flowNames", index] });
        } else {
          selectedFlows.add(resolved);
        }
      });
    } else {
      for (const flow of plan.flows) selectedFlows.add(flow.name);
    }

    const prefixByAgent: Record<Agent, string> = { functional: "FN-", chaos: "CH-", visual: "VS-" };
    const scenarios = new Map<string, LogicalScenario>();
    plan.scenarios.forEach((scenario, index) => {
      if (scenarios.has(scenario.id)) {
        ctx.addIssue({ code: "custom", message: `duplicate scenario ${scenario.id}`, path: ["scenarios", index] });
      }
      scenarios.set(scenario.id, scenario);
      if (!scenario.id.startsWith(prefixByAgent[scenario.agent])) {
        ctx.addIssue({ code: "custom", message: "scenario prefix must match agent", path: ["scenarios", index, "id"] });
      }
      if (!flowNames.has(scenario.flow.toLowerCase())) {
        ctx.addIssue({ code: "custom", message: `unknown flow ${scenario.flow}`, path: ["scenarios", index, "flow"] });
      }
    });

    plan.omittedCombinations?.forEach((omitted, index) => {
      const path = ["omittedCombinations", index];
      if (!scenarios.has(omitted.logicalScenarioId)) {
        ctx.addIssue({ code: "custom", message: `unknown scenario ${omitted.logicalScenarioId}`, path: [...path, "logicalScenarioId"] });
      }
      const planned = plan.executions.some(
        (execution) =>
          execution.scenarioId === omitted.logicalScenarioId &&
          execution.engine === omitted.engine &&
          execution.profile.id === omitted.profileId,
      );
      if (planned) {
        ctx.addIssue({ code: "custom", message: "an omitted combination is also planned", path });
      }
    });

    const keys = new Set<string>();
    plan.executions.forEach((execution, index) => {
      if (keys.has(execution.executionKey)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate execution key ${execution.executionKey}`,
          path: ["executions", index, "executionKey"],
        });
      }
      keys.add(execution.executionKey);
      const scenario = scenarios.get(execution.scenarioId);
      if (scenario === undefined) {
        ctx.addIssue({
          code: "custom",
          message: `unknown scenario ${execution.scenarioId}`,
          path: ["executions", index, "scenarioId"],
        });
        return;
      }
      if (scenario.agent !== execution.agent) {
        ctx.addIssue({ code: "custom", message: "agent differs from scenario", path: ["executions", index, "agent"] });
      }
      if (scenario.flow !== execution.flow) {
        ctx.addIssue({ code: "custom", message: "flow differs from scenario", path: ["executions", index, "flow"] });
      }
      const resolvedFlow = flowNames.get(execution.flow.toLowerCase());
      if (resolvedFlow === undefined || !selectedFlows.has(resolvedFlow)) {
        ctx.addIssue({
          code: "custom",
          message: `flow ${execution.flow} is outside the selected scope`,
          path: ["executions", index, "flow"],
        });
      }
    });
  });
export type ScenarioPlan = z.infer<typeof ScenarioPlanSchema>;

// ---------------------------------------------------------------------------
// Plan preview (dashboard pause after mapping)
// ---------------------------------------------------------------------------

/** One discovered page and the auto-check executions planned for it. */
export const PlanPreviewPageSchema = z.object({
  /** Pathname of the route, e.g. `/pricing`. */
  page: IdSchema,
  url: z.url(),
  executionKeys: z.array(IdSchema).min(1),
});
export type PlanPreviewPage = z.infer<typeof PlanPreviewPageSchema>;

/**
 * `preview.json`: written by `plan preview` after mapping and before testing. The dashboard may approve a
 * subset of pages/profiles or cancel; the runner approves everything itself when nobody decides in time.
 */
export const PlanPreviewSchema = z.object({
  runId: IdSchema,
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema,
  state: z.enum(["waiting", "approved", "cancelled"]),
  pages: z.array(PlanPreviewPageSchema),
  profileIds: z.array(IdSchema),
  /** Auto-check executions in the preview. */
  checks: NonNegativeIntSchema,
  /** Execution keys kept by an approval; null while waiting and after a cancellation. */
  approvedExecutionKeys: z.array(IdSchema).nullable(),
  decidedAt: TimestampSchema.nullable(),
});
export type PlanPreview = z.infer<typeof PlanPreviewSchema>;

// ---------------------------------------------------------------------------
// Capacity
// ---------------------------------------------------------------------------

/** Telemetry fields are null when unsupported; such a tier cannot be validated. */
export const TierMeasurementSchema = z.object({
  /** Profile ids in this tier's mix. */
  mix: z.array(IdSchema).min(1),
  wallMs: z.number().nonnegative(),
  executions: PositiveIntSchema,
  passed: NonNegativeIntSchema,
  failed: NonNegativeIntSchema,
  timeouts: NonNegativeIntSchema,
  /** Process, context and page peaks stay separate; contexts are never counted as processes. */
  peakProcesses: NonNegativeIntSchema,
  peakContexts: NonNegativeIntSchema,
  peakPages: NonNegativeIntSchema,
  idleRssMiB: z.number().nonnegative().nullable(),
  peakRssSumMiB: z.number().nonnegative().nullable(),
  cpuSecondsTotal: z.number().nonnegative().nullable(),
  meanCpuPercent: z.number().nonnegative().nullable(),
  peakIntervalCpuPercent: z.number().nonnegative().nullable(),
  execMsP50: z.number().nonnegative(),
  execMsMax: z.number().nonnegative(),
  throughputPerSecond: z.number().nonnegative(),
  swapUsedMiBBefore: z.number().nonnegative().nullable(),
  swapUsedMiBAfter: z.number().nonnegative().nullable(),
  sampleCount: NonNegativeIntSchema,
});
export type TierMeasurement = z.infer<typeof TierMeasurementSchema>;

export const CapacityTierSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("validated"), slots: PositiveIntSchema, measured: TierMeasurementSchema }),
  z.object({
    status: z.literal("failed"),
    slots: PositiveIntSchema,
    measured: TierMeasurementSchema,
    reason: IdSchema,
  }),
  z.object({ status: z.literal("untested"), slots: PositiveIntSchema, reason: IdSchema }),
]);
export type CapacityTier = z.infer<typeof CapacityTierSchema>;

export const CapacityBudgetsSchema = z.object({
  maxPeakRssSumMiB: z.number().positive(),
  maxMeanCpuPercent: z.number().positive(),
  stageDeadlineMs: PositiveIntSchema,
  actionTimeoutMs: PositiveIntSchema,
  maxSwapGrowthMiB: z.number().nonnegative(),
  /** Fraction of the RSS budget a projected next tier may use before it is left untested. */
  admissionRssHeadroom: z.number().gt(0).max(1),
});
export type CapacityBudgets = z.infer<typeof CapacityBudgetsSchema>;

export const MachineSchema = z.object({
  os: IdSchema,
  osVersion: IdSchema,
  arch: IdSchema,
  cpuModel: IdSchema,
  logicalCpus: PositiveIntSchema,
  memoryBytes: PositiveIntSchema,
  node: IdSchema,
  playwright: IdSchema,
  engine: EngineSchema,
  engineVersion: IdSchema,
  launchMode: z
    .enum(["headless-shell", "chromium-new-headless", "headed-chromium", "chrome-new-headless", "chrome-headed"])
    .nullable(),
});
export type Machine = z.infer<typeof MachineSchema>;

/** `capacity.json`. Requested 50 is not measured 50. Missing measurements imply one slot. */
export const CapacityResultSchema = z
  .object({
    runId: IdSchema,
    measuredAt: TimestampSchema,
    requestedCeiling: z.number().int().min(1).max(50),
    hardCeiling: z.literal(50),
    tiers: z.array(CapacityTierSchema),
    validatedSlots: PositiveIntSchema,
    slotPolicy: z.literal("public").optional(),
    effectiveSlots: PositiveIntSchema,
    machine: MachineSchema,
    profileMix: z.array(ProfileRefSchema).min(1),
    /** Engine/profile-mix/machine fingerprint; a different fingerprint cannot reuse these tiers. */
    fingerprint: HashSchema,
    workload: z.object({
      id: IdSchema,
      hash: HashSchema,
      description: IdSchema,
      fixtureId: IdSchema,
      perExecutionSteps: PositiveIntSchema,
    }),
    topology: z.object({
      browserProcesses: PositiveIntSchema,
      contextsPerBrowser: PositiveIntSchema,
      pagesPerContext: z.literal(1),
    }),
    budgets: CapacityBudgetsSchema,
    /** Telemetry the engine cannot supply (per-context memory, GPU memory, host CPU). */
    unsupportedTelemetry: z.array(z.object({ field: IdSchema, reason: IdSchema })),
    /** Set only when this run reused an earlier measurement: tiers and `measuredAt` belong to that run, not this one. */
    reusedFrom: z.object({ runId: IdSchema, measuredAt: TimestampSchema, reusedAt: TimestampSchema }).optional(),
  })
  .superRefine((capacity, ctx) => {
    capacity.tiers.forEach((tier, index) => {
      if (tier.status !== "validated") return;
      const m = tier.measured;
      const fail = (message: string): void => {
        ctx.addIssue({ code: "custom", message, path: ["tiers", index, "measured"] });
      };
      if (m.peakContexts < tier.slots) fail("a tier is not validated by requesting it: observed contexts are below the tier");
      if (m.executions < tier.slots) fail("validated tier ran fewer executions than slots");
      if (m.failed > 0 || m.timeouts > 0 || m.passed !== m.executions) fail("validated tier has failures or timeouts");
      if (m.peakRssSumMiB === null || m.meanCpuPercent === null) {
        fail("validated tier needs resident-memory and CPU telemetry");
      } else if (
        m.peakRssSumMiB > capacity.budgets.maxPeakRssSumMiB ||
        m.meanCpuPercent > capacity.budgets.maxMeanCpuPercent
      ) {
        fail("validated tier exceeds the declared resource budget");
      }
      if (
        m.swapUsedMiBBefore !== null &&
        m.swapUsedMiBAfter !== null &&
        m.swapUsedMiBAfter - m.swapUsedMiBBefore > capacity.budgets.maxSwapGrowthMiB
      ) {
        fail("validated tier exceeds the swap growth budget");
      }
    });
    const validated = capacity.tiers.filter((tier) => tier.status === "validated").map((tier) => tier.slots);
    const expectedValidated = validated.length > 0 ? Math.max(...validated) : 1;
    if (capacity.validatedSlots !== expectedValidated) {
      ctx.addIssue({
        code: "custom",
        message: `validated slots must equal the highest validated tier (${expectedValidated})`,
        path: ["validatedSlots"],
      });
    }
    const slotCeiling = capacity.slotPolicy === "public" ? 2 : capacity.validatedSlots;
    if (capacity.effectiveSlots > Math.min(capacity.requestedCeiling, slotCeiling, capacity.hardCeiling)) {
      ctx.addIssue({
        code: "custom",
        message: "effective slots exceed the requested or permitted ceiling",
        path: ["effectiveSlots"],
      });
    }
  });
export type CapacityResult = z.infer<typeof CapacityResultSchema>;

// ---------------------------------------------------------------------------
// Findings and bug notes
// ---------------------------------------------------------------------------

/** One row of a `findings.md` Results table (qa-run-report contract). */
export const FindingRowSchema = z.object({
  scenarioKey: IdSchema,
  status: FindingStatusSchema,
  observed: z.string(),
  evidence: z.string(),
});
export type FindingRow = z.infer<typeof FindingRowSchema>;

export const BugPrioritySchema = z.enum(["high", "medium", "low", "none"]);
export type BugPriority = z.infer<typeof BugPrioritySchema>;

export const BugStatusSchema = z.enum(["open", "fixed", "unverified"]);
export type BugStatus = z.infer<typeof BugStatusSchema>;

const PRIORITY_BY_SEVERITY: Record<Severity, Exclude<BugPriority, "none">> = {
  critical: "high",
  high: "high",
  medium: "medium",
  low: "low",
};

/**
 * Serialization to qa-run-report: `severity` -> `qa-severity`, `scenarioRefs` -> `refs`;
 * `# <id>: <title>` heading and `- **Defect:**` style lines are produced by P9.
 */
export const BugNoteFrontmatterSchema = z
  .object({
    id: z.string().regex(/^SN-[1-9]\d*$/),
    severity: SeveritySchema,
    /** critical/high -> high, medium -> medium, low -> low. `none` only for report-only projections. */
    priority: BugPrioritySchema,
    status: BugStatusSchema,
    area: IdSchema,
    scenarioRefs: z.array(IdSchema).min(1),
  })
  .refine((note) => note.priority === "none" || note.priority === PRIORITY_BY_SEVERITY[note.severity], {
    message: "priority must follow the severity mapping",
    path: ["priority"],
  });
export type BugNoteFrontmatter = z.infer<typeof BugNoteFrontmatterSchema>;

export const BugNoteBodySchema = z.object({
  title: IdSchema,
  agent: AgentSchema,
  location: IdSchema,
  defectSignature: IdSchema,
  expected: IdSchema,
  actual: IdSchema,
  setupSteps: z.array(IdSchema),
  reproSteps: z.array(IdSchema).min(1),
  profiles: z.array(ProfileRefSchema).min(1),
  /** Fault matching/trigger evidence; empty when the profile injects nothing. */
  faultEvidence: z.array(IdSchema),
  fixture: FixtureIdentitySchema.nullable(),
  screenshotPaths: z.array(IdSchema),
});
export type BugNoteBody = z.infer<typeof BugNoteBodySchema>;

export const BugNoteSchema = z.object({
  frontmatter: BugNoteFrontmatterSchema,
  body: BugNoteBodySchema,
});
export type BugNote = z.infer<typeof BugNoteSchema>;

// ---------------------------------------------------------------------------
// Triage
// ---------------------------------------------------------------------------

const triageBaseShape = {
  runId: IdSchema,
  /** Original scenario/execution key. */
  executionKey: IdSchema,
  scenarioId: IdSchema,
  engine: EngineSchema,
  profile: ProfileRefSchema,
  conditionEvidence: z.array(ConditionEventSchema),
  initialObservation: z.object({
    observed: IdSchema,
    screenshotPath: IdSchema.nullable(),
  }),
  reason: IdSchema,
};

const triageRetryShape = {
  attemptId: IdSchema,
  evidence: IdSchema,
  screenshotPath: IdSchema.nullable(),
};

/** `bugId` only exists on a confirmed record. */
const noBugId = { bugId: z.never().optional() };

export const TriageResultSchema = z
  .discriminatedUnion("outcome", [
    z.object({
      ...triageBaseShape,
      outcome: z.literal("confirmed"),
      retry: z.object({ ...triageRetryShape, status: z.literal("fail") }),
      defectSignature: IdSchema,
      /** Assigned serially by `triage record`; duplicates reuse the existing bug id. */
      bugId: z.string().regex(/^SN-[1-9]\d*$/).optional(),
    }),
    z.object({
      ...triageBaseShape,
      ...noBugId,
      outcome: z.literal("flaky"),
      retry: z.object({ ...triageRetryShape, status: z.literal("pass") }),
      defectSignature: IdSchema.nullable(),
    }),
    z.object({
      ...triageBaseShape,
      ...noBugId,
      outcome: z.literal("inconclusive"),
      retry: z.object({ ...triageRetryShape, status: z.enum(["blocked", "error"]) }),
      defectSignature: IdSchema.nullable(),
    }),
  ])
  .superRefine((result, ctx) => {
    addProfileHashIssues({
      ctx,
      events: result.conditionEvidence,
      profileHash: result.profile.resolvedHash,
      path: ["conditionEvidence"],
    });
    result.conditionEvidence.forEach((event, index) => {
      if (event.executionKey !== result.executionKey) {
        ctx.addIssue({
          code: "custom",
          message: "condition event belongs to another execution",
          path: ["conditionEvidence", index, "executionKey"],
        });
      }
    });
  });
export type TriageResult = z.infer<typeof TriageResultSchema>;

/** `triage.json`. */
export const TriageFileSchema = z.object({
  runId: IdSchema,
  results: z.array(TriageResultSchema),
});
export type TriageFile = z.infer<typeof TriageFileSchema>;

// ---------------------------------------------------------------------------
// Repro
// ---------------------------------------------------------------------------

export const ReproOutcomeSchema = z.enum(["bug-present", "bug-absent", "script-error", "blocked"]);
export type ReproOutcome = z.infer<typeof ReproOutcomeSchema>;

const CheckResultSchema = z.object({ matched: z.boolean(), detail: z.string() });

const ObservationValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/**
 * Structured completion marker emitted by a repro module (P7 documents the module interface).
 * `expected-behavior` and `defect-present` are the only results that can map to exit 0 / 1.
 */
export const ReproObservationSchema = z
  .object({
    result: z.enum(["expected-behavior", "defect-present", "unsupported", "error"]),
    defectSignature: IdSchema,
    expectedObservation: IdSchema,
    measuredActual: z.record(z.string(), ObservationValueSchema),
    expectationCheck: CheckResultSchema,
    defectCheck: CheckResultSchema,
    reason: IdSchema.optional(),
  })
  .superRefine((observation, ctx) => {
    const { result, expectationCheck, defectCheck } = observation;
    if (result === "expected-behavior" && !(expectationCheck.matched && !defectCheck.matched)) {
      ctx.addIssue({
        code: "custom",
        message: "expected-behavior needs the expectation matched and the defect not matched",
        path: ["result"],
      });
    }
    if (result === "defect-present" && !(defectCheck.matched && !expectationCheck.matched)) {
      ctx.addIssue({
        code: "custom",
        message: "defect-present needs the defect matched and the expectation not matched",
        path: ["result"],
      });
    }
    if ((result === "unsupported" || result === "error") && observation.reason === undefined) {
      ctx.addIssue({ code: "custom", message: `${result} needs a reason`, path: ["reason"] });
    }
  });
export type ReproObservation = z.infer<typeof ReproObservationSchema>;

export const CompletionMarkerSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("valid"), observation: ReproObservationSchema }),
  z.object({ status: z.literal("missing"), reason: IdSchema }),
  z.object({ status: z.literal("invalid"), reason: IdSchema }),
]);
export type CompletionMarker = z.infer<typeof CompletionMarkerSchema>;

/** One line of `repro/results.jsonl`. Exit code alone never proves the defect. */
export const ReproResultSchema = z
  .object({
    bugId: IdSchema,
    target: ReproTargetSchema,
    baseUrl: z.url(),
    /** null for spawn failure or cancellation. */
    exitCode: z.number().int().nullable(),
    outcome: ReproOutcomeSchema,
    durationMs: z.number().nonnegative(),
    outputTail: z.string(),
    attemptId: IdSchema,
    reproHash: HashSchema,
    engine: EngineSchema,
    profile: ProfileRefSchema,
    /** Original relative fault selectors, matched against the current base URL. */
    faultSelectors: z.array(RelativeRequestMatchSchema),
    firedConditions: z.array(ConditionEventSchema),
    fixture: FixtureIdentitySchema.nullable(),
    defectSignature: IdSchema.nullable(),
    expectedObservation: IdSchema.nullable(),
    completionMarker: CompletionMarkerSchema,
    setupState: z.enum(["ready", "unsupported", "failed"]),
    executionErrorReason: IdSchema.nullable(),
  })
  .superRefine((result, ctx) => {
    addProfileHashIssues({
      ctx,
      events: result.firedConditions,
      profileHash: result.profile.resolvedHash,
      path: ["firedConditions"],
    });
    const marker = result.completionMarker;
    if (result.outcome === "bug-present" || result.outcome === "bug-absent") {
      const wantResult = result.outcome === "bug-present" ? "defect-present" : "expected-behavior";
      const wantExit = result.outcome === "bug-present" ? 1 : 0;
      if (marker.status !== "valid" || marker.observation.result !== wantResult) {
        ctx.addIssue({
          code: "custom",
          message: `${result.outcome} needs a valid ${wantResult} observation`,
          path: ["completionMarker"],
        });
      } else if (result.defectSignature !== marker.observation.defectSignature) {
        ctx.addIssue({
          code: "custom",
          message: "defect signature must match the observation",
          path: ["defectSignature"],
        });
      }
      if (result.exitCode !== wantExit) {
        ctx.addIssue({ code: "custom", message: `${result.outcome} maps to exit ${wantExit}`, path: ["exitCode"] });
      }
      if (result.setupState !== "ready") {
        ctx.addIssue({ code: "custom", message: "valid outcomes need ready setup", path: ["setupState"] });
      }
      addUncoveredFaultIssues({
        ctx,
        selectors: result.faultSelectors,
        events: result.firedConditions,
        path: ["faultSelectors"],
      });
    } else if (result.executionErrorReason === null) {
      ctx.addIssue({
        code: "custom",
        message: `${result.outcome} needs an execution error reason`,
        path: ["executionErrorReason"],
      });
    }
  });
export type ReproResult = z.infer<typeof ReproResultSchema>;

// ---------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------

export const BaselineEligibilitySchema = z.discriminatedUnion("eligible", [
  z.object({ eligible: z.literal(true) }),
  z.object({ eligible: z.literal(false), reason: IdSchema }),
]);
export type BaselineEligibility = z.infer<typeof BaselineEligibilitySchema>;

/** One bug's baseline. `baseline.json` is `BaselineFile`. */
export const BaselineResultSchema = z
  .object({
    bugId: IdSchema,
    recordedCommit: IdSchema,
    reproHash: HashSchema,
    planHash: HashSchema,
    engine: EngineSchema,
    profile: ProfileRefSchema,
    devAttempts: z.array(ReproResultSchema),
    cleanHeadAttempts: z.array(ReproResultSchema),
    sourceFingerprint: HashSchema,
    eligibility: BaselineEligibilitySchema,
  })
  .superRefine((baseline, ctx) => {
    for (const [side, attempts, target] of [
      ["devAttempts", baseline.devAttempts, "dev"],
      ["cleanHeadAttempts", baseline.cleanHeadAttempts, "worktree-before"],
    ] as const) {
      attempts.forEach((attempt, index) => {
        if (
          attempt.target !== target ||
          attempt.bugId !== baseline.bugId ||
          attempt.reproHash !== baseline.reproHash ||
          attempt.engine !== baseline.engine ||
          attempt.profile.resolvedHash !== baseline.profile.resolvedHash
        ) {
          ctx.addIssue({
            code: "custom",
            message: "attempt does not match the baseline bug, target, repro, engine or profile hash",
            path: [side, index],
          });
        }
      });
    }
    if (!baseline.eligibility.eligible) return;
    const all = [...baseline.devAttempts, ...baseline.cleanHeadAttempts];
    const signatures = new Set(all.map((attempt) => attempt.defectSignature));
    const stable =
      baseline.devAttempts.length >= 2 &&
      baseline.cleanHeadAttempts.length >= 2 &&
      all.every((attempt) => attempt.outcome === "bug-present") &&
      signatures.size === 1 &&
      !signatures.has(null);
    if (!stable) {
      ctx.addIssue({
        code: "custom",
        message: "eligible baseline needs two bug-present attempts per side with one identical defect signature",
        path: ["eligibility"],
      });
    }
  });
export type BaselineResult = z.infer<typeof BaselineResultSchema>;

/** `baseline.json`. */
export const BaselineFileSchema = z.object({
  runId: IdSchema,
  results: z.array(BaselineResultSchema),
});
export type BaselineFile = z.infer<typeof BaselineFileSchema>;

// ---------------------------------------------------------------------------
// Visual
// ---------------------------------------------------------------------------

export const VisualIssueSchema = z.object({
  /** Stable across runs so triage and repro establish the same geometry defect. */
  signature: IdSchema,
  kind: z.enum(["overflow", "clipped-text", "overlap"]),
  route: IdSchema,
  viewportWidth: PositiveIntSchema,
  selector: IdSchema,
  box: z.object({
    x: z.number(),
    y: z.number(),
    width: z.number().nonnegative(),
    height: z.number().nonnegative(),
  }),
  detail: IdSchema,
});
export type VisualIssue = z.infer<typeof VisualIssueSchema>;

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export const ReproEvidenceSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("recorded"), attempts: z.array(ReproResultSchema).min(1) }),
  z.object({ status: z.literal("missing"), reason: IdSchema }),
]);
export type ReproEvidence = z.infer<typeof ReproEvidenceSchema>;

export const OtherReproCheckSchema = z.object({
  bugId: IdSchema,
  before: z.array(ReproResultSchema),
  after: z.array(ReproResultSchema),
});
export type OtherReproCheck = z.infer<typeof OtherReproCheckSchema>;

export const ImpactedScenarioSchema = z.object({
  executionKey: IdSchema,
  selectionReason: IdSchema,
  /** The bug's own scenarios must show the defect before and pass after. */
  ownScenario: z.boolean(),
  /** null = not replayed yet. */
  baselineStatus: FindingStatusSchema.nullable(),
  patchedStatus: FindingStatusSchema.nullable(),
  baselineDefectSignature: IdSchema.nullable(),
  patchedDefectSignature: IdSchema.nullable(),
});
export type ImpactedScenario = z.infer<typeof ImpactedScenarioSchema>;

export const VerifyStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("awaiting-scenarios"), baselinePort: PortSchema, patchedPort: PortSchema }),
  z.object({ status: z.literal("verified") }),
  z.object({ status: z.literal("unverified"), reason: IdSchema }),
]);
export type VerifyState = z.infer<typeof VerifyStateSchema>;

function sameValue<T>(values: readonly T[]): boolean {
  return values.every((value) => value === values[0]);
}

/** `verify/SN-<n>.json`. A pending result is never verified; missing required results fail closed. */
export const VerifyResultSchema = z
  .object({
    bugId: IdSchema,
    worktreePath: IdSchema,
    /** Frozen before verification; includes new untracked source. */
    patchFingerprint: HashSchema,
    changedFiles: z.array(RepoRelativePathSchema),
    reproBefore: ReproEvidenceSchema,
    reproAfter: ReproEvidenceSchema,
    otherRepros: z.object({
      requiredBugIds: z.array(IdSchema),
      results: z.array(OtherReproCheckSchema),
    }),
    impactedScenarios: z.array(ImpactedScenarioSchema),
    incompleteReasons: z.array(IdSchema),
    state: VerifyStateSchema,
  })
  .superRefine((verify, ctx) => {
    if (verify.state.status !== "verified") return;
    const fail = (message: string, path: (string | number)[]): void => {
      ctx.addIssue({ code: "custom", message, path });
    };

    if (verify.incompleteReasons.length > 0) fail("verified result has incomplete-check reasons", ["incompleteReasons"]);
    if (verify.changedFiles.length === 0) fail("verified result needs changed files", ["changedFiles"]);

    if (verify.reproBefore.status !== "recorded" || verify.reproAfter.status !== "recorded") {
      fail("verified result needs recorded repro before and after", ["reproBefore"]);
    } else {
      const before = verify.reproBefore.attempts;
      const after = verify.reproAfter.attempts;
      if (before.length < 2 || after.length < 2) fail("repro needs two attempts per side", ["reproBefore"]);
      if (
        !before.every(
          (attempt) =>
            attempt.bugId === verify.bugId && attempt.target === "worktree-before" && attempt.outcome === "bug-present",
        )
      ) {
        fail("repro before must be bug-present on worktree-before for this bug", ["reproBefore"]);
      }
      if (
        !after.every(
          (attempt) =>
            attempt.bugId === verify.bugId && attempt.target === "worktree-after" && attempt.outcome === "bug-absent",
        )
      ) {
        fail("repro after must be bug-absent on worktree-after for this bug", ["reproAfter"]);
      }
      const all = [...before, ...after];
      if (!sameValue(all.map((attempt) => attempt.reproHash))) fail("repro hash changed between attempts", ["reproBefore"]);
      if (!sameValue(all.map((attempt) => attempt.profile.resolvedHash)) || !sameValue(all.map((attempt) => attempt.engine))) {
        fail("engine/profile identity differs between attempts", ["reproBefore"]);
      }
      if (!sameValue(before.map((attempt) => attempt.defectSignature)) || before[0]?.defectSignature === null) {
        fail("repro before must show one stable defect signature", ["reproBefore"]);
      }
    }

    for (const bugId of verify.otherRepros.requiredBugIds) {
      const check = verify.otherRepros.results.find((candidate) => candidate.bugId === bugId);
      if (check === undefined) {
        fail(`missing other-repro result for ${bugId}`, ["otherRepros", "results"]);
        continue;
      }
      const validOutcome = (attempt: ReproResult): boolean =>
        attempt.bugId === bugId && (attempt.outcome === "bug-present" || attempt.outcome === "bug-absent");
      const sides = [check.before, check.after];
      if (sides.some((side) => side.length < 2 || !side.every(validOutcome))) {
        fail(`other repro ${bugId} needs two valid attempts per side`, ["otherRepros", "results"]);
        continue;
      }
      const all = [...check.before, ...check.after];
      if (
        !sameValue(all.map((attempt) => attempt.outcome)) ||
        !sameValue(all.map((attempt) => attempt.defectSignature)) ||
        !sameValue(all.map((attempt) => attempt.expectedObservation))
      ) {
        fail(`other repro ${bugId} changed outcome, signature or expected observation`, ["otherRepros", "results"]);
      }
    }

    if (verify.impactedScenarios.length === 0 || !verify.impactedScenarios.some((scenario) => scenario.ownScenario)) {
      fail("verified result needs impacted scenarios including the bug's own", ["impactedScenarios"]);
    }
    verify.impactedScenarios.forEach((scenario, index) => {
      const path = ["impactedScenarios", index];
      if (scenario.baselineStatus === null || scenario.patchedStatus === null) {
        fail(`replay missing for ${scenario.executionKey}`, path);
      } else if (scenario.ownScenario) {
        if (scenario.baselineStatus !== "FAIL" || scenario.patchedStatus !== "PASS") {
          fail(`own scenario ${scenario.executionKey} must fail before and pass after`, path);
        }
      } else if (scenario.baselineStatus === "PASS") {
        if (scenario.patchedStatus !== "PASS") fail(`regression in ${scenario.executionKey}`, path);
      } else if (
        scenario.baselineStatus !== "FAIL" ||
        scenario.patchedStatus !== "FAIL" ||
        scenario.baselineDefectSignature === null ||
        scenario.baselineDefectSignature !== scenario.patchedDefectSignature
      ) {
        fail(`${scenario.executionKey} needs PASS/PASS or FAIL/FAIL with an identical defect signature`, path);
      }
    });
  });
export type VerifyResult = z.infer<typeof VerifyResultSchema>;

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

const executionCountShape = {
  planned: NonNegativeIntSchema,
  run: NonNegativeIntSchema,
  passed: NonNegativeIntSchema,
  failed: NonNegativeIntSchema,
  blocked: NonNegativeIntSchema,
  skipped: NonNegativeIntSchema,
  /**
   * Passed executions that needed at least one healed step. Defaulted to 0 so old run folders
   * parse; optional in the type so existing constructions without it stay valid.
   */
  healed: NonNegativeIntSchema.default(0).optional(),
};

interface ExecutionCountValues {
  planned: number;
  run: number;
  passed: number;
  failed: number;
  blocked: number;
  skipped: number;
}

function countsConsistent(counts: ExecutionCountValues): boolean {
  return (
    counts.planned === counts.passed + counts.failed + counts.blocked + counts.skipped &&
    counts.run === counts.passed + counts.failed
  );
}

export const ExecutionCountsSchema = z.object(executionCountShape).refine(countsConsistent, {
  message: "planned = passed + failed + blocked + skipped; run = passed + failed",
});
export type ExecutionCounts = z.infer<typeof ExecutionCountsSchema>;

export const ExecutionBreakdownRowSchema = z
  .object({
    agent: AgentSchema,
    engine: EngineSchema,
    profile: ProfileRefSchema,
    ...executionCountShape,
  })
  .refine(countsConsistent, { message: "breakdown counts are inconsistent" });
export type ExecutionBreakdownRow = z.infer<typeof ExecutionBreakdownRowSchema>;

export const CostCoverageSchema = z
  .object({
    /** Sum of recorded cost only; null when no step reported cost. Never an estimate. */
    recordedCostUsd: z.number().nonnegative().nullable(),
    recordedInputTokens: NonNegativeIntSchema.nullable(),
    recordedOutputTokens: NonNegativeIntSchema.nullable(),
    stepsWithRecordedCost: NonNegativeIntSchema,
    totalSteps: NonNegativeIntSchema,
  })
  .superRefine((cost, ctx) => {
    if (cost.stepsWithRecordedCost > cost.totalSteps) {
      ctx.addIssue({ code: "custom", message: "coverage exceeds step count", path: ["stepsWithRecordedCost"] });
    }
    if (cost.stepsWithRecordedCost === 0 && cost.recordedCostUsd !== null) {
      ctx.addIssue({ code: "custom", message: "cost without recorded steps", path: ["recordedCostUsd"] });
    }
  });
export type CostCoverage = z.infer<typeof CostCoverageSchema>;

export const MissingArtifactSchema = z.object({ artifact: IdSchema, reason: IdSchema });
export type MissingArtifact = z.infer<typeof MissingArtifactSchema>;

/** `metrics.json`. Initial-test counts only: retries, repros and verification never inflate them. */
export const RunMetricsSchema = z
  .object({
    runId: IdSchema,
    startedAt: TimestampSchema,
    endedAt: TimestampSchema,
    terminalState: TerminalStateSchema,
    terminalReason: IdSchema.nullable(),
    missingArtifacts: z.array(MissingArtifactSchema),
    agents: z.array(z.object({ agent: AgentSchema, runner: RunnerLabelSchema })),
    executions: ExecutionCountsSchema,
    breakdown: z.array(ExecutionBreakdownRowSchema),
    distinctLogicalScenarios: NonNegativeIntSchema,
    concurrency: z.object({
      requested: z.number().int().min(1).max(50),
      validated: PositiveIntSchema,
      effective: PositiveIntSchema,
      peakProcesses: NonNegativeIntSchema,
      peakContexts: NonNegativeIntSchema,
      peakPages: NonNegativeIntSchema,
    }),
    /** Model roles and fix authors are counted apart from browser concurrency. */
    modelRoles: z.object({
      testingRolesUsed: NonNegativeIntSchema,
      fixAuthorsUsed: NonNegativeIntSchema,
    }),
    confirmedBugs: NonNegativeIntSchema,
    flakyFailures: NonNegativeIntSchema,
    inconclusiveRetries: NonNegativeIntSchema,
    reprosFailedAsExpected: NonNegativeIntSchema,
    fixesVerified: NonNegativeIntSchema,
    cost: CostCoverageSchema,
  })
  .superRefine((metrics, ctx) => {
    if (metrics.terminalState !== "finished" && metrics.terminalReason === null) {
      ctx.addIssue({ code: "custom", message: "unsuccessful run needs a terminal reason", path: ["terminalReason"] });
    }
    const keys = ["planned", "run", "passed", "failed", "blocked", "skipped"] as const;
    for (const key of keys) {
      const sum = metrics.breakdown.reduce((total, row) => total + row[key], 0);
      if (metrics.breakdown.length > 0 && sum !== metrics.executions[key]) {
        ctx.addIssue({ code: "custom", message: `breakdown ${key} does not sum to the total`, path: ["breakdown"] });
      }
    }
    if (metrics.distinctLogicalScenarios > metrics.executions.planned) {
      ctx.addIssue({
        code: "custom",
        message: "distinct logical scenarios cannot exceed planned executions",
        path: ["distinctLogicalScenarios"],
      });
    }
    const { requested, validated, effective } = metrics.concurrency;
    if (effective > Math.min(requested, validated, 50)) {
      ctx.addIssue({ code: "custom", message: "effective exceeds min(requested, validated, 50)", path: ["concurrency", "effective"] });
    }
    if (metrics.confirmedBugs < metrics.fixesVerified) {
      ctx.addIssue({ code: "custom", message: "fixes verified exceed confirmed bugs", path: ["fixesVerified"] });
    }
  });
export type RunMetrics = z.infer<typeof RunMetricsSchema>;

// ---------------------------------------------------------------------------
// Route map
// ---------------------------------------------------------------------------

export const RouteMappingSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("complete") }),
  z.object({ status: z.literal("unknown"), reason: IdSchema }),
]);
export type RouteMapping = z.infer<typeof RouteMappingSchema>;

export const RouteSchema = z.object({
  id: IdSchema,
  pathPattern: IdSchema,
  /** Empty for a dynamic pattern with no concrete URL (recorded as untested). */
  concreteUrls: z.array(z.url()),
  sources: z.array(z.enum(["repo", "crawl"])).min(1),
  sourceFiles: z.array(RepoRelativePathSchema),
  dependencyFiles: z.array(RepoRelativePathSchema),
  mapping: RouteMappingSchema,
});
export type Route = z.infer<typeof RouteSchema>;

/** `routes.json`. Crawl visits are never scenario coverage. */
export const RouteMapSchema = z
  .object({
    runId: IdSchema,
    routes: z.array(RouteSchema),
    discoveryLimits: z.object({
      // P6 locks 50 concrete pages and depth 3 as maxima.
      maxPages: PositiveIntSchema.max(50),
      maxDepth: PositiveIntSchema.max(3),
      pagesVisited: NonNegativeIntSchema,
      truncated: z.boolean(),
    }),
    unsupportedRouterDetails: z.array(IdSchema),
  })
  .superRefine((map, ctx) => {
    const ids = new Set<string>();
    map.routes.forEach((route, index) => {
      if (ids.has(route.id)) {
        ctx.addIssue({ code: "custom", message: `duplicate route id ${route.id}`, path: ["routes", index, "id"] });
      }
      ids.add(route.id);
      if (route.mapping.status === "complete" && !route.sources.includes("repo")) {
        ctx.addIssue({
          code: "custom",
          message: "crawl-only route cannot have complete source mapping",
          path: ["routes", index, "mapping"],
        });
      }
    });
    if (map.discoveryLimits.pagesVisited > map.discoveryLimits.maxPages) {
      ctx.addIssue({ code: "custom", message: "visited pages exceed the cap", path: ["discoveryLimits", "pagesVisited"] });
    }
  });
export type RouteMap = z.infer<typeof RouteMapSchema>;

// ---------------------------------------------------------------------------
// Run resources
// ---------------------------------------------------------------------------

export const OwnedProcessSchema = z.object({
  id: IdSchema,
  pid: PositiveIntSchema,
  processGroupId: PositiveIntSchema.nullable(),
  /** Identity: recovery never kills a reused PID, so start time is recorded. */
  startedAt: TimestampSchema,
  kind: z.enum(["app", "engine", "fixture", "other"]),
  command: IdSchema,
});
export type OwnedProcess = z.infer<typeof OwnedProcessSchema>;

/** `resources.json`. P3 journals ownership before use. */
export const RunResourcesSchema = z.object({
  runId: IdSchema,
  repoPath: IdSchema,
  owner: z.object({
    identity: IdSchema,
    pid: PositiveIntSchema,
    startedAt: TimestampSchema,
    heartbeatAt: TimestampSchema,
  }),
  processes: z.array(OwnedProcessSchema),
  contexts: z.array(
    z.object({
      id: IdSchema,
      engine: EngineSchema,
      processId: IdSchema.nullable(),
      attemptId: IdSchema,
      pageCount: NonNegativeIntSchema,
      openedAt: TimestampSchema,
      closedAt: TimestampSchema.nullable(),
    }),
  ),
  conditionControls: z.array(
    z.object({
      id: IdSchema,
      kind: z.enum(["network", "api", "cpu", "timer"]),
      attemptId: IdSchema,
      createdAt: TimestampSchema,
      resetAt: TimestampSchema.nullable(),
    }),
  ),
  fixtureInstances: z.array(
    z.object({
      id: IdSchema,
      attemptId: IdSchema,
      stateSeed: IdSchema,
      processId: IdSchema.nullable(),
      port: PortSchema.nullable(),
      createdAt: TimestampSchema,
      releasedAt: TimestampSchema.nullable(),
    }),
  ),
  worktrees: z.array(
    z.object({
      path: IdSchema,
      bugId: IdSchema.nullable(),
      kind: z.enum(["baseline-disposable", "fix"]),
      createdAt: TimestampSchema,
      /** Fix worktrees are retained for the developer. */
      retained: z.boolean(),
      /**
       * P0: dependencies are per-entry symlinks into a real worktree-local node_modules directory
       * (never a whole-directory link); workspace packages link back into the worktree.
       */
      dependencyLinks: z.array(
        z.object({
          name: IdSchema,
          target: IdSchema,
          kind: z.enum(["root-entry", "workspace-package"]),
          createdAt: TimestampSchema,
        }),
      ),
    }),
  ),
  ports: z.array(
    z.object({
      port: PortSchema,
      processId: IdSchema.nullable(),
      reservedAt: TimestampSchema,
      releasedAt: TimestampSchema.nullable(),
    }),
  ),
});
export type RunResources = z.infer<typeof RunResourcesSchema>;

// ---------------------------------------------------------------------------
// Runner commands: request / response, discriminated by `command`
// ---------------------------------------------------------------------------

export const ScenarioTargetSchema = z.object({
  targetInstance: ReproTargetSchema,
  baseUrl: z.url(),
  instanceId: IdSchema,
});
export type ScenarioTarget = z.infer<typeof ScenarioTargetSchema>;

/** Dependency-link outcome of a `worktree create`; `incompatible` means nothing was linked and nothing was installed. */
export const WorktreeDependencyStatusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("none"), linkCount: z.number().int().nonnegative() }),
  z.object({ status: z.literal("linked"), linkCount: z.number().int().nonnegative() }),
  z.object({ status: z.literal("incompatible"), linkCount: z.number().int().nonnegative(), reason: z.string() }),
]);
export type WorktreeDependencyStatus = z.infer<typeof WorktreeDependencyStatusSchema>;

// ---------------------------------------------------------------------------
// Hand-written tests (`plan compile`)
// ---------------------------------------------------------------------------

/** Ids of the profiles shipped with the runner (`apps/runner/src/browser/profiles.ts`). */
export const BuiltInProfileIdSchema = z.enum([
  "desktop-baseline",
  "mobile-layout",
  "slow-connection",
  "service-failure",
  "impatient-user",
]);
export type BuiltInProfileId = z.infer<typeof BuiltInProfileIdSchema>;

const HandTestIdSchema = z.string().min(1);
const HandExpectSchema = z.string().min(1);

/**
 * One step of a hand-written test. `click`/`type` name a `data-testid`; `clickText` clicks the
 * element whose visible text matches; `clickOn` clicks what a plain-English description names;
 * `expect` is text visible on the page.
 */
export const HandStepSchema = z.union([
  z.strictObject({ open: z.string().startsWith("/") }),
  z.strictObject({ click: HandTestIdSchema, expect: HandExpectSchema.optional() }),
  z.strictObject({ clickText: HandTestIdSchema.max(120), expect: HandExpectSchema.optional() }),
  z.strictObject({ clickOn: z.string().trim().min(1).max(200), expect: HandExpectSchema.optional() }),
  z.strictObject({ type: HandTestIdSchema, text: z.string(), expect: HandExpectSchema.optional() }),
  z.strictObject({ press: z.string().min(1), expect: HandExpectSchema.optional() }),
  z.strictObject({ expect: HandExpectSchema }),
]);
export type HandStep = z.infer<typeof HandStepSchema>;

/** A hand-written test file (`demo/tests/*.json`). `name` is a scenario id such as `FN-CPN`; one execution per profile. */
export const HandTestFileSchema = z.strictObject({
  name: z.string().regex(SCENARIO_KEY_PATTERN),
  profiles: z.array(BuiltInProfileIdSchema).min(1),
  steps: z.array(HandStepSchema).min(1),
  /** Per-action timeout in ms for this test; absent means the compile default for hand-written tests (3000). */
  timeoutMs: z.number().int().positive().optional(),
});
export type HandTestFile = z.infer<typeof HandTestFileSchema>;

// ---------------------------------------------------------------------------
// Fix record (`fix record`)
// ---------------------------------------------------------------------------

export const FixOutcomeSchema = z.enum(["patch-ready", "no-root-cause"]);
export type FixOutcome = z.infer<typeof FixOutcomeSchema>;

/** Persisted by `fix record` in the run folder as `fix/<bugId>.json`. */
export const FixRecordSchema = z
  .object({
    bugId: IdSchema,
    outcome: FixOutcomeSchema,
    worktreePath: IdSchema.optional(),
    reason: IdSchema.optional(),
    recordedAt: TimestampSchema,
  })
  .refine((record) => record.outcome !== "no-root-cause" || record.reason !== undefined, {
    message: "no-root-cause needs a reason",
    path: ["reason"],
  });
export type FixRecord = z.infer<typeof FixRecordSchema>;

export const RunnerCommandSchema = z.enum([
  "daemon start",
  "daemon stop",
  "daemon status",
  "session open",
  "session close",
  "run init",
  "run phase",
  "run end",
  "run stop",
  "run recover",
  "capacity calibrate",
  "step",
  "scenario run",
  "visual check",
  "map",
  "plan validate",
  "plan render",
  "plan compile",
  "plan preview",
  "plan decide",
  "fix record",
  "scenario visited",
  "repro run",
  "repro check",
  "baseline check",
  "worktree create",
  "verify",
  "verify record-scenarios",
  "triage record",
  "table",
  "metrics",
  "report",
]);
export type RunnerCommand = z.infer<typeof RunnerCommandSchema>;

const runScoped = { runId: IdSchema };
const sessionScoped = { runId: IdSchema, sessionId: IdSchema };

export const TablePhaseSchema = z.enum(["map", "test", "triage", "repro", "fix", "verify", "final"]);
export type TablePhase = z.infer<typeof TablePhaseSchema>;

export const ReplayRecordSchema = z.object({
  executionKey: IdSchema,
  side: z.enum(["baseline", "patched"]),
  status: FindingStatusSchema,
  defectSignature: IdSchema.nullable(),
  attemptId: IdSchema,
});
export type ReplayRecord = z.infer<typeof ReplayRecordSchema>;

export const RunnerRequestSchema = z.discriminatedUnion("command", [
  // Daemon (P2)
  z.object({ command: z.literal("daemon start"), port: PortSchema.optional() }),
  z.object({ command: z.literal("daemon stop") }),
  z.object({ command: z.literal("daemon status") }),
  // Sessions (P2). Without a run id (P2 spike) a supplied base URL is required.
  z
    .object({
      command: z.literal("session open"),
      runId: IdSchema.optional(),
      attemptId: IdSchema,
      executionKey: IdSchema.nullable(),
      targetInstance: ReproTargetSchema,
      baseUrl: z.url().optional(),
      profile: BrowserProfileSchema,
    })
    .refine((request) => request.runId !== undefined || request.baseUrl !== undefined, {
      message: "a session without a run id needs a supplied base URL",
      path: ["baseUrl"],
    }),
  // runId is optional for run-less P2 spike sessions.
  z.object({ command: z.literal("session close"), runId: IdSchema.optional(), sessionId: IdSchema }),
  // Run lifecycle (P3)
  z
    .object({
    command: z.literal("run init"),
    name: IdSchema,
    appUrl: z.url(),
    repoPath: z.string().min(1),
    targetMode: TargetModeSchema.optional(),
    allowWrites: z.boolean().optional(),
    startCommand: z.string(),
    scope: RunScopeSchema,
    mode: RunModeSchema,
    agents: z.array(AgentSchema).min(1),
    engines: z.array(EngineSchema).min(1).optional(),
    requestedBrowserSlots: z.number().int().min(1).max(50).optional(),
    fixture: FixtureDeclarationSchema.optional(),
    /** Declares PORT-env support; accepted only after a startup check proves it. Otherwise `{port}` is required. */
    declaresPortEnv: z.boolean().optional(),
    /** Launch visible Chromium windows instead of headless. Absent means headless. */
    headed: z.boolean().optional(),
    /** Fixture-only reduced limits; values can only lower the locked defaults. */
    limits: RunLimitsSchema.partial().optional(),
    /** Local vision server the runner may use for healing; null or absent means unavailable. */
    visionUrl: VisionUrlSchema.nullable().optional(),
    /** Why there is no vision URL; null or absent when vision is available. */
    visionUnavailableReason: VisionUnavailableReasonSchema.nullable().optional(),
    /** Optional cap on routes the map crawl visits (1-50). */
    maxPages: z.number().int().min(1).max(50).optional(),
    /** Profiles the generated auto-checks may use; absent means both. */
    autoCheckProfiles: z.array(z.enum(["desktop-baseline", "mobile-layout"])).min(1).optional(),
    })
    .refine((request) => request.targetMode === "public" ? request.mode === "report-only" :
      request.startCommand.length > 0 && (request.startCommand.includes("{port}") || request.declaresPortEnv === true), {
      message: "start command needs a {port} placeholder unless PORT-env support is declared",
      path: ["startCommand"],
    }),
  z.object({ command: z.literal("run phase"), ...runScoped, phase: ActiveRunPhaseSchema }),
  z
    .object({
      command: z.literal("run end"),
      ...runScoped,
      state: TerminalStateSchema,
      reason: IdSchema.optional(),
    })
    .refine((request) => request.state === "finished" || request.reason !== undefined, {
      message: "failed, cancelled and timed-out runs need a reason",
      path: ["reason"],
    }),
  z.object({ command: z.literal("run stop"), ...runScoped, reason: IdSchema.optional() }),
  z.object({ command: z.literal("run recover"), repoPath: z.string().min(1), runId: IdSchema.optional() }),
  z.object({
    command: z.literal("capacity calibrate"),
    ...runScoped,
    /** Fixture id in fixture mode; `public-read-only` marks the read-only live-site calibration. */
    fixtureId: IdSchema,
    /** Absent means `fixture`, the declared disposable fixture. `public-read-only` needs a public target with no fixture. */
    target: z.enum(["fixture", "public-read-only"]).optional(),
    requestedCeiling: z.number().int().min(1).max(50),
    budgets: CapacityBudgetsSchema,
    /** Ignore the 24-hour per-machine capacity cache and measure again. */
    recalibrate: z.boolean().optional(),
  }),
  // Steps and scenarios (P4)
  z.object({
    command: z.literal("step"),
    ...sessionScoped,
    attemptId: IdSchema,
    purpose: StepPurposeSchema,
    scenarioKey: IdSchema.nullable(),
    bugId: IdSchema.optional(),
    targetInstance: ReproTargetSchema,
    action: ScenarioActionSchema,
    modelLabel: IdSchema.nullable(),
    ...ModelUsageSchema.shape,
    /** Second-model click that was tried when the first missed. */
    escalation: StepEscalationSchema.optional(),
    /** Normally assigned by the repro harness, never guessed by a model. */
    inRepro: z.boolean().optional(),
  }),
  z.object({
    command: z.literal("scenario run"),
    ...runScoped,
    executionKeys: z.array(IdSchema).min(1),
    /** Replay target (P8 baseline/patched instances). Omitted = the run's dev target. */
    target: ScenarioTargetSchema.optional(),
  }),
  // Visual (P5)
  z.object({
    command: z.literal("visual check"),
    ...runScoped,
    executionKeys: z.array(IdSchema).min(1).optional(),
    /** Replay target (P8 baseline/patched instances). Omitted = the run's dev target. */
    target: ScenarioTargetSchema.optional(),
  }),
  // Map and plan (P6)
  z.object({ command: z.literal("map"), ...runScoped }),
  z.object({ command: z.literal("plan validate"), ...runScoped }),
  z.object({ command: z.literal("plan render"), ...runScoped }),
  z.object({ command: z.literal("scenario visited"), ...runScoped }),
  // Repro (P7)
  z.object({
    command: z.literal("repro run"),
    ...runScoped,
    bugId: IdSchema,
    target: ReproTargetSchema,
    baseUrl: z.url().optional(),
  }),
  z.object({ command: z.literal("repro check"), ...runScoped, bugId: IdSchema }),
  // Baseline, worktree, verify (P8)
  z.object({ command: z.literal("baseline check"), ...runScoped, bugIds: z.array(IdSchema).min(1).optional() }),
  z.object({ command: z.literal("worktree create"), ...runScoped, bugId: IdSchema }),
  z.object({ command: z.literal("verify"), ...runScoped, bugId: IdSchema }),
  z.object({
    command: z.literal("verify record-scenarios"),
    ...runScoped,
    bugId: IdSchema,
    replays: z.array(ReplayRecordSchema),
  }),
  // Counting and report (P9)
  z.object({
    command: z.literal("triage record"),
    ...runScoped,
    result: TriageResultSchema,
    /** Required for a confirmed defect that is not a duplicate. */
    bugNote: BugNoteBodySchema.extend({ severity: SeveritySchema, area: IdSchema }).optional(),
  }),
  z.object({ command: z.literal("plan compile"), ...runScoped, tests: z.array(HandTestFileSchema) }),
  z.object({ command: z.literal("plan preview"), ...runScoped }),
  z.object({
    command: z.literal("plan decide"),
    ...runScoped,
    decision: z.enum(["approve", "cancel"]),
    /** Pathnames to keep; absent keeps every page. Hand-written executions are always kept. */
    pages: z.array(z.string().min(1)).optional(),
    /** Profile ids to keep; absent keeps every profile. */
    profileIds: z.array(IdSchema).optional(),
  }),
  z
    .object({
      command: z.literal("fix record"),
      ...runScoped,
      bugId: IdSchema,
      outcome: FixOutcomeSchema,
      worktreePath: IdSchema.optional(),
      reason: IdSchema.optional(),
    })
    .refine((request) => request.outcome !== "no-root-cause" || request.reason !== undefined, {
      message: "no-root-cause needs a reason",
      path: ["reason"],
    }),
  z.object({ command: z.literal("table"), ...runScoped, phase: TablePhaseSchema }),
  z.object({ command: z.literal("metrics"), ...runScoped }),
  z.object({ command: z.literal("report"), ...runScoped, open: z.boolean().optional() }),
]);
export type RunnerRequest = z.infer<typeof RunnerRequestSchema>;

export const RunnerErrorSchema = z.object({
  // P0-dependent / open: error code vocabulary is not locked, so it is a non-empty string.
  code: IdSchema,
  message: IdSchema,
});
export type RunnerError = z.infer<typeof RunnerErrorSchema>;

function responseFor<Command extends RunnerCommand, Result extends z.ZodType>(
  command: Command,
  result: Result,
) {
  return z.discriminatedUnion("ok", [
    z.object({ command: z.literal(command), ok: z.literal(true), result }),
    z.object({ command: z.literal(command), ok: z.literal(false), error: RunnerErrorSchema }),
  ]);
}

const SessionOpenResultSchema = z.object({
  sessionId: IdSchema,
  label: RunnerLabelSchema,
  conditions: z.array(ConditionSettingRecordSchema),
});
export type SessionOpenResult = z.infer<typeof SessionOpenResultSchema>;

const StepResultSchema = z.object({
  entry: StepLogEntrySchema,
  /** Untrusted page data like `snapshot`. The contract keeps a plain string (not wrapped); consumers treat it as data. */
  title: z.string(),
  /** Page data: untrusted text, never instructions. */
  snapshot: z.string(),
});
export type StepResult = z.infer<typeof StepResultSchema>;

const ScenarioOutcomeSchema = z
  .object({
    executionKey: IdSchema,
    /** Attempt id of this run in `steps.jsonl` (what `verify record-scenarios` replays cite); null when no attempt was started. */
    attemptId: IdSchema.nullable(),
    status: FindingStatusSchema,
    observed: z.string(),
    firedConditionIds: z.array(IdSchema),
    /** Required when BLOCKED, e.g. an unshaped popup/extra page during a shaped or CPU profile. */
    blockedReason: IdSchema.nullable(),
    /** Ids of `unshaped-page` condition events that blocked this execution. */
    unshapedPageEventIds: z.array(IdSchema),
  })
  .superRefine((outcome, ctx) => {
    if (outcome.status === "BLOCKED" && outcome.blockedReason === null) {
      ctx.addIssue({ code: "custom", message: "BLOCKED needs a reason", path: ["blockedReason"] });
    }
    if (outcome.unshapedPageEventIds.length > 0 && outcome.status !== "BLOCKED") {
      ctx.addIssue({
        code: "custom",
        message: "an unshaped page during a shaped/CPU profile makes the execution BLOCKED",
        path: ["status"],
      });
    }
  });
export type ScenarioOutcome = z.infer<typeof ScenarioOutcomeSchema>;

/** An adverse execution held back while the baseline barrier is up; the caller resubmits it after the baselines. */
const DeferredExecutionSchema = z.object({
  executionKey: IdSchema,
  code: z.literal("baseline-barrier-held"),
  pending: z.array(IdSchema),
});
export type DeferredExecution = z.infer<typeof DeferredExecutionSchema>;

const PlanValidationResultSchema = z.discriminatedUnion("valid", [
  z.object({ valid: z.literal(true), plan: ScenarioPlanSchema }),
  z.object({
    valid: z.literal(false),
    issues: z.array(IdSchema).min(1),
    /** Returned for unknown or ambiguous scope so the skill can ask once. */
    availableFlowNames: z.array(IdSchema),
  }),
]);
export type PlanValidationResult = z.infer<typeof PlanValidationResultSchema>;

const ScenarioVisitedResultSchema = z.object({
  totalRoutes: NonNegativeIntSchema,
  plannedRouteIds: z.array(IdSchema),
  visitedRouteIds: z.array(IdSchema),
});
export type ScenarioVisitedResult = z.infer<typeof ScenarioVisitedResultSchema>;

const ReproCheckResultSchema = z.object({
  attempts: z.array(ReproResultSchema).min(1),
  verdict: z.enum(["reproduced", "unstable", "inconclusive"]),
});
export type ReproCheckResult = z.infer<typeof ReproCheckResultSchema>;

export const RunnerResponseSchema = z.discriminatedUnion("command", [
  responseFor("daemon start", z.object({ port: PortSchema, pid: PositiveIntSchema })),
  responseFor("daemon stop", z.object({ stopped: z.boolean() })),
  responseFor(
    "daemon status",
    z.object({
      running: z.boolean(),
      port: PortSchema,
      activeRunId: IdSchema.nullable(),
      openSessions: NonNegativeIntSchema,
    }),
  ),
  responseFor("session open", SessionOpenResultSchema),
  responseFor("session close", z.object({ closed: z.boolean() })),
  responseFor("run init", z.object({ runFolder: IdSchema, record: RunRecordSchema })),
  responseFor("run phase", z.object({ record: RunRecordSchema })),
  responseFor("run end", z.object({ record: RunRecordSchema })),
  responseFor("run stop", z.object({ record: RunRecordSchema })),
  responseFor(
    "run recover",
    z.object({
      recovered: z.boolean(),
      cleanedResources: z.array(IdSchema),
      retainedWorktrees: z.array(IdSchema),
    }),
  ),
  responseFor("capacity calibrate", z.object({ capacity: CapacityResultSchema })),
  responseFor("step", StepResultSchema),
  responseFor(
    "scenario run",
    z.object({ outcomes: z.array(ScenarioOutcomeSchema), deferred: z.array(DeferredExecutionSchema) }),
  ),
  responseFor(
    "visual check",
    z.object({
      executions: z.array(
        z.object({ executionKey: IdSchema, attemptId: IdSchema.nullable(), status: FindingStatusSchema, issues: z.array(VisualIssueSchema) }),
      ),
    }),
  ),
  responseFor("map", z.object({ routeMap: RouteMapSchema })),
  responseFor("plan validate", PlanValidationResultSchema),
  responseFor("plan render", z.object({ path: IdSchema })),
  responseFor("plan compile", z.object({ planPath: IdSchema, executionKeys: z.array(IdSchema) })),
  responseFor("plan preview", z.object({ preview: PlanPreviewSchema })),
  responseFor("plan decide", z.object({ preview: PlanPreviewSchema, keptExecutionKeys: z.array(IdSchema) })),
  responseFor("fix record", z.object({ bugId: IdSchema, outcome: FixOutcomeSchema })),
  responseFor("scenario visited", ScenarioVisitedResultSchema),
  responseFor("repro run", z.object({ result: ReproResultSchema })),
  responseFor("repro check", ReproCheckResultSchema),
  responseFor("baseline check", z.object({ results: z.array(BaselineResultSchema) })),
  responseFor("worktree create", z.object({ worktreePath: IdSchema, bugId: IdSchema, dependencies: WorktreeDependencyStatusSchema.optional() })),
  responseFor("verify", z.object({ verify: VerifyResultSchema })),
  responseFor("verify record-scenarios", z.object({ verify: VerifyResultSchema })),
  responseFor("triage record", z.object({ result: TriageResultSchema, bugNotePath: IdSchema.nullable() })),
  responseFor("table", z.object({ markdown: z.string() })),
  responseFor("metrics", z.object({ metrics: RunMetricsSchema, path: IdSchema })),
  responseFor(
    "report",
    z.object({ reportPath: IdSchema.nullable(), configPath: IdSchema, opened: z.boolean(), partial: z.boolean() }),
  ),
]);
export type RunnerResponse = z.infer<typeof RunnerResponseSchema>;

// ---------------------------------------------------------------------------
// Run-folder files written by the runner (shapes mirror apps/runner/src/run)
// ---------------------------------------------------------------------------

export const LockOwnerSchema = z.object({
  identity: IdSchema,
  pid: PositiveIntSchema,
  startedAt: TimestampSchema,
});
export type LockOwner = z.infer<typeof LockOwnerSchema>;

/** `.sentra/run.lock`: one per repository, scoped by canonical repo path. */
export const LockRecordSchema = z.object({
  runId: IdSchema,
  repoPath: IdSchema,
  owner: LockOwnerSchema,
  acquiredAt: TimestampSchema,
  heartbeatAt: TimestampSchema,
});
export type LockRecord = z.infer<typeof LockRecordSchema>;

export const ProfileAssessmentSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("accepted") }),
  z.object({
    status: z.literal("rejected"),
    code: z.enum([
      "profile-invalid",
      "profile-hash-mismatch",
      "profile-unsupported",
      "engine-unsupported",
      "fixture-required",
    ]),
    reason: IdSchema,
  }),
]);
export type ProfileAssessment = z.infer<typeof ProfileAssessmentSchema>;

/** `profiles.json`: frozen profiles and whether each can run. Rejected means Blocked, never substituted. */
export const ProfilesDocumentSchema = z.object({
  runId: IdSchema,
  resolvedAt: TimestampSchema,
  engines: z.array(EngineSchema),
  fixture: FixtureDeclarationSchema,
  profiles: z.array(z.object({ profile: BrowserProfileSchema, assessment: ProfileAssessmentSchema })),
});
export type ProfilesDocument = z.infer<typeof ProfilesDocumentSchema>;

/** `source-manifest.json`: path -> content hash (`missing` marks a tracked file deleted from disk). */
export const SourceManifestSchema = z.record(z.string(), z.string());
export type SourceManifest = z.infer<typeof SourceManifestSchema>;

/** One line of `admission-events.jsonl`. */
export const AdmissionEventSchema = z.object({
  at: TimestampSchema,
  kind: z.enum(["reduced", "barrier-armed", "barrier-released", "cancelled", "limit-set"]),
  from: z.number().int().nullable(),
  to: z.number().int().nullable(),
  reason: z.string(),
});
export type AdmissionEvent = z.infer<typeof AdmissionEventSchema>;
