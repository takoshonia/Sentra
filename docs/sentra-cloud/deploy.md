# Sentra Cloud deploy on the shared VPS (for the user, not for agents)

Agents never run these steps. The user runs them after P21 is merged (the hosted dashboard works end to end) and before the first real PR test.

## Facts and constraints
- The box is the shared Contabo dev server (`ssh contabo`, Ubuntu 24.04, 6 vCPU, 12 GB RAM, about 190 GB disk). Node 22 comes through nvm, so every non-login command needs the nvm prefix from `~/.claude/vps.md`. pm2 is installed.
- It already runs another project (pm2 app `kings-dev` on ports 3050–3054, 3402–3403 and 4050–4054, plus Postgres). Sentra must not touch that checkout, its database or its pm2 app.
- Port 80 is closed and there is no TLS (Open item 5).

## Steps
1. **Checkout:** clone the Sentra repo into its own folder (for example `/root/sentra`), separate from `/root/kings-international`. Check out `main`.
2. **Install and build:** with the nvm prefix, run `npm ci` (Chromium download included; acceptable) and `npm run build -w @sentra/main-fe`.
3. **Data directory:** `mkdir -p /var/lib/sentra-cloud` (owner root, mode 700).
4. **Environment file** `/root/sentra/.env.cloud`. It is never committed (the root `.gitignore` already ignores `.env.*`). Set:

   | Variable | Value |
   |---|---|
   | `PORT` | 5300 (free on the box; check with `ss -ltn`) |
   | `SENTRA_CLOUD_HOST` | `127.0.0.1` behind Caddy, or `0.0.0.0` only for a temporary no-TLS test |
   | `SENTRA_CLOUD_DATA_DIR` | `/var/lib/sentra-cloud` |
   | `SENTRA_CLOUD_PUBLIC_URL` | the public https URL (Open item 5) |
   | `SENTRA_DASHBOARD_DIR` | `/root/sentra/apps/main-fe/dist` |
   | `SENTRA_MODEL_API_KEY` | the DeepSeek key (typed in by the user, never by an agent) |
   | `SENTRA_MODEL_ID` | the DeepSeek 4.1 Flash model id (Open item 6) |
   | `SENTRA_MODEL_BASE_URL` | leave unset for the default `https://api.deepseek.com` |

   Never set `SENTRA_CLOUD_DEV_AUTH` on the VPS.
5. **Process:** start it with pm2 as its own app, for example `pm2 start npm --name sentra-cloud -- run start -w @sentra/cloud`, with the env file loaded (pm2 `--env` or an ecosystem file kept outside git). Then `pm2 save`. Check with `pm2 logs sentra-cloud` for the line `sentra cloud listening on`.
6. **TLS (Open item 5):**
   - point a subdomain (for example `cloud.<your-domain>`) at the box;
   - install Caddy;
   - reverse-proxy the subdomain to `127.0.0.1:5300`;
   - open ports 80 and 443 in the firewall.
   Caddy obtains the certificate itself. Without a domain, a temporary `http://<box ip>:5300` works for hackathon testing only: tokens then cross the network without TLS.
7. **Smoke test:** `curl -s https://<public url>/health` prints `{"status":"ok"}`, and `curl -s -o /dev/null -w '%{http_code}' -X POST https://<public url>/v1/runs/start` prints `401`.
8. **CLI default:** set `cloudUrl` in `sentra.config.json` or `SENTRA_CLOUD_URL` explicitly; there is no built-in default.
9. **Plans:** to move an owner to pro or team, edit `/var/lib/sentra-cloud/accounts.json` (owner id → tier). No restart is needed (the file is read per request). To change limits, edit `apps/cloud/config/plans.json` or point `SENTRA_PLANS_FILE` at a copy, then restart.

## Rollback
`pm2 stop sentra-cloud`. Data under `/var/lib/sentra-cloud` expires by itself after the retention period, and deleting the folder removes everything.

## Capacity watch
Disk use of `/var/lib/sentra-cloud` (`du -sh`), memory of the pm2 app, and the DeepSeek spend in the provider console. Uploads are capped per run by `plans.json` `uploadLimits`.
