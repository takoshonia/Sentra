import type { LocalRunArgs } from "./commands/local-run";
import type { ModelCommand } from "./commands/model";

/**
 * argv of the `sentra` binary, parsed without a dependency: the same `--name value` and
 * `--name=value` forms as the runner's test command. `runner` passes every later word through.
 */

export const USAGE = `usage: sentra [command] [options]

Commands:
  (no command)   Test the app in this repository as the configured customer types.
  model install  Download the vision model for this machine (about 2.1 GB).
  model status   Show whether the vision model is installed, its size and its path.
  model remove   Delete the downloaded vision model.
  ci             Run in GitHub Actions: pull_request, or issue_comment for @sentra commands.
  gate           Check an @sentra comment before checkout (issue_comment events).
  init github    Write .github/workflows/sentra.yml; pass --force to replace it.
  init claude    Write the /sentra Claude Code skill to .claude/skills/sentra; pass --force to replace it.
  runner <command words> [--key value ...] [--json <object|@file|->]
                 Run a verification-runner command (daemon start, run init, map, table, ...);
                 \`sentra runner --help\` lists them. Used by the /sentra skill.
  --version      Print the version.
  --help         Print this help.

Options of the local run:
  --url <url>    Test an app or a deployed URL; start nothing.
  --once         Run once and exit; do not keep the dashboard open.
  --slots <n>    Browser sessions to run at once, 1-8. Default 4; a live site gets at most 4,
                 or 2 with --allow-writes. SENTRA_SLOTS sets the default.
  --max-pages <n> Pages a URL run discovers and checks, 1-50. Default 20.
  --profiles <list> Customer types to test, comma-separated: desktop, mobile. Default both.
  --headed       Show the browser windows while the tests run.
  --no-open      Do not open the dashboard in the default browser.
  --no-ai        Do not download or start the vision model (same as "localModel": "off").
  --recalibrate  Measure browser capacity again.
  --yes          Ownership confirmation for a non-interactive live-site run.
  --allow-writes Allow writes to the target origin on a live site.`;

const LOCAL_VALUE_FLAGS: readonly string[] = ["url", "slots", "max-pages", "profiles"];
const LOCAL_BOOLEAN_FLAGS: readonly string[] = ["once", "headed", "no-open", "no-ai", "recalibrate", "yes", "allow-writes"];

/** `--slots` and `SENTRA_SLOTS` bounds; a live site is capped lower by `resolveSlots`. */
export const MIN_SLOTS = 1;
export const MAX_SLOTS = 8;
export const DEFAULT_SLOTS = 4;
export const PUBLIC_READ_ONLY_SLOTS = 4;
export const PUBLIC_WRITE_SLOTS = 2;
export const SLOTS_ENV = "SENTRA_SLOTS";

/** `--max-pages` bounds and default for a URL run's auto-check crawl. */
export const MIN_MAX_PAGES = 1;
export const MAX_MAX_PAGES = 50;
export const DEFAULT_MAX_PAGES = 20;

/** `--profiles` aliases, mapped to the built-in profile ids the runner freezes into the plan. */
export type CliProfileAlias = "desktop" | "mobile";
export type CliProfileId = "desktop-baseline" | "mobile-layout";

const PROFILE_ID_BY_ALIAS: Record<CliProfileAlias, CliProfileId> = {
  desktop: "desktop-baseline",
  mobile: "mobile-layout",
};

export const DEFAULT_CLI_PROFILES: readonly CliProfileId[] = ["desktop-baseline", "mobile-layout"];

const NO_AI_WITH_CI_MESSAGE =
  "ci has no --no-ai; set \"ai\": { \"localModel\": \"off\" } in sentra.config.json instead.";

const MODEL_TARGETS: readonly ModelCommand["kind"][] = ["install", "status", "remove"];

function isModelTarget(word: string): word is ModelCommand["kind"] {
  return MODEL_TARGETS.some((target) => target === word);
}

export type Command =
  | { kind: "local"; args: LocalRunArgs; noAi: boolean }
  | { kind: "ci" }
  | { kind: "gate" }
  | { kind: "model"; command: ModelCommand }
  | { kind: "init-github"; force: boolean }
  | { kind: "init-claude"; force: boolean }
  | { kind: "runner"; args: readonly string[] }
  | { kind: "version" }
  | { kind: "help" };

export type ParseResult = { kind: "ok"; command: Command } | { kind: "error"; message: string };

type ParseLocalResult = { kind: "ok"; args: LocalRunArgs; noAi: boolean } | { kind: "error"; message: string };

interface ParseLocalParams {
  argv: readonly string[];
}

interface ParseInitParams {
  argv: readonly string[];
}

interface ParseModelParams {
  argv: readonly string[];
}

function isSlotCount({ slots }: { slots: number }): boolean {
  return Number.isInteger(slots) && slots >= MIN_SLOTS && slots <= MAX_SLOTS;
}

function isMaxPages({ maxPages }: { maxPages: number }): boolean {
  return Number.isInteger(maxPages) && maxPages >= MIN_MAX_PAGES && maxPages <= MAX_MAX_PAGES;
}

type ParseProfilesResult = { kind: "ok"; profiles: CliProfileId[] } | { kind: "error"; message: string };

/** `desktop,mobile` to built-in profile ids, first-seen order. Empty, unknown and repeated aliases are errors. */
function parseProfiles({ value }: { value: string }): ParseProfilesResult {
  if (value.trim() === "") {
    return { kind: "error", message: "--profiles needs at least one of desktop or mobile, got: (empty)" };
  }
  const profiles: CliProfileId[] = [];
  for (const token of value.split(",").map((part) => part.trim())) {
    if (token === "") {
      return { kind: "error", message: `--profiles contains an empty value, got: ${value}` };
    }
    if (token !== "desktop" && token !== "mobile") {
      return { kind: "error", message: `--profiles only accepts desktop or mobile, got: ${token}` };
    }
    const profileId = PROFILE_ID_BY_ALIAS[token];
    if (profiles.includes(profileId)) {
      return { kind: "error", message: `--profiles lists ${token} twice` };
    }
    profiles.push(profileId);
  }
  return { kind: "ok", profiles };
}

function invalidSlotsMessage({ source, value }: { source: string; value: string }): string {
  return `${source} must be an integer ${MIN_SLOTS}-${MAX_SLOTS}, got: ${value}`;
}

export interface ResolveSlotsParams {
  /** Validated `--slots`; null when the flag is absent. */
  flag: number | null;
  /** Raw `SENTRA_SLOTS`, if the environment sets it. */
  env: string | undefined;
  /** A deployed site is shared: read-only 4 slots, 2 with `--allow-writes`. */
  publicRun: boolean;
  allowWrites: boolean;
}

export interface ResolvedSlots {
  slots: number;
  source: "flag" | "env" | "default";
}

export type ResolveSlotsResult = { kind: "ok"; resolution: ResolvedSlots } | { kind: "error"; message: string };

/**
 * Browser slots for a run: `--slots`, then `SENTRA_SLOTS`, then the default of 4. A public run is
 * capped at 4, or 2 when it may write, whatever the flag or environment asks for. Local runs honour
 * the whole 1-8 range.
 */
export function resolveSlots({ flag, env, publicRun, allowWrites }: ResolveSlotsParams): ResolveSlotsResult {
  let chosen: number;
  let source: ResolvedSlots["source"];
  if (flag !== null) {
    chosen = flag;
    source = "flag";
  } else if (env !== undefined) {
    chosen = Number(env);
    if (env.trim() === "" || !isSlotCount({ slots: chosen })) {
      return { kind: "error", message: invalidSlotsMessage({ source: SLOTS_ENV, value: env }) };
    }
    source = "env";
  } else {
    chosen = publicRun && allowWrites ? PUBLIC_WRITE_SLOTS : DEFAULT_SLOTS;
    source = "default";
  }
  const cap = publicRun ? (allowWrites ? PUBLIC_WRITE_SLOTS : PUBLIC_READ_ONLY_SLOTS) : MAX_SLOTS;
  return { kind: "ok", resolution: { slots: Math.min(chosen, cap), source } };
}

function parseLocalArgs({ argv }: ParseLocalParams): ParseLocalResult {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index] ?? "";
    if (!word.startsWith("--")) {
      return { kind: "error", message: `unknown argument: ${word}` };
    }
    const [name = "", inlineValue] = word.slice(2).split("=", 2) as [string, string | undefined];
    if (LOCAL_BOOLEAN_FLAGS.includes(name) && inlineValue === undefined) {
      flags.set(name, "true");
      continue;
    }
    if (!LOCAL_VALUE_FLAGS.includes(name)) {
      return { kind: "error", message: `unknown option: --${name}` };
    }
    const value = inlineValue ?? argv[(index += 1)];
    if (value === undefined) {
      return { kind: "error", message: `--${name} needs a value` };
    }
    flags.set(name, value);
  }
  const slotsRaw = flags.get("slots");
  const slots = slotsRaw === undefined ? null : Number(slotsRaw);
  if (slots !== null && !isSlotCount({ slots })) {
    return { kind: "error", message: invalidSlotsMessage({ source: "--slots", value: slotsRaw ?? "" }) };
  }
  const maxPagesRaw = flags.get("max-pages");
  const maxPages = maxPagesRaw === undefined ? DEFAULT_MAX_PAGES : Number(maxPagesRaw);
  if (!isMaxPages({ maxPages })) {
    return { kind: "error", message: `--max-pages must be an integer ${MIN_MAX_PAGES}-${MAX_MAX_PAGES}, got: ${maxPagesRaw ?? ""}` };
  }
  const profilesRaw = flags.get("profiles");
  const profiles =
    profilesRaw === undefined
      ? ({ kind: "ok", profiles: [...DEFAULT_CLI_PROFILES] } satisfies ParseProfilesResult)
      : parseProfiles({ value: profilesRaw });
  if (profiles.kind === "error") {
    return { kind: "error", message: profiles.message };
  }
  return {
    kind: "ok",
    args: {
      url: flags.get("url") ?? null,
      slots,
      maxPages,
      profiles: profiles.profiles,
      once: flags.has("once"),
      headed: flags.has("headed"),
      open: !flags.has("no-open"),
      recalibrate: flags.has("recalibrate"),
      yes: flags.has("yes"),
      allowWrites: flags.has("allow-writes"),
    },
    noAi: flags.has("no-ai"),
  };
}

function parseInitArgs({ argv }: ParseInitParams): ParseResult {
  const [target = ""] = argv;
  if (target !== "github" && target !== "claude") {
    return { kind: "error", message: "init needs a target: `github` or `claude`" };
  }
  const rest = argv.slice(1);
  const unknown = rest.filter((word) => word !== "--force");
  if (unknown.length > 0) {
    return { kind: "error", message: `unknown option for init ${target}: ${unknown.join(", ")}` };
  }
  const force = rest.length > 0;
  return { kind: "ok", command: target === "github" ? { kind: "init-github", force } : { kind: "init-claude", force } };
}

/** `model install`, `model status`, `model remove`: one target, no options. */
function parseModelArgs({ argv }: ParseModelParams): ParseResult {
  const [target = "", ...rest] = argv;
  if (target === "") {
    return { kind: "error", message: `model needs a target: ${MODEL_TARGETS.join(", ")}` };
  }
  if (!isModelTarget(target)) {
    return { kind: "error", message: `unknown model command: ${target}` };
  }
  if (rest.length > 0) {
    return { kind: "error", message: `model ${target} takes no arguments` };
  }
  return { kind: "ok", command: { kind: "model", command: { kind: target } } };
}

export interface ParseInvocationParams {
  argv: readonly string[];
}

export function parseInvocation({ argv }: ParseInvocationParams): ParseResult {
  const [first = ""] = argv;
  if (first === "") {
    return {
      kind: "ok",
      command: {
        kind: "local",
        args: {
          url: null,
          slots: null,
          maxPages: DEFAULT_MAX_PAGES,
          profiles: [...DEFAULT_CLI_PROFILES],
          once: false,
          headed: false,
          open: true,
          recalibrate: false,
          yes: false,
          allowWrites: false,
        },
        noAi: false,
      },
    };
  }
  if (first === "--version") {
    return argv.length === 1
      ? { kind: "ok", command: { kind: "version" } }
      : { kind: "error", message: "--version takes no arguments" };
  }
  if (first === "--help") {
    return argv.length === 1
      ? { kind: "ok", command: { kind: "help" } }
      : { kind: "error", message: "--help takes no arguments" };
  }
  if (first.startsWith("--")) {
    const parsed = parseLocalArgs({ argv });
    return parsed.kind === "ok" ? { kind: "ok", command: { kind: "local", args: parsed.args, noAi: parsed.noAi } } : parsed;
  }
  if (first === "ci" || first === "gate") {
    if (argv.includes("--no-ai")) {
      return { kind: "error", message: NO_AI_WITH_CI_MESSAGE };
    }
    if (argv.length > 1) {
      return { kind: "error", message: `${first} takes no arguments` };
    }
    return { kind: "ok", command: { kind: first } };
  }
  if (first === "model") {
    return parseModelArgs({ argv: argv.slice(1) });
  }
  if (first === "init") {
    return parseInitArgs({ argv: argv.slice(1) });
  }
  if (first === "runner") {
    return { kind: "ok", command: { kind: "runner", args: argv.slice(1) } };
  }
  return { kind: "error", message: `unknown command: ${first}` };
}
