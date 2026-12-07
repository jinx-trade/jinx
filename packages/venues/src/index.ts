/**
 * @jinx/venues: real market data from public APIs for every Jinx product
 * (perps and prediction markets), plus signal providers
 * and token safety facts. Read-only: nothing here signs or sends orders.
 */
import type { Catalog, SignalProvider } from "./types.ts";
import { Yields } from "./signals/yields.ts";
import { createContext, type VenueContext, type VenueOptions } from "./context.ts";
import { VenueMarketData } from "./market-data.ts";
import { VenueCatalog } from "./catalog.ts";
import { VenueTokenFactsProvider } from "./tokens.ts";
import { createSignalProviders, SignalRouter } from "./signals/index.ts";
import { VenueHistory } from "./history.ts";

export type * from "./types.ts";
export type { VenueOptions, VenueContext } from "./context.ts";
export type { VenueQuote } from "./market-data.ts";
export type { VenueTokenFacts } from "./tokens.ts";
export { Http, HttpError, type FetchFn, type HttpOptions, type RequestOptions } from "./http.ts";
export { VenueMarketData, retiredInstrument } from "./market-data.ts";
export type { PostMatcher, Tweet } from "./signals/x.ts";
export type { LeaderTrade, HeliusTx } from "./signals/wallet.ts";
export { HeliusWallets } from "./signals/wallet.ts";
import type { LeaderTrade } from "./signals/wallet.ts";
export { OiHistory, type OiHistoryOptions, type OiSample } from "./oi-history.ts";
export { LiquidationFeed, coinOf, symbolOf, parseBinance, parseBybit, type LiqEvent, type LiquidationFeedOptions } from "./liquidations.ts";
export { VenueCatalog } from "./catalog.ts";
export { VenueTokenFactsProvider } from "./tokens.ts";
export { SignalRouter, createSignalProviders } from "./signals/index.ts";
export { IndicatorBars, barsNeeded } from "./indicators.ts";
export { walkBook, bookTop, depthWithin, type Book, type Level } from "./book.ts";
export { PhoenixClient, PHOENIX_API_URL, PHOENIX_TIMEFRAMES, parsePhoenixMarkets, parsePhoenixBook, phoenixAssetClass, type PerpMarket, type RawPhoenixMarket, type RawPhoenixStats } from "./phoenix/client.ts";
export { phoenixListing } from "./catalog.ts";
export { USDC_MINT, WSOL_MINT } from "./jupiter/client.ts";
export { calendarFields } from "./signals/calendar.ts";
export { skyFields, spaceWeatherFields, SIGNS } from "./signals/sky.ts";
export { unlockFields, unlockProject, UNLOCK_PROJECTS } from "./signals/unlocks.ts";
export { SolanaTrackerClient, parseStToken, parseStSearch, parseTopWallets, screenerParams, type StToken, type StSearchHit, type ScreenerQuery } from "./solanatracker.ts";
export { Yields, type YieldPool } from "./signals/yields.ts";
export {
  VenueHistory,
  INTERVAL_MS,
  GECKOTERMINAL_URL,
  fetchGeckoOhlcv,
  resolveSolanaPool,
  PartialHistoryError,
  parsePhoenixCandles,
  parsePhoenixFunding,
  parseGeckoOhlcv,
  mergeCandles,
  type Candle,
  type CandleInterval,
  type CandleSeries,
  type FundingPoint,
  type HistoryProvider,
  type VenueHistoryOptions,
} from "./history.ts";

export interface Venues {
  /** Implements MarketData; quotes also carry `depthExhausted`. */
  marketData: VenueMarketData;
  catalog: Catalog;
  /** One provider per signal kind group; `mode` says live vs simulated. */
  signalProviders: SignalProvider[];
  /** Convenience dispatcher over `signalProviders` (by kind). */
  signals: SignalRouter;
  tokenFacts: VenueTokenFactsProvider;
  /** Historical candles + funding for backtests (Phoenix, GeckoTerminal), cached. */
  history: VenueHistory;
  /** Shared clients + HTTP cache (stats, clearCache). */
  ctx: VenueContext;
  /** DeFi yields (DefiLlama): pools to search, for yield signals. */
  yields: Yields;
  /** A Solana wallet's trades (needs Helius), for older runs that watched one. */
  copyFeeds: CopyFeeds;
}

export interface CopyFeeds {
  solanaWallet?: (address: string) => Promise<LeaderTrade[]>;
}

export function createVenues(opts: VenueOptions = {}): Venues {
  const ctx = createContext(opts);
  const marketData = new VenueMarketData(ctx);
  const history = new VenueHistory(ctx.http, marketData, { dexscreenerUrl: opts.dexscreenerUrl, now: ctx.now });
  const signalProviders = createSignalProviders(
    marketData,
    {
      noaa: opts.noaaUrl,
      fred: opts.fredUrl,
      frankfurter: opts.frankfurterUrl,
      sosoValueKey: opts.sosoValueApiKey,
    },
    undefined,
    history
  );
  return {
    marketData,
    catalog: new VenueCatalog(marketData),
    signalProviders,
    signals: new SignalRouter(signalProviders),
    tokenFacts: new VenueTokenFactsProvider(marketData),
    history,
    ctx,
    yields: new Yields(ctx.http),
    copyFeeds: {
      ...(ctx.helius ? { solanaWallet: (a: string) => ctx.helius!.trades(a) } : {}),
    },
  };
}
