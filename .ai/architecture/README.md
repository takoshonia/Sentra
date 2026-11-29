# Sentra architecture

v0: basics only. **Decided** is agreed. **Open** is deliberately undecided: do not assume an answer, ask or propose one. Add a section here when a decision lands, and an ADR (`.ai/templates/adr.md`) when the reason is not obvious.

## Loop

find → collect evidence → reproduce → root cause → fix → verify

A run takes a local repo path, the app's URL and its start command (`RunInput` in `packages/contracts`).

## Decided

The `/sentra` run decisions below are accepted design for `docs/sentra-run/`. Rows marked **Implemented** have evidence linked in the row; rows still marked Planned are not claimed. Status as of 2026-11-28: P0-P10 (including P8-A and P8-B) are implemented in `apps/runner`, `packages/contracts` and `.ai/skills/sentra`; P11 (controlled integration and the target app run) was dropped and P13 skipped. No end-to-end run and no real target-app run has been proven. Typechecking and per-phase smoke runs are the evidence; the unit tests are written but have not been run.

| Area | Decision | Why |
|---|---|---|
| Entry point | `/sentra` inside a Claude Code session orchestrates the whole run (`.ai/skills/sentra`). The dashboard and the API are optional viewers | No infrastructure for the developer to run; the session already has agents, worktrees and a browser |
| Report | One local HTML file built by the `qa-run-report` script from findings tables, screenshots and bug notes | Same output every run; counts come from the tables, not from agent summaries |
| Input | Local repo and a locally running app. No GitHub connection, no PR trigger | Weekend scope. A PR trigger later only has to produce the same `RunInput` |
| Git | Local git is still required: a fix is applied in a `git worktree` and the app is started from it on another port | Verification needs the patched app running next to the original |
| Runtime | **Implemented (P0, P2-P4):** `apps/runner` local TypeScript daemon (127.0.0.1:5182) plus CLI `sentra-runner`; pinned `playwright@1.65.1`, Chromium 159.0.8154.6 headless shell, installed with `npm run install:browsers -w @sentra/runner`; evidence `docs/sentra-run/teams/team-a/p0-findings.md`, `docs/sentra-run/teams/team-a/p2-handoff.md`. Chromium only; local WebKit/Firefox after the core loop passes (P13, skipped, not implemented). VMware, OS installations, Android/iOS emulators, Docker and remote browser infrastructure are deferred | Run in the background on the developer’s machine and open the report afterward |
| Models | Claude Code orchestrates and supplies testing/fix agents; the runner makes no model calls (**implemented**: no model call exists in `apps/runner`; cost/token fields are caller-reported or null). Self-hosted browser model and training are deferred. Record caller-reported model usage only, with null for unavailable cost | Deliver one verifiable loop before model routing infrastructure |
| Agents | Functional and Chaos agents; Visual is a deterministic geometry check. No security or performance agents | Depth of the loop matters more than the number of agent types |
| Isolation | **Implemented (P2, P8-A; no end-to-end run):** fresh context per execution and repro, central origin policy, fixture-scoped API faults (`docs/sentra-run/teams/team-a/p0-findings.md`, `p2-handoff.md`); detached worktrees at the run commit under `.sentra/worktrees/<runId>/`, strict-port app instances, dependency links, `worktree create` (`p2-handoff.md` P8 section, smoke on scratch repos). One page per context because transport shaping and CPU slowdown are per CDP page target (P0). Design: Real apps support browser-local/read-only behavior; API manipulation and server mutations use independent seeded disposable fixtures only. No VMs | Code/context isolation does not isolate a shared backend |
| Verification | **Implemented (P7, P8-B), smoke-level evidence:** `repro run|check` (`apps/runner/src/repro/README.md`), `baseline check`, `verify`, `verify record-scenarios`, one gate per daemon (`docs/sentra-run/teams/team-b/p8-requests.md`, `team-a/p2-handoff.md` registration log). On the verification fixture smoke (scratch, desktop-baseline) the good patch went FAIL to PASS and was Verified; the regression patch was Unverified (flow B FAIL patched side, fixture-state-unproven). Deferred: baseline and verify run in one daemon; fixture-required replays finalize Unverified; POST flows without a fixture are Blocked; P7 fixture identity is synthesized. Design: same engine/profile revision, setup, condition trigger and fixture seed for triage, HEAD repro and patched verification. Valid unchanged other repros keep their own profiles; unknown impact replays full scope. Dirty-only bugs remain report-only; each patch checked alone | Wrong or unapplied conditions cannot count as proof; claims cover recorded checks only |
| Live view | One screenshot per step, no continuous video | Video costs 35–60% of throughput |
| Metrics | Metrics schemas live in `packages/contracts/src/run.ts` (`RunMetrics`). **Implemented (P1, P4, P9):** run schemas in `packages/contracts/src/run.ts` (samples `docs/sentra-run/teams/team-b/p1-samples.md`), `steps.jsonl`, and `table`, `metrics`, `report`, `triage record` computing counts from files on disk. Schemas record every browser action, purpose, canonical URL, evidence and caller-reported model usage; unavailable model/token/cost is null. Initial scenarios, flaky failures and confirmed bugs have separate counts | Preserve existing consumers while avoiding fabricated measurements |
| Front end | `apps/main-fe`: React, Vite, Tailwind 4 dashboard. Fetches run folders through `apps/api` (SSE events, file serving); falls back to a labelled simulation when the API is offline | One read model for dashboard and report; simulated data is never presented as a real run |
| Backend | `apps/api`: Hono on Node, layered controller → service → repository; reads run folders from disk (the read model), no in-memory store | One language across front end, API and contracts; no database for the demo |
| Target app | Local dev app of the target project, real bugs only. Separate disposable controlled browser fixture validates repair and regression rejection; never included in real-run counts | A zero-bug demo is valid but cannot prove fix-loop correctness |
| Run controls | **Implemented (P3):** lifecycle, ownership journal, recovery, `capacity calibrate` and the slot scheduler (`docs/sentra-run/teams/team-a/p2-handoff.md` P3 section). Design: 30-minute execution budget plus 2-minute cleanup/report grace; three model testing roles and two fix authors. Browser slots separate: requested 1–50, effective one until workload/machine/engine-compatible calibration; baseline first, in parallel up to the effective slots (user changed this from one slot on 2026-11-28; adverse profiles still wait for every baseline execution). Measured so far: P0 preliminary tiers 1, 2, 5, 10, 20 passed on a tiny fixture workload on one machine (headless shell); 50 untested (stopped by the admission rule). No other capacity claim | Dropping VMs does not establish 10–50 capacity; record processes, contexts and pages separately |
| Installation | Implemented (P10): `.ai/skills/sentra` (`SKILL.md` and `agents/` prompts) locates the runner via `SENTRA_HOME`; installed to `.claude/skills/sentra` and `~/.claude/skills/sentra` per the coordinator (install in progress when written; not verified by P12). Design: personal `/sentra` skill copied from source, runner located via `SENTRA_HOME`; no dashboard dependency | Runs inside the target repo without adding product infrastructure |
| Demo profiles | **Implemented (P0, P1, P2):** five frozen built-in profiles `desktop-baseline`, `mobile-layout`, `slow-connection`, `service-failure`, `impatient-user` (`apps/runner/src/browser/profiles.ts`, hash by `computeProfileHash`, mechanisms in `docs/sentra-run/teams/team-a/p0-findings.md`); ownership in `docs/sentra-run/demo-profiles.md` (A applies, B schemas/matching, C selection/report). Design: independent engine, screen, network, API, user and optional Chromium CPU axes. Five bundles: desktop baseline, small touch layout, slow connection, fixture service failure, impatient user. Transport bandwidth/latency/offline and API delay/timeout/HTTP errors are separate controls | Find loading, duplicate-action and recovery failures with recorded settings rather than pretend device coverage |
| Coverage | Desktop/mobile web under simulated conditions; actual engine/version and applied settings recorded. No real Windows/Linux/Android/iOS claim; WebKit is not iPhone Safari | Screen/touch emulation and engine choice are not OS/device installations |
| Mapping/contracts | **Implemented (P1, P6):** structured run plan and artifact schemas in `packages/contracts/src/run.ts`; scenario key rule `^(FN\|CH\|VS)-(?:[A-Z][A-Z0-9]{0,3}-)*[A-Z][A-Za-z0-9]*$`; `map` (bounded React Router discovery plus crawl, 50 loads, depth 3), `plan validate\|render`, `scenario visited` (`docs/sentra-run/teams/team-b/p6-requests.md`); map/sitemap/cancellation not exercised against a real target. Explicit gaps, conservative impact fallback | Deterministic counting and replay require structured inputs |
| Dashboard read path | **Implemented:** the dashboard reads runs only through `apps/api` (`GET /runs`, `GET /runs/:id`, SSE events, file serving), never the runner or disk directly; the built-in simulation is the offline fallback | One read model for dashboard and report |
| API storage and events | **Implemented:** `apps/api` reads `<SENTRA_REPO>/.sentra/runs/*` parsed with contract schemas and streams events over SSE by tailing `steps.jsonl` | The runner already writes that folder; no database for the demo |
| Out of scope | Authentication for the local demo, billing, landing pages. Sentra Cloud uses GitHub Actions OIDC; no user accounts | Hackathon brief |

## Stages and owners

| Stage | Takes → gives | Owner |
|---|---|---|
| Runtime | browser/condition/lifecycle/instance tools → all stages | Team A |
| Find | `RunInput` → findings with evidence and a repro | Team B |
| Fix | finding → isolated agent patch and profile-preserving verdict | Team B verification; Team C agent prompts |
| Show | artifacts → orchestration, counts, report, integration evidence | Team C (dashboard/events deferred) |

Stages talk only through `packages/contracts`. A stage that needs a new field adds it there first.

## Layout

| Path | What |
|---|---|
| `apps/main-fe` | Dashboard. API client in `src/api/client.ts`, live run stream in `src/mission-control/stream/`, design tokens in `src/styles/global.css` |
| `apps/api` | HTTP API, disk run-folder read model: `GET /health`, `GET /runs`, `GET /runs/:id`, `GET /runs/:id/events` (SSE), `GET /runs/:id/files/*` |
| `packages/contracts` | Zod schemas shared by every stage. So far: `RunInput`, plus run contracts (`src/run.ts`): profiles, plan, step log, triage, baseline, repro, verify, capacity, metrics, `RunnerRequest`/`RunnerResponse` |
| `apps/runner` | `@sentra/runner`: local daemon on 127.0.0.1:5182 plus CLI `sentra-runner`; browsers, step log, instances, counting. Commands in `src/commands/registry.ts`; all contract commands registered including `baseline check`, `verify`, `verify record-scenarios`. Run folder `.sentra/runs/<date>-<name>/` in the repo under test |
| `packages/*`, `apps/*` | npm workspaces. Add a package when a subsystem starts, not before |
| `ml/` | Research and benchmarks (Python). Not part of the product build |

## Open

- Dashboard run-event contracts remain open (run artifact schemas and all command signatures are implemented)
- Routing support beyond React Router and crawl-only discovery; persistent application-state isolation
- Model routing: tiers, the escalation signal, which Claude model does which job
- API error shape as a contract
- Resolved by P0 for Chromium/Playwright 1.65.1 (see Runtime and Isolation): engine pin, bandwidth/latency (per page target), offline, API faults, CPU (per page, optional), strict-port start. Still unproven: `Network.emulateNetworkConditionsByRule`, popup shaping, the target app start command and framework (P0 used `apps/main-fe` as a stand-in; a Vite app needs `--port {port}`, `PORT` alone is ignored)
- Front end: which screens come first, data-fetching library
- P8-B follow-ups (deferred): durable checkpoint across daemon restarts, per-attempt fixture instance replay, real P7 fixture identity
- Dropped/skipped: P11 controlled integration and the target app run, P13 engines. P9 report build and browser QA were done on run-sample fixtures (KPIs matched metrics, Failed filter and lightbox worked). Not proven: end-to-end loop, any real target-app finding
- P13 local WebKit/Firefox capability matrix and per-engine capacity after Chromium proof; VMware/OS/device environments and Docker/remote deployment deferred beyond the demo
- Capacity: P0 preliminary tiers 1, 2, 5, 10, 20 passed on a tiny fixture workload (one machine, headless shell, single run per tier); 50 untested; 10–50 is a target, not a proven benchmark. No workload-realistic calibration exists. No found/planted reliability claim for real-bug demo
