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
to the allowed origins in the Privy dashboard. Set `NEXT_PUBLIC_SITE_URL` (web) and `JINX_APP_URL`
(API) to the site's address once it has its own domain.

## Public practice demo (no sign-in)

The demo at https://jinx-eight.vercel.app runs this way: anyone can draft, backtest and start
practice runs without an account, and nothing can trade real money because there are no wallets.

- API: leave `PRIVY_APP_ID` empty and set `JINX_GUESTS=1`, plus `JINX_SOL_LIVE=0`,
  `JINX_PHOENIX_LIVE=0`, `JINX_PREDICTIONS_LIVE=0`, `JINX_AUTOPILOT=0`, `WEB_ORIGINS` and
  `JINX_APP_URL` set to the site's origin.
- Web: build with `NEXT_PUBLIC_GUESTS=1` and an empty `NEXT_PUBLIC_PRIVY_APP_ID`:

```bash
NEXT_PUBLIC_GUESTS=1 NEXT_PUBLIC_PRIVY_APP_ID= JINX_API_URL=https://<your-api-host> scripts/deploy-web.sh
```

Each browser keeps a random guest id and sends it as its token, so its runs and practice money are
its own. Drafts and backtests are counted per address, as for visitors.

To turn wallets on: add the site's origin to the allowed origins in the Privy dashboard, set
`PRIVY_APP_ID`, `PRIVY_APP_SECRET` and `PRIVY_AUTHORIZATION_KEY` on the API and remove
`JINX_GUESTS`, then rebuild the web app with `NEXT_PUBLIC_PRIVY_APP_ID` and without
`NEXT_PUBLIC_GUESTS`.

## Backups

The API snapshots every database in `/data` once an hour (consistent copies via `VACUUM INTO`,
gzipped) into `/data/backups/hourly/<YYYY-MM-DDTHH>`. It keeps 24 hours, plus one per day for 14
days in `/data/backups/daily`. `JINX_BACKUPS=0` turns it off.

Restore: stop the service, `gunzip` one snapshot's files into `/data` (replace the `.db` files and
delete their `-wal` and `-shm`), then start it again. The backups sit on the same volume as the
data, so also turn on the host's volume backups.

## Safety switches

- The API refuses to start publicly without `PRIVY_APP_ID` (sign-in) or `JINX_GUESTS=1` (the
  practice demo). Local mode binds to 127.0.0.1.
- `JINX_SOL_LIVE=0` turns live trading off for everyone but the testers in `JINX_SOL_TESTERS`;
  `JINX_PHOENIX_LIVE=0` and `JINX_PREDICTIONS_LIVE=0` turn off one venue. Moving USDC from Phoenix
  back to the wallet keeps working.
- Caps: `JINX_SOL_MAX_ALLOCATION_USD` (per run) and `JINX_LIVE_MAX_TOTAL_USD` (per user, all runs).
