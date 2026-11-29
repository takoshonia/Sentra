import type {
  BrowserProfile,
  Engine,
  FixtureDeclaration,
  ProfileRef,
  RunLimits,
  RunnerCommand,
  RunnerRequest,
  TargetMode,
} from "@sentra/contracts";
import { allowsTargetHost, publicSlotCap } from "@sentra/contracts";
import { assessProfile, listBuiltInProfiles, SUPPORTED_ENGINES } from "../browser/profiles";
import type { ProfileAssessment } from "../browser/profiles";
import { resolveRunLimits } from "./limits";
import type { Failure } from "./outcome";
import { failure } from "./outcome";
import { isSafeRunName } from "./run-folder";

/** The PRD wording a second `/sentra` in the same repository gets. */
export const REPO_RUN_IN_PROGRESS_MESSAGE = "A run is already in progress in this repo";

export type RunInitRequest = Extract<RunnerRequest, { command: Extract<RunnerCommand, "run init"> }>;

/** A `run init` request after validation, with defaults applied. */
export interface ValidatedInit {
  name: string;
  appUrl: URL;
  targetMode: TargetMode;
  allowWrites: boolean;
  /** Explicit port of the app URL; the start command receives it. 0 for a public target, which starts no app. */
  port: number;
  engines: Engine[];
  requestedBrowserSlots: number;
  fixture: FixtureDeclaration;
  limits: RunLimits;
  declaresPortEnv: boolean;
  headed: boolean;
  /** Optional crawl cap from `run init`; absent keeps the target's own limit. */
  maxPages: number | undefined;
  /** Profiles the generated auto-checks may use; undefined means both. */
  autoCheckProfiles: Array<"desktop-baseline" | "mobile-layout"> | undefined;
}

export type ValidateInitResult = { ok: true; value: ValidatedInit } | Failure;

/** Everything checkable without touching the repository or the app. Order follows the PRD: host first. */
export function validateInitRequest({ request }: { request: RunInitRequest }): ValidateInitResult {
  const appUrl = new URL(request.appUrl);
  const targetMode = request.targetMode ?? "local";
  if (!allowsTargetHost({ hostname: appUrl.hostname, targetMode })) {
    return failure({ code: "host-not-local", message: "Sentra only tests local apps" });
  }
  if (appUrl.protocol !== "http:" && appUrl.protocol !== "https:") {
    return failure({ code: "invalid-request", message: `app URL must be http or https, got ${appUrl.protocol}` });
  }
  if (targetMode === "public") {
    if (request.mode !== "report-only") {
      return failure({ code: "invalid-request", message: "public targets start no app and run no fixes: mode must be report-only" });
    }
    const allowWrites = request.allowWrites === true;
    const slotCap = publicSlotCap({ allowWrites });
    if ((request.requestedBrowserSlots ?? 1) > slotCap) {
      return failure({
        code: "invalid-request",
        message: `a public target runs at most ${slotCap} browser slots (${allowWrites ? "writes enabled" : "read-only"}); raise it only for a local run`,
      });
    }
    if (request.startCommand !== "") {
      return failure({ code: "invalid-request", message: "a public target is already running: startCommand must be empty" });
    }
  } else {
    if (appUrl.port === "") {
      return failure({ code: "invalid-request", message: "app URL needs an explicit port; the start command receives it" });
    }
    if (request.startCommand.trim() === "") {
      return failure({ code: "invalid-request", message: "a local target needs a start command" });
    }
  }
  if (!isSafeRunName(request.name)) {
    return failure({
      code: "invalid-request",
      message: "run name becomes a folder name: use letters, digits, '.', '_' or '-' (max 64, starting with a letter or digit)",
    });
  }
  const engines = request.engines ?? ["chromium"];
  const unsupported = engines.filter((engine) => !SUPPORTED_ENGINES.includes(engine));
  if (unsupported.length > 0) {
    return failure({
      code: "engine-unsupported",
      message: `engine ${unsupported.join(", ")} is not available in this runner (Chromium only until P13); not substituted`,
    });
  }
  let limits: RunLimits;
  try {
    limits = resolveRunLimits({ overrides: request.limits });
  } catch (error) {
    return failure({ code: "invalid-request", message: `limits can only be lowered: ${error instanceof Error ? error.message : String(error)}` });
  }
  return {
    ok: true,
    value: {
      name: request.name,
      appUrl,
      targetMode,
      allowWrites: request.allowWrites === true,
      port: appUrl.port === "" ? 0 : Number(appUrl.port),
      engines,
      requestedBrowserSlots: request.requestedBrowserSlots ?? 1,
      fixture: request.fixture ?? { declared: false },
      limits,
      declaresPortEnv: request.declaresPortEnv === true,
      headed: request.headed === true,
      maxPages: request.maxPages,
      autoCheckProfiles: request.autoCheckProfiles,
    },
  };
}

/** `profiles.json`: the frozen profiles and whether each can run in this run. Rejected is Blocked, never substituted. */
export interface ProfileEntry {
  profile: BrowserProfile;
  assessment: ProfileAssessment;
}

export interface ProfilesDocument {
  runId: string;
  resolvedAt: string;
  engines: Engine[];
  fixture: FixtureDeclaration;
  profiles: ProfileEntry[];
}

export interface ResolvedProfiles {
  refs: ProfileRef[];
  entries: ProfileEntry[];
}

/** The five built-in profiles, frozen, each assessed against the run's fixture declaration. */
export function resolveRunProfiles({ fixture, targetMode }: { fixture: FixtureDeclaration; targetMode: TargetMode }): ResolvedProfiles {
  const entries = listBuiltInProfiles().map((profile): ProfileEntry => ({ profile, assessment: assessProfile({ profile, fixture, targetMode }) }));
  return {
    refs: entries.map(({ profile }) => ({ id: profile.id, revision: profile.revision, resolvedHash: profile.resolvedHash })),
    entries,
  };
}

/** `{port}` anywhere in the command becomes the app port; PORT is always exported as well. */
export function usesPortPlaceholder({ command }: { command: string }): boolean {
  return command.includes("{port}");
}
