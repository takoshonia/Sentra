# Sentra

Test a web app the way real customers use it. Run one command in the root of your repository:

```bash
npx sentra-qa
```

Sentra reads the app, starts it on a free port, picks a browser, runs the checks in `sentra-tests/` as each of the five customer types, and opens a live dashboard in your browser. When the run ends the terminal shows the totals, one line per problem, the report path and the dashboard address. The dashboard stays up until you press Ctrl-C, which stops the app and everything else Sentra started; pass `--once` to run once and exit instead.

Browser sessions run in parallel: 4 by default. `--slots <n>` (1-8) or the `SENTRA_SLOTS` environment variable changes it; the flag wins over the variable.

`--max-pages <n>` (1-50, default 20) caps how many pages a URL run discovers and checks. `--profiles desktop,mobile` tests only the customer types you name, comma-separated, in the order given; the default is both. Both flags shape the auto-checks Sentra generates for a repository without hand-written tests.

Local runs send nothing to Sentra Cloud. The vision model, when you use it, runs on your machine.

Requires Node.js 22 or newer and git. Works in macOS, Linux, PowerShell and cmd (no WSL needed).

## What Sentra detects

- The app folder (`appDir`) and its `package.json`.
- The start script: `dev` when it exists, otherwise `start`.
- The framework: Vite, Next.js, Create React App, Astro, Nuxt or Angular. The start command comes from the framework the script or the dependencies point at.
- The package manager from the lockfile: pnpm, yarn, bun, or npm when there is none.
- A free port, which Sentra passes to the app. It prints what it found, for example `Detected vite app, starting \`npm run dev -- --port 5291 --strictPort\` on port 5291`.
- A port pinned in the start script itself (`PORT=4100 react-scripts start`, `vite --port 4100`, `next dev -p 4100`). Sentra uses that port instead of the free one and says `App started on port 4100 (pinned in the start script)`. If a script starts on its own port without naming it, Sentra checks the app's process for exactly one new listening port and uses it; several new ports keep the timeout error.
- The browser: an installed Google Chrome first, then a Chromium that Playwright downloaded earlier. Only when neither exists does Sentra download Chromium once and say so.

Sentra waits up to 2 minutes for the app to answer. If it does not, Sentra stops the app it started, shows the last 20 lines of the app's output and exits with code 2. If the repository has no `dev` or `start` script and no `startCommand`, Sentra says so and names the config setting to add.

## `sentra.config.json`

Optional, at the repository root. Every field has a default, so the file is only needed to override something:

```json
{
  "appDir": ".",
  "startCommand": "npm run dev -- --port {port}",
  "url": "http://localhost:3000",
  "readyPath": "/",
  "startupTimeoutMs": 120000,
  "profiles": ["desktop-baseline", "mobile-layout"],
  "testsDir": "sentra-tests",
  "ai": { "mode": "auto", "maxAuthoredTests": 8, "localModel": "auto" },
  "failOnProblems": false,
  "cloudUrl": "https://your-sentra-cloud.example.com"
}
```

| Field | Default | Meaning |
|---|---|---|
| `appDir` | `"."` | App folder inside the repository. |
| `startCommand` | absent | Override for the start command. It must contain `{port}` and no shell metacharacters (`; & \| < > $ ( )`, backtick, newline). |
| `url` | absent | Use an app that is already running; Sentra starts nothing. |
| `readyPath` | `"/"` | Path that must answer before the app counts as started. |
| `startupTimeoutMs` | `120000` | How long to wait for the app. |
| `profiles` | all five | Customer types to test. |
| `testsDir` | `"sentra-tests"` | Folder with the committed test files. |
| `ai.mode` | `"auto"` | `"auto"` uses the free QA AI in CI; `"off"` turns it off. Local runs use the vision model below, not the hosted AI. |
| `ai.maxAuthoredTests` | `8` | Upper bound on AI-authored checks per CI run. |
| `ai.localModel` | `"auto"` | `"auto"` downloads and runs the local vision model on first need; `"off"` never downloads or starts it. `--no-ai` is the same as `"off"`. |
| `failOnProblems` | `false` | `true` makes a problem fail the run and the pull request check with exit code 1. |
| `cloudUrl` | absent | Sentra Cloud address for `ci` and comment commands. Falls back to `SENTRA_CLOUD_URL`. Required for `ci` and comment commands; there is no built-in default yet. |

`url` is for an app that is already running; otherwise Sentra detects and starts one app. One app per repository in this version.

## Test a deployed site

```bash
npx sentra-qa --url https://staging.example.com
```

This reads and tests the deployed site and starts nothing: Sentra does not detect or run an app from the repository. It discovers and checks at most 20 pages unless `--max-pages` says otherwise, and tests both customer types unless `--profiles` names fewer. It first asks `Do you own this site or have permission to test it? [y/N]`; pass `--yes` for CI or any non-interactive terminal. The site is tested read-only by default, and `--allow-writes` lifts that guard with a warning that the run may change live data. A live site is shared, so it gets at most 4 browser slots read-only and 2 with `--allow-writes`, whatever `--slots` or `SENTRA_SLOTS` asks for. If the first load is blocked by bot protection, Sentra stops with `This site blocks automated browsers; test a preview/staging URL instead`. Reproduction, fixes and verification are local-only and are skipped for a deployed site.

## Approving the pages to check

A repository with tests in `sentra-tests/` runs those. Without them, Sentra maps the app and plans one read-only auto-check per discovered page, for the customer types in `--profiles`, up to `--max-pages`.

Before those checks run, the dashboard shows the plan: the pages, the checks and the profiles. **Start now** approves all of it; **Cancel** stops the run before any check. You can also keep a subset of pages and profiles. The preview waits 5 seconds for an answer; when nobody decides in time, the run approves everything and continues.

The terminal prints the same preview line and the countdown, and never waits for Enter. `--once`, CI and any run without a served dashboard do not pause at all: the preview is approved immediately.

## Writing tests in `sentra-tests/`

Each `*.json` file is one check in the `HandTestFile` format. It runs once per customer type listed in `profiles`.

```json
{
  "name": "FN-CART",
  "profiles": ["desktop-baseline", "mobile-layout"],
  "steps": [
    { "open": "/" },
    { "clickText": "Add to cart", "expect": "Added 1 to cart" },
    { "type": "coupon-input", "text": "SAVE10" },
    { "expect": "SAVE10 applied" }
  ]
}
```

- `name` is a scenario id such as `FN-CART` (`FN` functional, `CH` chaos).
- `profiles` lists the customer types this check runs as.
- `timeoutMs` (optional) is the per-step timeout.
- Steps, in order:
  - `{ "open": "/path" }` opens a path of the app. It must start with `/`.
  - `{ "click": "data-testid" }` clicks an element by `data-testid`.
  - `{ "clickText": "Visible text" }` clicks an element by its visible text.
  - `{ "clickOn": "Plain-English description" }` clicks by description: an accessible-name match first, then the vision model.
  - `{ "type": "data-testid", "text": "..." }` types into an element by `data-testid`.
  - `{ "press": "Enter" }` presses a key.
  - `{ "expect": "Visible text" }` asserts that text is visible.
  - `click`, `clickText`, `clickOn`, `type` and `press` also take an optional `expect`.

Without any test file Sentra runs one basic home-page check and prints how to add tests.

## Plain-English steps (`clickOn`)

```json
{ "clickOn": "Add to cart" }
```

`clickOn` names what to click instead of naming a `data-testid` or the exact visible text. Sentra first looks for an element whose accessible name matches the description, with a short budget, then asks the vision model to find the target on the screenshot. The step's screenshot is the one taken after the click.

Use it for named things: buttons, links, fields, labels. It is weak on charts and maps, so keep `click` or `clickText` where you already know the target. With `--no-ai` or `"ai": { "localModel": "off" }` a `clickOn` step fails and says the vision model is off.

## Self-healing clicks

A `click` or `clickText` step whose target is not found, or not actionable, gets one try from the vision model. If the model finds the target, Sentra clicks there and the step passes with a warning: `Healed by vision: update your test (<original target> not found)`. The warning is listed with the other problems, and the totals keep healed checks separate, for example `24 passed (2 healed), 1 failed`.

Healing never applies to `type`, `press`, `expect` or `open`, and it never turns a failed `expect` into a pass. There is one vision attempt per step and at most 20 healed steps per run; after that, steps record `skipped`.

### What is downloaded

- `llama-server`, a prebuilt llama.cpp server for your platform (about 40–55 MB).
- `UI-Venus-1.5-2B` Q4_K_M GGUF (about 1.3 GB) and its mmproj F16 projector (about 0.8 GB), a total of about 2.1 GB. License: apache-2.0.
- The URLs and SHA-256 checksums are pinned in the package's model manifest, and every file is verified against its checksum before it is used.

Supported platforms are macOS arm64, macOS x64, Linux x64 and Windows x64. Anywhere else the vision model reports `unavailable` in one line and the run continues.

### Cache folder

| OS | Folder |
|---|---|
| macOS | `~/Library/Caches/sentra-qa/models` |
| Linux | `$XDG_CACHE_HOME/sentra-qa/models`, or `~/.cache/sentra-qa/models` when the variable is unset |
| Windows | `%LOCALAPPDATA%\sentra-qa\Cache\models` |

`SENTRA_MODEL_DIR` overrides the folder on every OS.

### When it runs

- No `clickOn` step and no cached model: nothing is downloaded and no process is started.
- Any `clickOn` step: the model is downloaded before testing starts, with a progress bar in the terminal.
- Model already cached: the server starts with the run and stops when the run ends, Ctrl-C included.
- A click needed healing while the model was not cached: the step records `unavailable`. At the end, an interactive terminal asks once `Download the vision model (2.1 GB) and re-run the N failed checks? [Y/n]` and re-runs only those checks. A non-interactive run prints `npx sentra-qa model install` instead.

```bash
npx sentra-qa model install   # download and verify the files now
npx sentra-qa model status    # installed?, size, folder, platform support
npx sentra-qa model remove    # delete the cached files
```

`--no-ai` is the same as `"ai": { "localModel": "off" }`: no download, no server, healing `skipped`, and `clickOn` steps fail with a clear message.

The vision model runs on your machine; screenshots never leave it. The local server listens on loopback only.

## Five customer types

| Label | `profiles` id |
|---|---|
| desktop shopper | `desktop-baseline` |
| phone user | `mobile-layout` |
| slow-connection user | `slow-connection` |
| user during an outage | `service-failure` |
| impatient user | `impatient-user` |

Results always say "simulated": no real device or operating system is used.

## GitHub: `init github` and `@sentra` commands

```bash
npx sentra-qa init github
```

This writes `.github/workflows/sentra.yml` and prints the next steps. If the file already exists it is left unchanged; pass `--force` to replace it. The workflow asks only for the permissions it needs: read the code, write pull request comments, and prove the repository's identity to Sentra Cloud. There is no account, API key or secret to create. Commit the file and push it, then every pull request gets one Sentra comment per push, updated in place. The workflow runs `ci` on `pull_request` and `gate` on `issue_comment`.

The same file handles comments on a pull request:

- `@sentra test` runs the full test.
- `@sentra test checkout on mobile` runs the named flow as the named customer type.
- `@sentra retest` runs the latest commit again.
- `@sentra explain <problem>` explains that problem and its steps to reproduce.
- `@sentra what did you test?` replies with the pages and flows that were tested and the ones that were not.

A comment Sentra cannot understand gets the list of commands and nothing runs.

Only the repository's owners, members and collaborators can start Sentra. A comment from anyone else gets a short note and nothing runs. Replies come from `github-actions[bot]`; GitHub does not suggest `@sentra` while typing in this version. Pull requests from forks are skipped.

## Use with Claude Code: `/sentra`

```bash
npx sentra-qa init claude
```

This writes the `/sentra` skill into `.claude/skills/sentra/` (`SKILL.md`, the agent prompts in `agents/`, and the repro and plan contracts the agents read). If the folder already exists it is left unchanged; pass `--force` to replace it. Then open Claude Code in this repository and type `/sentra`: it maps the running app, tests it with parallel agents, reproduces each failure, proposes a fix in a git worktree, verifies it and builds an HTML report. Fixes stay in worktrees; nothing is committed.

The skill drives the browser through the verification runner in this package, pinned to the version that wrote it:

```bash
npx sentra-qa@<version> runner daemon start
npx sentra-qa@<version> runner run init --name demo --appUrl http://127.0.0.1:5301/ --repoPath "$PWD" --startCommand 'npm run dev -- --port {port}' --scope all
npx sentra-qa@<version> runner --help    # every runner command
```

The daemon listens on `SENTRA_RUNNER_PORT`, else `PORT`, else 5182; stop it with `runner daemon stop`. The runner uses Playwright's Chromium; if a browser session fails to launch, run `npx playwright@1.65.1 install chromium` once. No Sentra checkout is needed.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success, including problems found unless `failOnProblems` is `true`, over quota, and a fork skip. |
| 1 | Problems found and `failOnProblems` is `true`. |
| 2 | Sentra itself failed: the app did not start, the config is invalid, or the upload failed. |

## Windows

Sentra works in PowerShell and cmd, and needs no WSL. The commands are the same as above. `npx` may ask once to install the package, and the browser download (when Chrome and Chromium are both missing) writes into your user profile. Paths in messages use the Windows separator; nothing else changes.

## Data

When the AI is on, text from the tested pages and the details of failed checks are sent to Sentra Cloud and to the AI provider (DeepSeek) to write checks and descriptions. Source code is not sent. Screenshots are uploaded to Sentra Cloud for the hosted dashboard and the replay, and they are deleted with the run.

## Retention and usage

Every tier keeps each hosted run for the same fixed time: 7 days by default, set by Sentra rather than by plan. After that the run's files are deleted and the link shows "This run has expired". Tiers (free, pro, team) differ only in usage: monthly runs, parallel browsers, AI budget and private repositories. Limits are subject to change; the current values and the upgrade page are at <https://sentra.dev/pricing>.

## Fixing

Sentra never changes code, never commits and never opens a fix pull request. It points you at the problem; you fix it with the tool you already use, for example `/sentra` in Claude Code, or by giving the problem text to Codex or Cursor.
