import { SolanaTrackerClient } from "./solanatracker.ts";
import { Http, type HttpOptions } from "./http.ts";
import { PhoenixClient } from "./phoenix/client.ts";
import { JupiterClient } from "./jupiter/client.ts";
import { DexScreenerClient, SolanaRpcClient } from "./solana.ts";
import { OiHistory, type OiHistoryOptions } from "./oi-history.ts";
import type { LiquidationFeed } from "./liquidations.ts";
import { PolymarketClient } from "./polymarket.ts";
import type { PostMatcher } from "./signals/x.ts";
import { HeliusWallets } from "./signals/wallet.ts";

export interface VenueOptions extends HttpOptions {
  /** Share an existing Http instance (cache + coalescing) instead of creating one. */
  http?: Http;
  /** Phoenix perps API. Default https://perp-api.phoenix.trade. */
  phoenixUrl?: string;
  /** Default https://lite-api.jup.ag (free). Set to https://api.jup.ag with `jupiterApiKey` for higher limits. */
  jupiterUrl?: string;
  jupiterApiKey?: string;
  dexscreenerUrl?: string;
  /** Public mainnet-beta is heavily rate limited; use a private RPC (Helius, Triton…) in production. */
  solanaRpcUrl?: string;
  /** Base URLs for macro/forecast sources (overridable for tests). */
  noaaUrl?: string;
  fredUrl?: string;
  frankfurterUrl?: string;
  /** Solana Tracker Data API key: token risk (dev, snipers, insiders, bundlers, risk score), the token screener and trader leaderboards. */
  solanaTrackerApiKey?: string;
  /** SoSoValue key: spot ETF flows as macro series ("ETF_FLOWS:BTC"); without it they read nothing. */
  sosoValueApiKey?: string;
  /** twitterapi.io key: makes the social and post_match signals live (otherwise simulated). */
  twitterApiKey?: string;
  /** Semantic matcher for post_match (e.g. a small model); keyword overlap when absent. */
  postMatcher?: PostMatcher;
  /** Helius key: makes the wallet signal live and powers on-chain lookups. */
  heliusApiKey?: string;
  /** Polymarket Gamma API (read-only odds). */
  polymarketUrl?: string;
  /**
   * dev_sold_pct cannot be derived from free public APIs (needs the dev's initial
   * allocation from an indexer). TokenFacts must carry a number, so this value is
   * used when unknown. Default 0 (permissive); set 100 to fail closed.
   */
  devSoldPctWhenUnknown?: number;
  /**
   * Persist the open-interest sampler (for `funding.oi_zscore_30d`) to this JSON
   * file. Default: in memory only (history restarts with the process).
   */
  oiHistoryPath?: string;
  /** Sampler tuning (bucket width, window, minimum buckets for a z-score, flush interval). */
  oiHistory?: Omit<OiHistoryOptions, "path" | "now">;
  /** Binance and Bybit liquidations (the API server runs the feed); the liquidations signal reads it. */
  liquidations?: LiquidationFeed;
}

export interface VenueContext {
  http: Http;
  /** Phoenix perps (Solana): Jinx's perps venue. */
  phx: PhoenixClient;
  jup: JupiterClient;
  dex: DexScreenerClient;
  rpc: SolanaRpcClient;
  pm: PolymarketClient;
  /** Helius wallet histories (when a Helius key is set). */
  helius: HeliusWallets | null;
  /** Solana Tracker (when its key is set). */
  st: SolanaTrackerClient | null;
  /** Open-interest sampler fed by every Phoenix markets read. */
  oi: OiHistory;
  /** Liquidations feed, when the host runs one. */
  liquidations: LiquidationFeed | null;
  now: () => number;
  opts: VenueOptions;
}

export function createContext(opts: VenueOptions = {}): VenueContext {
  const http = opts.http ?? new Http(opts);
  const now = opts.now ?? Date.now;
  return {
    http,
    phx: new PhoenixClient(http, { url: opts.phoenixUrl }),
    jup: new JupiterClient(http, { url: opts.jupiterUrl, apiKey: opts.jupiterApiKey }),
    dex: new DexScreenerClient(http, opts.dexscreenerUrl),
    rpc: new SolanaRpcClient(http, opts.solanaRpcUrl),
    pm: new PolymarketClient(http, opts.polymarketUrl),
    helius: opts.heliusApiKey ? new HeliusWallets(http, opts.heliusApiKey) : null,
    st: opts.solanaTrackerApiKey ? new SolanaTrackerClient(http, opts.solanaTrackerApiKey) : null,
    oi: new OiHistory({ ...opts.oiHistory, path: opts.oiHistoryPath, now }),
    liquidations: opts.liquidations ?? null,
    now,
    opts,
  };
}
