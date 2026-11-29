# Sentra demo: three commands, no Claude

Goal: from a fresh clone a teammate runs `npm install`, `npm start`, `npm test` and sees a real run live on the dashboard, ending with a report link. Optional: `npm run demo:verify` shows Verified (good patch) vs Unverified (regression patch).

Branch `sentra-demo` off `origin/main`, built in a separate worktree (`../sentra-demo`) because the main checkout holds other people's uncommitted work in `apps/api`, `apps/runner` and `packages/contracts`. No commits, no pushes, no unit-test runs. Checks: `npm run typecheck`, `npm run build`.

## Decisions

| # | Decision | Status |
|---|---|---|
| D1 | The dashboard reads runs only through `apps/api`, never from the runner or the disk directly. | Decided (implemented in `apps/main-fe/src/api/client.ts` and `mission-control/stream/`) |
| D2 | `apps/api` reads `<SENTRA_REPO>/.sentra/runs/*` (default `.demo/app`), parses every file with contract schemas at the boundary; live events are SSE that tails `steps.jsonl`. | Decided (implemented in `apps/api/src/run-folders/*`) |
| D3 | Disk read model: `apps/api/src/run-folders/*` mounted at `/runs` in `app.ts`; `GET /runs`, `GET /runs/:id`, `GET /runs/:id/events` (SSE) and `GET /runs/:id/files/*` answer from run folders on disk. No in-memory run store. | Decided here; flag in report |
| D4 | `sentra-runner test` is a CLI-side composite: it calls existing daemon commands one by one (each request stays short). It is not a daemon command and not in `RunnerCommandSchema`. | Decided here |
| D5 | `plan compile` and `fix record` are daemon commands added to the contract union. | Decided here |
| D6 | Adverse executions submitted while the baseline barrier is held return a per-execution BLOCKED outcome with `attemptId: null` and reason code `baseline-barrier-held` in a new `deferred` list on the reply; the `test` composite resubmits them after baselines. Nothing is dropped silently. | Decided here |
| D7 | Hand tests use `click` = `data-testid`, `expect` = text visible on the page; key = test `name` + profile suffix (DB, ML, SC, SF, IU). Default action timeout 10 s. | Decided here |
| D8 | `npm test` does not triage with a model. A FAIL stays a FAIL row; `demo:verify` does a deterministic triage (one retry via `scenario run`, same signature) and uses a hand-written repro in `demo/repro/`. | Decided here |
| D9 | Chromium install: root `postinstall` runs `playwright install chromium` so step 1 is enough. | Decided here |
| D10 | Ports overridable by env (`DEMO_APP_PORT`, `SENTRA_RUNNER_PORT`, `API_PORT`, `FE_PORT`); defaults 5190/5182/5181/5180. `start.mjs` refuses to start if a port is taken and names it. | Decided here |
| D12 | Pending hardening elsewhere (not on this branch): run ids match `^[A-Za-z0-9][A-Za-z0-9._-]*$`; start commands carry no shell metacharacters (`; & \| < > ` + "`" + ` $ ( )`, newlines). Demo uses `node server.mjs --port {port}` and dated safe run ids. Contract edits stay additive. | Constraint |
| D11 | Dashboard keeps its look. Real runs map to the existing view types: one tile per execution key, platform shown as Chromium + profile ("simulated"), never a real OS/device claim. The built-in simulation is the offline fallback only. | Decided here |

## Phases and file owners

Ownership is exclusive. An agent writes only its files; anything else is reported back.

### Phase 1: contracts (one agent)

Owner: `packages/contracts/src/run.ts`, new `packages/contracts/src/dashboard.ts`, `packages/contracts/src/index.ts`.

- `HandTestFileSchema`: `{ name, profiles: ProfileId[], steps: HandStep[] }`; `HandStep` = `{open: path}` | `{click: testId, expect?: text}` | `{type: testId, text, expect?}` | `{press: key, expect?}` | `{expect: text}`.
- `plan compile`: `{ runId, tests: HandTestFile[] }` → `{ planPath, executionKeys }`.
- `fix record`: `{ runId, bugId, outcome: "patch-ready" | "no-root-cause", worktreePath?, reason? }` → `{ bugId, outcome }`.
- `scenario run` result gains `deferred: { executionKey, code: "baseline-barrier-held", pending: string[] }[]`.
- `dashboard.ts`: `RunListItemSchema`, `RunDetailSchema` (run record, metrics | null, findings rows per agent, bugs, triage, verify states), `RunEventSchema` (SSE payload: a parsed `StepLogEntry` plus `seq`). Reuse existing schemas; no redeclaration.

### Phase 2: parallel (five agents)

| Agent | Owns | Builds |
|---|---|---|
| Runner core | `apps/runner/src/**` except `cli.ts` and `src/composite/**` | B1 `scenario run` writes `FN/` and `CH/findings.md` (same row format as VS); B2 `fix record` + fix table reads it ("No root cause" row); B3 barrier per D6; A `plan compile` (frozen profiles + hashes from `profiles`, routeIds from `routes.json`, default timings, key regex). Registers both commands. |
| Runner composite | `apps/runner/src/cli.ts`, `apps/runner/src/composite/**`, `scripts/demo-verify.mjs`, `demo/tests/*.json`, `scripts/demo-verify/**` (repro module, good and regression patch files) | C `sentra-runner test <files> --app --repo`: daemon start, recover, run init, map, plan compile, baseline keys, then the rest (resubmit deferred), visited, table test, phase reporting, metrics, report, run end; prints report path. `demo:verify` per D8. |
| API | `apps/api/src/run-folders/**` (new), `apps/api/src/app.ts`, `apps/api/package.json` (no `src/runs/*`) | D1/D2: controller/service/repository; `GET /runs`, `GET /runs/:id`, `GET /runs/:id/events` (SSE), `GET /runs/:id/files/*` (path-safe, run folder only); CORS for the dashboard origin. |
| Dashboard | `apps/main-fe/src/**` data layer (`mission-control/stream/**`, `src/api/**`, `App.tsx` wiring) | D11: fetch latest run + SSE, adapter to existing view types, labelled simulation fallback offline. No redesign. |
| Wiring | `scripts/start.mjs`, root `package.json`, `.gitignore`, `demo/README.md` | D: copy fixture to `.demo/app`, git init + commit if missing, start app/runner/API/dashboard, print URLs, clean Ctrl-C; scripts `start`, `test`, `demo:verify`, `postinstall` (D9). |

### Phase 3: integrate (orchestrator)

Root `npm run typecheck` and `npm run build`; record D1/D2 as decided in `.ai/architecture/README.md`; smoke `npm start` + `npm test` on override ports (5190 and 5182 are in use on this machine).
