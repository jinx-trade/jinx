# @jinx/strategy

The strategy graph: one versioned, typed document that the AI writes, the UI
renders, the runtime executes, and users fork. Everything else builds on this.

```
signals ──refs──▶ triggers ──on──▶ actions
(what we watch)   (when)           (what we do)
```

## Concepts

| Piece | File | What it is |
| --- | --- | --- |
| **Instrument** | `instruments.ts` | What a strategy trades: `perp` (Phoenix: crypto, stocks, commodities, FX) or `outcome` (Jupiter prediction markets; Polymarket odds are watch-only). Stocks are an `assetClass`, not a kind. Older kinds (`spot`, `token`, `synth`, `option`) and Hyperliquid venues stay in the schema so stored strategies load; `scopeProblems` in `validate.ts` keeps them from trading. |
| **Signal** | `signals.ts` | Data the strategy watches: `price`, `indicator`, `funding`, `liquidity`, `liquidations`, `odds`, `social`, `post_match`, `news`, `forecast`, `macro`, `calendar`, `sports`, `match`, `sky`, `space_weather`, `unlock`, `model`, `position` (plus a few older kinds kept for stored strategies). Each kind declares typed output fields. Signals say *what* to observe, never which provider; that's a runtime concern. |
| **Trigger** | `strategy.ts` + `expr.ts` | A condition over signal fields (`"nino.value"`), in a closed expression language: comparisons, `and`/`or`/`not`, `between`, `crosses_above/below`, arithmetic. Plus `forMinutes` (must hold), `cooldownMinutes`, `maxFires`. |
| **Action** | `actions.ts` | `open` (size, leverage, TP/SL/trailing/time exits), `close` (one instrument or all), `notify` (alerts only). `on` lists the triggers it listens to. Older action types stay in the schema for stored strategies and never trade. |
| **RiskPolicy** | `strategy.ts` | Caps on position, exposure, leverage, daily loss; mandatory stops; slippage and price-impact limits. |
| **Deployment** | `strategy.ts` | A user running a strategy: paper/live, allocation, personal caps. `effectiveRisk()` = the stricter of strategy and user. |

Graph edges are **derived**, never stored (`toGraph()`), so the graph can't drift from the logic.

## Pipeline

```ts
import { validateStrategy, evaluate, checkIntents, initialState } from "@jinx/strategy";

const v = validateStrategy(llmOutput);            // zod parse + semantic checks
if (!v.ok) return v.errors;                         // e.g. "btc.sentiment: price signals have no field…"

let state = initialState(v.strategy);
// every tick, the runtime fetches signal values and calls:
const { intents, triggers, state: next } = evaluate(v.strategy, { now, signals, equityUsd, positions }, state);
const { approved, rejected } = checkIntents(intents, { risk, equityUsd, exposureUsd, dailyPnlPct, usdPrices, tokenFacts });
// approved → executor (Phoenix perps, Jupiter prediction markets), deduped by intent.key
state = next;
```

Design rules:
- **Pure and deterministic.** `evaluate` and `checkIntents` do no I/O and never read the clock, so live trading, paper trading, backtests and audits run the same code.
- **Unknown is never true.** Missing or stale data (per-kind `maxAgeSeconds`) evaluates to unknown, and unknown never fires.
- **Edge-triggered.** A trigger fires when it *becomes* met, then re-arms once its condition goes false. Cooldowns delay a fire, they don't drop it.
- **Fail closed.** Risk checks reject when data is missing (no price for a native size). Exits and alerts are never blocked.
- **Idempotent.** Every intent has a deterministic `key`; the executor must never run the same key twice.

## Files

- `src/examples/`: example strategies on Phoenix perps and Jupiter prediction markets (`examples`), plus a few extra test fixtures. Test fixtures and few-shot examples for the thesis → graph model.
- `strategy.schema.json`: JSON Schema for structured LLM output (`npm run schema -w @jinx/strategy` regenerates it).
- `test/`: validation, evaluator semantics (staleness, three-valued logic, `forMinutes`, edges, cooldowns, crossings, reentry), risk checks.

```bash
npm test -w @jinx/strategy
npm run typecheck -w @jinx/strategy
```
