# Sentra demo (no Claude needed)

Requires Node >= 22 and git. Works natively on macOS, Linux and Windows (PowerShell or cmd, no WSL needed). WSL2 is the fallback if something Windows-specific breaks.

The commands are the same everywhere: `npm install`, `npm start`, `npm test`.

## Steps

1. `npm install`
   Also downloads Chromium for Playwright (root `postinstall`). If that was skipped, run `npm run install:browsers -w @sentra/runner`.
2. `npm start`
   Copies the fixture app into `.demo/app` (throwaway git repo, first run only) and starts the app, runner, API and dashboard. Wait for the URLs:
   - dashboard http://localhost:5180
   - API http://localhost:5181
   - runner http://127.0.0.1:5182
   - demo app http://127.0.0.1:5190

   Leave it running. Ctrl-C stops everything.
3. `npm test` (second terminal)
   Open the dashboard and watch the run live. When it ends, the command prints a report path/link: open it.

The coupon test fails on purpose: the fixture app has a planted bug (10% coupon takes 10 cents off instead of 10%). That FAIL is the expected result.

## Optional

`npm run demo:verify` shows a Verified result (good patch) next to an Unverified one (regression patch).

## Port overrides

`npm start` exits with a message naming the service if a port is taken. It never kills anything. Override with env vars:

| Variable | Default | Service |
|---|---|---|
| `DEMO_APP_PORT` | 5190 | demo app |
| `SENTRA_RUNNER_PORT` | 5182 | runner daemon |
| `API_PORT` | 5181 | API |
| `FE_PORT` | 5180 | dashboard |

Use the same values for `npm start` and `npm test`.

bash / zsh / WSL2:

```bash
DEMO_APP_PORT=5290 FE_PORT=5280 npm start
```

PowerShell (the variables last for the session):

```powershell
$env:DEMO_APP_PORT=5290; $env:FE_PORT=5280; npm start
```

cmd: `set DEMO_APP_PORT=5290 && set FE_PORT=5280 && npm start`

To reset the demo app: stop `npm start`, delete `.demo/`.
