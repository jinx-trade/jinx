# @jinx/venues

Real market data from public APIs for Jinx's two products, perps on Phoenix and prediction markets
on Jupiter, plus the signal providers strategies watch. It is **read-only**: nothing here signs a
transaction, creates an account or sends an order.

```ts
import { createVenues } from "@jinx/venues";

const v = createVenues();                                   // options: fetch, timeouts, URLs, jupiterApiKey, solanaRpcUrl…
await v.catalog.list("perps", { search: "nvda" });          // MarketListing[] sorted by 24h volume
await v.catalog.list("predictions", { search: "fed" });     // Jupiter markets first, Polymarket odds after
await v.marketData.getQuote(instrument, { side: "buy", sizeUsd: 5_000 }); // fillPrice + priceImpactBps
await v.signals.fetch(signal, Date.now());                   // SignalSnapshot | null (never throws)
```

`createVenues` returns `{ marketData, catalog, signalProviders, signals, tokenFacts, history, ctx }`.
`signals` is a router over `signalProviders`, keyed by kind. The package runs under plain Node 24 with
type stripping (`erasableSyntaxOnly`).

## Products

| Product | Source |
| --- | --- |
| **perps** | Phoenix perps API (`perp-api.phoenix.trade`): markets, marks, funding, open interest, order books, candles. Crypto plus stock, index, commodity and FX perps (`meta.assetClass`) |
| **predictions** | Jupiter Prediction `/prediction/v1/events` (trending when browsing, Jupiter search when searching), `/markets/{id}`, `/orderbook/{id}`: Polymarket and Kalshi books on Solana, settled in USDC. Every category Jupiter lists is shown; nothing is filtered by topic. Polymarket's own odds are listed after them as watch-only signals |

When browsing perps, a few Phoenix markets named after other trading venues (HYPE, PUMP, MET) are
listed last; typing the symbol puts them in their normal place. `retiredInstrument()` marks the kinds
Jinx no longer trades (Hyperliquid perps, spot and outcomes, synthetic perps), so quotes for them
are refused.

## Signals

| Signal | Mode | Source |
| --- | --- | --- |
| `price` | live | Phoenix mark + 1m candles (5m / 1h / 24h change); Jupiter or Polymarket outcome price |
| `funding` | live | Phoenix funding (hourly) and open interest; `oi_zscore_30d` and OI change from our own OI sampler (below) |
| `liquidity` | live | Order book depth within 2%, spread, price impact for $1k |
| `odds` | live | Jupiter mid (24h change unknown; volume only for single-market events); Polymarket odds |
| `liquidations` | live | Binance and Bybit public liquidation streams, one-minute buckets kept 25 hours |
| `indicator` | live | Computed from Phoenix candles |
| `macro`, `forecast` | live | FRED, Frankfurter (ECB), Fear and Greed, CoinGecko, DefiLlama, Open-Meteo weather, NOAA |
| `calendar` | live / **static** | `custom` is exact; FOMC, CPI, NFP and central-bank dates come from published schedules in `src/signals/calendar.ts` and need refreshing each year |
| `sports`, `match` | live | ESPN standings and live games |
| `sky`, `space_weather` | live | Computed astronomy; NOAA Space Weather Prediction Center |
| `unlock` | live | DefiLlama emissions |
| `news` | live | Public RSS feeds (crypto and markets), no key |
| `social`, `post_match` | live when an X key is set | Posts on X (`signals/x.ts`) |
| `model` | **simulated** | Deterministic noise anchored to the market price; a strategy using it only runs as alerts |
| `position` | n/a | The engine produces this signal |

Older strategies may still hold `token_onchain`, `trader`, `wallet` and `yield` signals. Their
providers stay so those strategies load and show data, but the AI never offers them and they cannot
drive a trade.

### Instrument conventions
- Phoenix perp: `{ kind: "perp", venue: "phoenix", symbol: "SOL" }`. Key `phx:perp:SOL`.
- Jupiter outcome: `{ kind: "outcome", venue: "jupiter", market: "<marketId e.g. POLY-2589812>", outcome: "YES" | "NO" }`.
- Polymarket outcome (watch only): `{ kind: "outcome", venue: "polymarket", market: "<id>", outcome }`.
- Quotes may include `depthExhausted: true` (`VenueQuote extends Quote`) when the visible book can't absorb the size.

## Open-interest history (`src/oi-history.ts`)
Phoenix has no OI history endpoint, so every Phoenix markets read records each perp's OI into a
per-coin ring of hourly buckets (last value in the hour wins, 30 days kept). Pass
`createVenues({ oiHistoryPath })` to persist it as JSON (atomic write, at most every 5 min); the
default is in memory. `funding.oi_zscore_30d` = (latest OI − mean) / stdev once ≥ 24 buckets exist,
else null.

## Historical data for backtests (`src/history.ts`)
`createVenues().history` (`VenueHistory`, implements `HistoryProvider`) serves
`candles(instrument, interval, start, end)` and `funding(instrument, start, end)`.

| Product | Source |
| --- | --- |
| Phoenix perps | Phoenix candles (1m to 1d) and hourly funding rates |
| Prediction outcomes | unsupported for now; `unsupportedReason()` says so |

Series are cached in memory as merged ranges (only missing head/tail bars are fetched).

## HTTP, caching and rate limits
`src/http.ts` is shared by every client: a timeout (10 s default), retries on network errors, 429
and 5xx (exponential backoff with jitter, honouring `Retry-After`), a TTL cache, coalescing of
identical in-flight requests, and at most 6 concurrent requests per host.

- **Jupiter lite-api**: free tier with a low rate limit. Pass `jupiterUrl: "https://api.jup.ag"` and
  `jupiterApiKey` for production limits.
- **Solana public RPC**: aggressively rate limited. Set `solanaRpcUrl` to a private RPC.

## Development
```bash
npm test -w @jinx/venues          # offline: fetch is injected, fixtures in test/fixtures (trimmed real responses)
npx tsc --noEmit -p packages/venues
```
