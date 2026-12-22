# Status: where Jinx stands

_Last updated 2026-12-07. Numbers below were verified by running the code._

## What Jinx is (decided 2026-12-07)

An agent that trades perps and prediction markets for you, from rules you write in plain words. Both
on Solana, from the user's own wallet:

- **Perps on Phoenix** (phoenix.trade): crypto plus stocks, commodities and FX, margined in USDC.
- **Prediction markets on Jupiter** (Polymarket and Kalshi books on Solana, settled in USDC).

Everything else was removed: the token launchpad and its pages, Solana token swaps and memecoin
trading, HIP-3 stocks and xStocks, options (Deribit, Derive), liquidity pools (Meteora DLMM), lending
(Kamino, Jupiter Lend), the token rewards, revenue and treasury jobs, and the social, Fomo, X bot and
pump.fun callout features.

What a strategy may trade is enforced in one place, `scopeProblems` in
`packages/strategy/src/validate.ts`: an open or close must be a Phoenix perp or a Jupiter outcome, and
copy trading is not offered. The API applies it to every new run that trades (practice or live) and to
every AI draft; anything else can still run as alerts only. Polymarket odds stay as a watch-only signal.

## Checks

| Check | State |
|---|---|
| `npm test` | Green: 457 tests pass (api 124, engine 91, execution 50, strategy 50, venues 142) |
| `npm run typecheck` | Green in every workspace |
| `npm run build -w @jinx/web` | Green on Next 16.4.6 |

## What exists

| Part | What it does |
|---|---|
| `packages/strategy` | The strategy graph: schema, validation (incl. `scopeProblems`), pure evaluator, risk checks, graph projection, examples |
| `packages/venues` | Market data, catalog and signal providers. Catalog products: `perps` (Phoenix) and `predictions` (every Jupiter market, no topic filter, tradable first; Polymarket odds after). Signals: prices, indicators, funding, liquidations, odds, macro, calendar, weather, sports, live games, sky, space weather, unlocks, news, X |
| `packages/engine` | Runtime: tick loop, paper executor (Phoenix fees, slippage), TP/SL/trailing/time exits, ladders, funding, settlement of resolved outcomes, SQLite persistence, replay |
| `packages/execution` | Live execution: Phoenix perps and Jupiter prediction markets, each transaction inspected before the user's wallet signs |
| `apps/api` | HTTP API: markets, library, thesis → strategy and plain-language edits (Claude with market search, without a key a strict sentence reader that refuses what it can't read in full), backtests, runs, Privy sign-in, leaderboard, autopilots, SSE, Telegram alerts, MCP connector |
| `apps/web` | Landing page and app: builder with plain-English rules, runs, strategies, markets (Perps and Predictions), leaderboard, wallets, settings |

## Live trading on Solana

Users get a Jinx trading wallet on Solana: a Privy embedded wallet they own and can export. They add
Jinx as a limited signer (a Privy key quorum and a policy that only allows the programs Jinx needs).
Every transaction Jinx builds is inspected before signing.

- **Phoenix perps** (`apps/api/src/live/phoenix.ts`): real orders with `JINX_PHOENIX_LIVE=1`, otherwise
  built and simulated only. The wallet is registered with Phoenix once and USDC is moved into its
  Phoenix account; each open is an isolated position with its take-profit and stop on Phoenix.
  `PHOENIX_BUILDER_AUTHORITY` sets Jinx's builder fee once registered.
- **Jupiter prediction markets** (`apps/api/src/live/predictions.ts`): on unless
  `JINX_PREDICTIONS_LIVE=0`. Market orders of at least $5; winnings are claimed every 10 minutes.

To switch Solana trading on: `PRIVY_AUTHORIZATION_KEY` (P-256 private key, base64 PKCS8),
`JINX_SOL_LIVE=1`, a private `SOLANA_RPC_URL`, `JUPITER_API_KEY`, and optionally
`JINX_SOL_MAX_ALLOCATION_USD`.

## Backtesting

`POST /backtest` replays up to 90 days of real history through the same engine. Phoenix perps have
price and hourly funding history. Prediction-market price history is not available yet, so the panel
says when a trigger couldn't fire. News, posts on X and other live-only signals have no history.

## Fees

Paper fills use Phoenix's taker fee (3.5 bps) plus Jinx's builder fee (10 bps), and 10 bps on
prediction markets (`packages/engine/src/fees.ts`). Live, Jinx earns Phoenix's builder fee once
`PHOENIX_BUILDER_AUTHORITY` is registered; live prediction-market orders carry no Jinx fee yet. There
is no token and no holder discount (the old holder-discount code was removed on 2026-12-07).

## Removed on 2026-12-07, and what was kept on purpose

Hyperliquid (live service, agent wallets, native stops, deposits and withdrawals, builder-fee scripts,
HIP-4 outcomes, copy trading and the top-traders board), Papertrade, Rift, PAPER staking, the token
listings feed and the holder discount are gone, with their routes and unused dependencies. Old live
runs on Hyperliquid are no longer loaded; any position still open there stays on Hyperliquid.

Kept on purpose:
- **Schema kinds** `token`, `spot`, `synth` and `option`, Hyperliquid venues, the copy action and the
  `token_onchain`, `trader`, `wallet` and `yield` signals stay in the schema so stored strategies and old
  runs still load. `scopeProblems` keeps them from trading and the AI never offers them.
- **Account database columns** for Hyperliquid agent wallets, so old account rows still read.
- **Phoenix's own HYPE, PUMP and MET perps** are tradable and listed last when browsing.

## Not built yet

1. A first end-to-end Phoenix and Jupiter run with real money by a person, then legal review.
2. Prediction-market price history for backtests.
3. Reconciling Solana wallet balances against positions when a user moves funds out by hand.
