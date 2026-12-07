# Jinx architecture

Jinx turns a market thesis into a strategy graph and runs it, non-custodially, on Solana:
**perps on Phoenix and prediction markets on Jupiter**.

```
                ┌──────────────────────────── apps/web ────────────────────────────┐
                │ Landing page (static)      App: builder · markets · runs · library │
                └───────────────▲───────────────────────────────▲──────────────────┘
                                │ HTTP + SSE                    │ renders @jinx/strategy graphs
┌─────────────────────────────── apps/api (Hono) ───────────────────────────────────┐
│ /ai/generate   thesis → strategy (Claude + search_markets/submit_strategy tools,  │
│                deterministic template fallback)                                    │
│ /markets       catalog per product      /strategies  library: save, fork, validate │
│ /deployments   runs, controls           /events/stream  live engine events (SSE)   │
└──────────┬───────────────────────────────┬───────────────────────────┬────────────┘
           │                               │                           │
  ┌────────▼────────┐            ┌─────────▼─────────┐        ┌────────▼────────┐
  │ @jinx/strategy  │            │   @jinx/engine    │        │  @jinx/venues   │
  │ schema, validate│◀───────────│ tick loop, paper  │───────▶│ market data,    │
  │ evaluate (pure) │            │ broker, exits,    │        │ catalogs, signal│
  │ risk checks     │            │ persistence (SQL) │        │ providers       │
  │ graph projection│            │ Executor interface│        └────────┬────────┘
  └─────────────────┘            └─────────┬─────────┘                 │ public APIs
                                           │ live intents              │ Phoenix · Jupiter
                                  ┌────────▼─────────┐                 │ Polymarket · NOAA
                                  │ @jinx/execution  │                 │ FRED · …
                                  │ Phoenix perps,   │
                                  │ Jupiter predict- │
                                  │ ion markets, tx  │
                                  │ inspection       │
                                  └──────────────────┘
```

## The pipeline, one tick

1. **Signals.** For every signal in the strategy, the engine asks the provider registered for its
   kind (`@jinx/venues`) for a snapshot. Missing or stale data is *unknown*.
2. **Evaluate.** `evaluate()` (pure, deterministic) computes trigger states and emits order
   **intents** with idempotency keys. Same code for live, paper, backtest and audit.
3. **Risk.** `checkIntents()` applies the stricter of strategy and user caps: position size,
   exposure, leverage, daily loss and kill switch. Fail-closed. Exits are never blocked.
4. **Execute.** Approved intents go to an `Executor`: paper, or the Phoenix and Jupiter prediction
   executors in `@jinx/execution` for live, signed by the user's own Solana wallet after inspection.
5. **Monitor.** Every tick marks positions and enforces TP / SL / trailing / time exits.

## Products → venues

| Product | Venue | Custody model |
|---|---|---|
| Perps (crypto, stocks, commodities, FX) | Phoenix, on Solana | The user's own Solana wallet; Jinx is a limited signer, every transaction inspected |
| Prediction markets | Jupiter Prediction, on Solana | Same wallet and signer; winnings claimed back to the wallet |

What a strategy may trade is checked by `scopeProblems` (`packages/strategy/src/validate.ts`).
Polymarket odds are a watch-only signal.

## Fees

Jinx earns a builder fee on live Phoenix perps once `PHOENIX_BUILDER_AUTHORITY` is registered. Live
prediction-market orders carry no Jinx fee yet. Paper fills model 10 bps on both (`packages/engine/src/fees.ts`),
tracked as `builderFeesUsd` per deployment.

## Running locally

```bash
npm install
npm run dev -w @jinx/api     # API on :8787 (ANTHROPIC_API_KEY enables AI generation)
npm run dev -w @jinx/web     # web on :3000 (landing + /app)
npm test                     # all packages
```
