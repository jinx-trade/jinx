# Jinx: hackathon submission

Built for the Perps and Prediction Markets Hackathon on Solana. Main track.

## One line

Describe a trade in plain English. Jinx reads it into rules you can check, backtests them on past
prices, then runs them from your own Solana wallet: perps on Phoenix, prediction markets on Jupiter.

## The problem

Most traders have conditional ideas, not single clicks: "long SOL 3x if it breaks yesterday's high
and funding stays under 0.01% an hour, 10% stop", or "buy YES on a Fed cut if the odds drop below
40%, sell above 70%". Today that means watching charts all day or writing a bot. Bots are code, so
most people cannot read what theirs will do, and a bot that misreads an idea trades the wrong thing
with real money.

Jinx keeps the idea in words and makes every step checkable before money moves:

1. You write the idea the way you would say it.
2. Jinx turns it into a strategy and shows it back to you as sentences (when, what, how much, when to
   exit), so you can see exactly what it understood.
3. You backtest it on up to 90 days of real Phoenix prices and funding.
4. You run it as practice (pretend money at real prices), as alerts only, or live from your own wallet.

## What it does

- **Perps on Phoenix.** Crypto, stocks, commodities and FX perps, margined in USDC. Every open is an
  isolated position with its take-profit and stop placed on Phoenix itself, so exits do not depend on
  Jinx staying online.
- **Prediction markets on Jupiter.** Every Jupiter prediction market (Polymarket and Kalshi books on
  Solana, settled in USDC): buy YES or NO, sell, and claim winnings automatically.
- **Triggers from many signals.** Price, indicators (RSI, moving averages, MACD, Bollinger, ATR),
  funding, liquidations, prediction odds, Fear and Greed, macro and central bank calendars, sports
  results, news and more. Polymarket odds can be watched as a signal; only Jupiter markets are traded.
- **Edits in words.** "Make the stop 5%" or "only on weekdays" changes the strategy and shows the new
  sentences.
- **Limits that fail closed.** Per-run allocation, total exposure, leverage, daily loss and a kill
  switch, checked before every order. Exits are never blocked.
- **Explains itself.** For a run that has not traded, Jinx shows each condition with its live value
  and how far it is from firing.
- **Alerts and agents.** Telegram alerts, and an MCP connector so other agents can draft and run
  strategies.

## How it works

```
thesis (words or a chart screenshot)
  -> AI drafting with market search tools          apps/api/src/ai
  -> strategy graph, validated                     packages/strategy (schema, validate, evaluate)
  -> backtest on real history                      apps/api/src/backtest, packages/engine (replay)
  -> run: tick loop, risk checks, exits            packages/engine
  -> executor: paper, or live on Solana            packages/execution
       Phoenix perps                               packages/execution/src/phoenix
       Jupiter prediction markets                  packages/execution/src/jupiter-prediction
```

**One evaluator for everything.** `evaluate()` is pure and deterministic. The same code runs live,
practice, backtests and audits, and emits order intents with idempotency keys. `checkIntents()`
applies the stricter of the strategy's and the user's caps.

**What may trade is enforced in one place.** `scopeProblems` in `packages/strategy/src/validate.ts`
refuses any open or close that is not a Phoenix perp or a Jupiter outcome. The API applies it to
every AI draft and every new run that trades.

**Phoenix (perps).** Market data comes from Phoenix's public API (`https://perp-api.phoenix.trade`:
markets, stats, order books, candles, hourly funding) in `packages/venues/src/phoenix`. Orders are
built with Phoenix's TypeScript SDK `@ellipsis-labs/rise` 0.13 (`createPhoenixClient`):

- opens and reduce-only closes: `client.api.orders().placeIsolatedMarketOrder(...)`, with the
  take-profit and stop-loss attached as Phoenix trigger orders
- USDC into the Phoenix account: `client.ixs.buildEmberDeposit` and `client.ixs.buildDepositFunds`
- one-time registration: `POST /v1/exchange/build-register-ixs`, then `POST /v1/exchange/send-register-ixs`
  (Phoenix co-signs and sends)
- account and fills: `GET /v1/trader/state/{authority}`, `GET /v1/trader/{authority}/trades-history`,
  market grid and fees from `GET /v1/view/exchange/markets`
- an optional Flight builder authority (`PHOENIX_BUILDER_AUTHORITY`) for a builder fee on fills

Every Phoenix transaction is simulated, then checked by `inspectPhoenixTransaction` before the
user's wallet signs it. Sent orders are recorded by client id so a restart can never send the same
order twice.

**Jupiter (prediction markets).** `packages/execution/src/jupiter-prediction` calls the Jupiter
Prediction Market API (`https://api.jup.ag/prediction/v1`):

- buy: `POST /orders` with the market, side and USDC deposit; sell: `POST /orders` with contracts
- close: `DELETE /positions/{positionPubkey}`; claim: `POST /positions/{positionPubkey}/claim`
- land the signed transaction: `POST /execute`
- read: `GET /positions`, `GET /orders/status/{orderPubkey}`, `GET /markets/{marketId}`,
  `GET /trading-status`

Jupiter returns unsigned transactions that its order authority has co-signed. Before the user's
wallet signs, `inspectPredictionTransaction` decodes the prediction program's instruction and checks
it against what Jinx asked for: only `create_order` and `claim`, the user as owner and payer, the
right market hash, side and direction, no more deposited or sold than requested, Jupiter's order
authority as the only other signer, and claims paid into the user's own token account. Winnings are
claimed every 10 minutes.

**Wallet and custody.** Each user gets a Solana trading wallet: a Privy embedded wallet they own and
can export. Jinx is added as a limited signer (a Privy key quorum with a policy that only allows the
Phoenix, Flight, Ember and Jupiter prediction programs and the token programs they need). Jinx never
holds user funds.

**Drafting.** The thesis goes to Claude (Anthropic API) with two tools, `search_markets` and
`submit_strategy`, so the draft names real Phoenix symbols and real Jupiter market ids. Without an
API key a deterministic template drafts simple strategies.

**Stack.** TypeScript on Node 24. Hono API with SSE, SQLite persistence and hourly backups.
Next.js web app. Vitest (457 tests across the five packages in the public repository).

## Why Solana

Both venues sit on the same chain and settle in the same USDC, so one wallet and one signer policy
cover perps and prediction markets. Fast, cheap transactions let an agent act on a rule within
seconds of it firing, and every order the agent sends is a public, inspectable transaction.

## What was built during the hackathon

Jinx is an extended project, and we want the line to be clear.

The public repository starts from one commit of the current code, because the earlier history
belongs to the previous product. Dates and commit ids below are from the private working
repository.

**Before the hackathon** (commits from 2026-10-12 to 2026-12-07 07:54 CET, the `main` branch): the
author's earlier strategy agent under a different name. It already had the strategy graph, the pure
evaluator, the paper engine with exits and risk checks, AI drafting, the backtester framework, Privy
wallets with a limited signer, Telegram alerts and the MCP connector. It traded on other venues, and
it already read Jupiter prediction market prices as a signal.

**During the hackathon** (from 2026-12-07, branch `perps-predictions`, commits `02b8d2a`, `fc427a8`,
`23ce661` and work after them):

- Phoenix perps end to end: market data, catalog, candles and funding history for backtests, a
  Phoenix executor on `@ellipsis-labs/rise` with isolated positions and on-venue TP/SL, registration
  and deposits, transaction inspection, and paper fills priced with Phoenix's taker fee
- live trading of Jupiter prediction markets: buy, sell, close and claim, transaction inspection
  against the prediction program's own instruction layout, and automatic claims
- `scopeProblems`: one rule for what may trade, applied to every draft and run
- AI drafting rewritten around Phoenix symbols and Jupiter markets
- mainnet check scripts `apps/api/scripts/phoenix-check.ts` and `apps/api/scripts/prediction-check.ts`,
  which build real orders and simulate them on mainnet without signing
- removal of every other venue and product (other perps venues, token launches and swaps, stocks,
  options, liquidity pools, lending, copy trading, social features)
- the Jinx name, mark, landing page and app redesign
- a public practice demo: one guest per browser, no sign-in, no wallets

## What is live and what is not

| Part | State |
|---|---|
| Market data (Phoenix, Jupiter, signals) | Live |
| Public demo | https://jinx-eight.vercel.app, practice only: draft, backtest and start practice runs without an account. Wallets, sign-in and real-money trading are off there |
| AI drafting and plain-language edits | Live with `ANTHROPIC_API_KEY`; a simpler template drafter without one, which the public demo uses for now |
| Backtests | Phoenix perps: 90 days of real hourly prices and funding, fees included, from the Test panel on the new-strategy page and on every strategy page (`POST /backtest`). The result says when a trigger has no history to replay. Prediction markets: no odds history yet, so the panel says so and offers practice instead |
| Practice runs | Live prices, pretend money, Phoenix fees modeled |
| Phoenix live orders | Built and simulated on mainnet. Real sends are switched on with `JINX_PHOENIX_LIVE=1` and have not been run with real money yet |
| Jupiter prediction live orders | Built, inspected and simulated on mainnet. Real sends need `JINX_SOL_LIVE=1`; not yet run with real money |
| First real-money run by a person | Not done yet. Planned before any public launch, followed by a legal review |

## Sponsor and partner technology

- **Solana**: all trading, one wallet for both products.
- **Phoenix**: perps market data, order building (`@ellipsis-labs/rise`), trader accounts, on-venue
  TP/SL, builder fee.
- **Jupiter**: Prediction Market API for markets, orders, positions and claims; price data.
- **Helius**: Solana RPC (`HELIUS_API_KEY` sets the mainnet RPC when no other `SOLANA_RPC_URL` is
  given) and wallet data for the wallet signal.
- Also used: Privy (embedded wallets and signer policies), Anthropic Claude (drafting).

## Team

- [OWNER: name, role, X or GitHub handle]

## Links

- Live app: [OWNER: confirm] https://jinx-eight.vercel.app (practice demo, no sign-in)
- Repository: [OWNER: confirm] https://github.com/jinx-trade/jinx
- Demo video: https://jinx-eight.vercel.app/jinx-demo.mp4 (96 s, with sound)
