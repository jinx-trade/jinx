# Jinx

Write a trading rule in plain English. Jinx runs it on Phoenix and Jupiter.

Jinx reads your idea into rules you can check, replays them on past prices, then runs them from
your own Solana wallet: perps on Phoenix, prediction markets on Jupiter. Practice with pretend
money, get alerts only, or trade live.

Built for the Perps and Prediction Markets Hackathon on Solana. What was built during the hackathon,
and what is live and what is not: [SUBMISSION.md](SUBMISSION.md).

Try it: [jinx-eight.vercel.app](https://jinx-eight.vercel.app). The public demo runs practice only:
draft, backtest and start practice runs without an account. Wallets and real-money trading are off.

Demo video (96 s, with sound): [jinx-eight.vercel.app/jinx-demo.mp4](https://jinx-eight.vercel.app/jinx-demo.mp4).

![Jinx landing page](docs/images/landing.png)

## What it does

- **Write it, read it back.** "Long ETH 20x with $50 if it breaks $1,600 and funding stays under
  0.01% an hour. 20% stop." becomes rules shown as sentences: when, what, how much, when to exit.
- **Edit in words.** "Make the stop 5%" changes the rules and shows the new sentences.
- **Backtest.** Up to 90 days of real Phoenix prices and hourly funding, through the same engine
  that runs live.
- **Run.** Practice (real prices, pretend money), alerts only, or live from your own wallet.
- **Perps on Phoenix.** Isolated positions, take-profit and stop placed on Phoenix itself.
- **Prediction markets on Jupiter.** Buy YES or NO, sell, and claim winnings automatically.
- **Many triggers.** Price, indicators, funding, liquidations, prediction odds, macro calendars,
  sports results, news and more.
- **Limits.** Per-run allocation, total exposure, leverage, daily loss and a kill switch, checked
  before every order. Exits are never blocked.
- **Explains itself.** A run that has not traded shows each condition, its live value and how far
  it is from firing.

![A strategy, its rules and a 90-day backtest](docs/images/strategy.png)

![A running strategy](docs/images/run.png)

![Jupiter prediction markets](docs/images/predictions.png)

## How it works

```
idea (words or a chart screenshot)
  -> AI draft with market search tools         apps/api/src/ai
  -> strategy graph, validated                 packages/strategy
  -> backtest on real history                  apps/api/src/backtest, packages/engine (replay)
  -> run: tick loop, risk checks, exits        packages/engine
  -> executor: paper, or live on Solana        packages/execution
       Phoenix perps                           packages/execution/src/phoenix
       Jupiter prediction markets              packages/execution/src/jupiter-prediction
```

**One evaluator.** `evaluate()` is pure and deterministic. The same code runs live, practice,
backtests and audits, and emits order intents with idempotency keys. `checkIntents()` applies the
stricter of the strategy's and the user's caps.

**One rule for what may trade.** `scopeProblems` in `packages/strategy/src/validate.ts` refuses any
open or close that is not a Phoenix perp or a Jupiter outcome. The API applies it to every AI draft
and every run that trades.

**Phoenix perps.** Market data from Phoenix's public API (`https://perp-api.phoenix.trade`) in
`packages/venues/src/phoenix`. Orders are built with Phoenix's SDK `@ellipsis-labs/rise`:

- opens and reduce-only closes with `placeIsolatedMarketOrder`, take-profit and stop attached as
  Phoenix trigger orders
- USDC into the Phoenix account with `buildEmberDeposit` and `buildDepositFunds`
- one-time registration through `build-register-ixs` and `send-register-ixs`
- trader state and fills from `/v1/trader/...`, markets and fees from `/v1/view/exchange/markets`
- an optional Flight builder authority (`PHOENIX_BUILDER_AUTHORITY`) for a builder fee

**Jupiter prediction markets.** `packages/execution/src/jupiter-prediction` calls
`https://api.jup.ag/prediction/v1`: `POST /orders` to buy or sell, `DELETE /positions/{id}` to
close, `POST /positions/{id}/claim` to claim, `POST /execute` to land the signed transaction.
Winnings are claimed every 10 minutes.

**Every transaction is checked before it is signed.** It is simulated, then decoded and compared
with what Jinx asked for (`inspectPhoenixTransaction`, `inspectPredictionTransaction`). For
Jupiter that means only `create_order` and `claim`, the user as owner and payer, the right market,
side and direction, no more deposited or sold than requested, and claims paid to the user's own
token account. Sent orders are recorded by client id, so a restart never sends one twice.

**Wallet.** Each user trades from a Privy embedded Solana wallet they own and can export. Jinx is a
limited signer: a Privy key quorum whose policy only allows the Phoenix, Flight, Ember and Jupiter
prediction programs and the token programs they need. Jinx never holds user funds.

**Drafting.** The idea goes to Claude with two tools, `search_markets` and `submit_strategy`, so a
draft names real Phoenix symbols and real Jupiter market ids. Without an API key a template drafts
simple strategies.

## Repository

```
apps/web              Next.js landing page and app (/home, /new, /strategy, /run, /markets, /portfolio, /wallets)
apps/api              Hono API: markets, AI drafting and edits, library, backtests, runs, SSE, Telegram, MCP
packages/strategy     Strategy schema, validator, pure evaluator, risk checks
packages/venues       Market data, catalog and signals (Phoenix, Jupiter, Polymarket odds, macro, sports, news)
packages/engine       Tick loop, paper executor, exits, SQLite persistence, replay
packages/execution    Live execution on Solana: Phoenix perps, Jupiter prediction markets, transaction inspection
```

TypeScript on Node 24. Hono with server-sent events, SQLite with hourly backups, Next.js 16,
Vitest. More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/STATUS.md](docs/STATUS.md).

## Run it locally

Requires Node 24 (the API runs TypeScript directly).

```bash
npm install
npm run dev -w @jinx/api     # API on :8787 (set ANTHROPIC_API_KEY for AI drafting)
npm run dev -w @jinx/web     # web on :3000, then open http://localhost:3000/home
npm run seed -w @jinx/api    # optional demo runs
```

Without `PRIVY_APP_ID` the API runs in local mode on 127.0.0.1 with sign-in off. That is enough to
draft, backtest and practice. `JINX_GUESTS=1` serves the same publicly, one guest per browser (see
[docs/DEPLOY.md](docs/DEPLOY.md)).

Check Phoenix and Jupiter on mainnet without spending anything. These build real orders, simulate
them and sign nothing:

```bash
cd apps/api
node --env-file-if-exists=.env scripts/phoenix-check.ts --wallet auto --usd 20 --leverage 2
node --env-file-if-exists=.env scripts/prediction-check.ts --owner auto --usd 5
```

## Tests

```bash
npm test             # 457 tests across the five packages
npm run typecheck
npm run build        # static web build
```

## Environment

Names only. Copy `apps/api/.env.example` and `apps/web/.env.example` and fill in your own values.

| Name | For |
|---|---|
| `ANTHROPIC_API_KEY` | AI drafting and edits (template without it) |
| `PRIVY_APP_ID`, `PRIVY_APP_SECRET`, `PRIVY_VERIFICATION_KEY` | Sign-in, required for a public server |
| `PRIVY_AUTHORIZATION_KEY` | Jinx's limited signer key for user wallets |
| `SOLANA_RPC_URL` or `HELIUS_API_KEY` | Mainnet RPC |
| `JUPITER_API_KEY` | Jupiter Prediction Market API |
| `JINX_SOL_LIVE` | `1` turns on live Solana trading |
| `JINX_PHOENIX_LIVE` | `1` sends real Phoenix orders, otherwise they are built and simulated only |
| `JINX_PREDICTIONS_LIVE` | `0` turns live prediction trading off |
| `PHOENIX_BUILDER_AUTHORITY` | Phoenix builder fee |
| `JINX_LIVE_MAX_ALLOCATION_USD`, `JINX_LIVE_MAX_TOTAL_USD` | Live caps |
| `TELEGRAM_BOT_TOKEN` | Alerts |

Web: `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_PRIVY_APP_ID`. Deployment: [docs/DEPLOY.md](docs/DEPLOY.md).

## Before and during the hackathon

Jinx is an extended project.

**Before** (2026-10-12 to 2026-12-07): the author's earlier strategy agent under another name. It
already had the strategy graph, the pure evaluator, the paper engine with exits and risk checks, AI
drafting, the backtester framework, Privy wallets with a limited signer, Telegram alerts and the MCP
connector. It traded on other venues and already read Jupiter prediction prices as a signal.

**During** (from 2026-12-07):

- Phoenix perps end to end: market data, catalog, candles and funding history for backtests, an
  executor on `@ellipsis-labs/rise` with isolated positions and on-venue take-profit and stop,
  registration and deposits, transaction inspection, paper fills priced with Phoenix's taker fee
- live trading of Jupiter prediction markets: buy, sell, close and claim, transaction inspection
  against the prediction program's own instruction layout, automatic claims
- `scopeProblems`, one rule for what may trade, applied to every draft and run
- AI drafting rewritten around Phoenix symbols and Jupiter markets
- mainnet check scripts `apps/api/scripts/phoenix-check.ts` and `apps/api/scripts/prediction-check.ts`
- removal of every other venue and product
- the Jinx name, mark, landing page and app redesign

This repository starts from the hackathon version. Earlier history is not included.

## Limitations

- **No real-money run yet.** Phoenix and Jupiter orders are built, inspected and simulated on
  mainnet. Neither venue has been traded with real money by a person yet.
- **Prediction-market backtests.** Jupiter has no price history to replay yet, so price triggers on
  prediction markets cannot fire in a backtest. News, posts on X and other live-only signals have no
  history either.
- **AI drafting can misread.** That is why every draft is shown as sentences and validated before it
  can run.
- **Hosted signer.** Live runs need the server to hold a limited signer for your wallet. Its policy
  only allows the trading programs, but it is still a server-side key.
- **Region.** Jupiter refuses prediction orders from some countries, judged by the server's IP.
- **Not financial advice.** Leverage and prediction markets can lose all of the money put in.
