<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
    <img src="docs/assets/banner-light.svg" width="860" alt="Sentra: Autonomous verification for locally running web apps.">
  </picture>
</p>

<h1 align="center">Sentra</h1>

<p align="center"><b>Turns failed browser checks into reproduced bugs and verified fixes.</b><br>
It maps your local app, runs headless Chromium checks on the desktop baseline and adverse profiles, and records a screenshot at every step.<br>
The demo proves the whole loop on a shop with one planted coupon bug. Everything runs on your machine.</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white" alt="Requires Node 22 or newer">
  <img src="https://img.shields.io/badge/playwright-1.65.1-2EAD33?logo=playwright&logoColor=white" alt="Pinned to Playwright 1.65.1">
  <img src="https://img.shields.io/badge/chromium-159.0.8154.6-4285F4?logo=googlechrome&logoColor=white" alt="Pinned to Chromium 159.0.8154.6">
  <img src="https://img.shields.io/badge/network-localhost%20only-555" alt="Services bind to localhost only">
</p>

<p align="center"><b><a href="#quick-start">Quick start</a></b> · <a href="#how-it-works">How it works</a> · <a href="#what-the-demo-shows">Demo</a> · <a href="#research">Research</a> · <a href="#docs">Docs</a></p>

## How it works

```mermaid
flowchart LR
  A[map] --> B[test]
  B --> C[finding + evidence]
  C --> D[reproduce on clean HEAD]
  D --> E[fix in a worktree]
  E --> F[verify: FAIL to PASS]
  F --> G[local HTML report]
```

| Stage | What happens | Command |
|---|---|---|
| Map | Crawls the local app, records routes and screenshots every page. | `npm test` |
| Test | Runs each check on the desktop baseline first, then on the adverse profiles the test selects (the demo uses mobile and slow-connection; five profiles are built in). | `npm test` |
| Reproduce | Replays the failure with the same engine, profile, trigger and fixture seed. | `npm run demo:verify` |
| Verify | Applies the candidate patch in a separate git worktree, starts it on another port and reruns the affected checks. A wrong patch cannot pass. | `npm run demo:verify` |

The runner makes no model calls. In the full `/sentra` flow, a Claude Code session supplies testing and fix agents and calls the same deterministic runner commands.

## What the demo shows

<p align="center">
  <img src="docs/assets/finding-detail.png" width="860" alt="Sentra finding detail for FN-CPN-DB: the cart expects $74.25 but shows $82.40, with a screenshot of the coupon applied at checkout">
</p>

The demo shop, Lumen Supply, has one planted bug: the `SAVE10` coupon takes $0.10 off instead of 10%. The check expects $74.25; the cart shows $82.40. Sentra keeps the failing step, the expected and actual values, and the screenshot from the browser. The dashboard at `localhost:5180` streams the run while it happens.

`npm test` ends with the finding. `npm run demo:verify` runs the loop with a fix: the good patch goes **Verified**, the regression patch stays **Unverified**.

## Quick start

Prerequisites: Node 22 or newer, git, and Python 3 for the HTML report (the run still works without it).

```bash
git clone https://github.com/takoshonia/Breakpoint.git
cd Breakpoint
npm install
npm test
```

`npm install` downloads Chromium for Playwright. The first `npm test` copies the demo shop into `.demo/app` and starts the app, runner, API and dashboard. The run ends with:

```text
[9/12] route coverage

No confirmed bugs. Scenario executions: 25 planned, 25 run, 24 passed, 1 failed, 0 blocked, 0 skipped.

Report: /path/to/Breakpoint/.demo/app/.sentra/reports/<run>/report.html
```

The one failure is the planted coupon bug. `npm test` does not do model triage, so the failure stays a failed check rather than a confirmed bug. The stack keeps running after the command and prints the PID to stop it. The repository is named `Breakpoint` on GitHub; Sentra is the product.

## Usage

| Command | What it does |
|---|---|
| `npm run demo:verify` | Runs the full loop twice: a good patch should be **Verified**, a regression patch should be **Unverified**. |
| `npm test -- --headed` | Shows the Chromium windows while the checks run. |
| `npm test -- --recalibrate` | Measures browser capacity again instead of using the cached result. |
| `npm start` | Starts the stack without running checks. |

Ports default to 5180 (dashboard), 5181 (API), 5182 (runner) and 5190 (demo app). Override them with `FE_PORT`, `API_PORT`, `SENTRA_RUNNER_PORT` and `DEMO_APP_PORT`. More detail: [`demo/README.md`](demo/README.md).

## What the demo proves

Measured on the demo fixture in this checkout (macOS 26.6.2 arm64, Node 24.21.0, headless Chromium):

| Check | Result |
|---|---|
| Executions | 25 planned, 25 run, 24 passed, 1 failed |
| Browser capacity | 4 effective slots from a cached measurement; tiers 1, 2 and 4 validated |
| Engine | Chromium 159.0.8154.6 headless-shell via Playwright 1.65.1 |
| Good patch | Verified (the failing coupon check turns green) |
| Regression patch | Unverified (other flows regress and the defect signature does not match) |

The repo also contains `apps/cloud` and `apps/cli` (`sentra-qa`) for hosted runs, a model proxy and a GitHub PR bot. That code is merged but not hosted; the local demo above does not use it.

What it does not do yet:

- Chromium only. The runner rejects WebKit and Firefox, and it does not claim real device or OS coverage.
- Profiles simulate screen size, network, a failing service and an impatient user; they are not real devices.
- The `/sentra` agent flow for your own repository is implemented through the runner, but no end-to-end run on a real app has been proven. The deterministic demo is the proof today.
- Test authoring is hand-written JSON in `demo/tests/`. There is no test recorder.
- The local demo has no auth and no PR trigger. Cloud and CLI code is included but not deployed; the demo does not need it.

## Research

`ml/` asks whether a small self-hosted vision model can replace a frontier model for click grounding. On 164 held-out targets:

| Locator | Click accuracy | Cost per 1k steps |
|---|---|---|
| Sonnet 5.5 via `claude -p`, accessibility refs | **76.8%** | $44.5 |
| UI-Venus-1.5 8B, self-hosted L40S | 71.3% | ~$0.08 |
| UI-Venus-1.5 2B, self-hosted L40S | 67.1% | ~$0.03 |
| Fuzzy text match (floor) | 40.2% | $0 |

Fine-tuning did not improve the 8B (71.3% before and after, 95% CI −4.9 to +4.9). Infra benchmarks put 13–20 browser agents on a 6 vCPU, 12 GB VPS at ~$8/month; CPU, not RAM, is the limit. Full tables, methods and cost model: [`docs/research/findings.md`](docs/research/findings.md).

## Compatibility

Tested on macOS 26.6.2 arm64 with Node 24.21.0. Linux and Windows paths exist in the scripts; Windows CI is currently red at `demo:verify`, so only macOS is claimed as tested. No WebKit or Firefox.

## Docs

| Read | What is there |
|---|---|
| [`demo/README.md`](demo/README.md) | Every demo command, port override and reset step |
| [`docs/sentra-run/index.md`](docs/sentra-run/index.md) | Run pipeline, phases and command contracts |
| [`docs/features/`](docs/features) | PRDs for find, fix and verify |
| [`docs/sentra-cloud/index.md`](docs/sentra-cloud/index.md) | Cloud and CLI architecture, status and limits |
| [`docs/research/findings.md`](docs/research/findings.md) | Model and infra measurements |
| [`.ai/architecture/README.md`](.ai/architecture/README.md) | What is decided and what is still open |
| [`apps/cli/README.md`](apps/cli/README.md) | `sentra-qa` CLI, config and GitHub PR bot |

## Contributing

Built by three people for a weekend hackathon. Open an issue before a change larger than a typo. Run `npm run typecheck` and `npm run build` before sending a patch.

## Licence

No licence has been chosen yet. Ask before reusing the code.
