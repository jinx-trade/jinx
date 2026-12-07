# Deploying Jinx

Two pieces: the web app (a static site) and the API (a long-running Node process with a small
SQLite volume). The API runs the strategy engine on a schedule, so it must stay on.

## API (Docker, for example on Railway)

The `Dockerfile` in the repository root builds the API. Node 24 runs the TypeScript sources
directly, so there is no build step. Mount a volume at `/data` and point the health check at `/health`.

```bash
railway up --detach --service <api-service>   # deploy the current checkout
railway logs --service <api-service>
railway variable set KEY --stdin              # set a secret without it touching the command line
```

Variables: `NODE_ENV=production HOST=0.0.0.0 PORT=8787 JINX_DATA_DIR=/data`, `WEB_ORIGINS` set to the
site's origin, and the secrets listed in `apps/api/.env.example` (`ANTHROPIC_API_KEY`, the Privy
keys, `SOLANA_RPC_URL` or `HELIUS_API_KEY`, `JUPITER_API_KEY`, `TELEGRAM_BOT_TOKEN`).

Live trading on Solana stays off until `JINX_SOL_LIVE=1`. Phoenix orders are only simulated until
`JINX_PHOENIX_LIVE=1` as well.

Only one process may poll a Telegram bot token. Use a second bot for a local API.

## Web (Vercel)

```bash
JINX_API_URL=https://<your-api-host> scripts/deploy-web.sh            # production
JINX_API_URL=https://<your-api-host> scripts/deploy-web.sh --preview  # preview URL
```

Set `NEXT_PUBLIC_PRIVY_APP_ID` in `apps/web/.env.local` before building, and add the site's origin
to the allowed origins in the Privy dashboard.

## Backups

The API snapshots every database in `/data` once an hour (consistent copies via `VACUUM INTO`,
gzipped) into `/data/backups/hourly/<YYYY-MM-DDTHH>`. It keeps 24 hours, plus one per day for 14
days in `/data/backups/daily`. `JINX_BACKUPS=0` turns it off.

Restore: stop the service, `gunzip` one snapshot's files into `/data` (replace the `.db` files and
delete their `-wal` and `-shm`), then start it again. The backups sit on the same volume as the
data, so also turn on the host's volume backups.

## Safety switches

- The API refuses to start publicly without `PRIVY_APP_ID` (sign-in). Local mode binds to 127.0.0.1.
- `JINX_LIVE_ENABLED=0` turns live trading off at once (every live order is checked again).
- Caps: `JINX_LIVE_MAX_ALLOCATION_USD` (per run), `JINX_LIVE_MAX_TOTAL_USD` (per user),
  `JINX_LIVE_MAX_LEVERAGE`.
