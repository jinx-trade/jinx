import type { AssetClass } from "@jinx/strategy";
import type { Http } from "../http.ts";
import { normalizeBook, type Book } from "../book.ts";
import { num, pctChange } from "../util.ts";

/**
 * Read-only Phoenix perps client (https://perp-api.phoenix.trade, Ellipsis Labs). Phoenix is a
 * Solana perps exchange: every market is margined in USDC and settles on chain. This client only
 * reads public market data (markets, stats, order books, candles, funding); orders are built and
 * signed in @jinx/execution.
 */

export const PHOENIX_API_URL = "https://perp-api.phoenix.trade";

/* ---------------- raw response shapes (only fields we use) ---------------- */

export interface RawPhoenixMarket {
  symbol: string;
  assetId?: number;
  marketStatus?: string;
  marketPubkey?: string;
  tickSize?: number;
  baseLotsDecimals?: number;
  takerFee?: number;
  makerFee?: number;
  isolatedOnly?: boolean;
  fundingIntervalSeconds?: number;
  leverageTiers?: { maxLeverage: number; maxSizeBaseLots?: number }[];
  riskFactors?: { maintenance?: number; maintenanceBps?: number };
  metadata?: { name?: string; assetClass?: string | null; classifications?: string[]; logoUri?: string } | null;
}

export interface RawPhoenixStats {
  symbol: string;
  timestamp_ms?: string | number;
  mark_price?: number;
  oracle_price?: number;
  prev_day_mark_price?: number;
  /** Base units. */
  open_interest?: number;
  day_volume_usd?: number;
  /** Percent per hour (0.0011 = 0.0011 %/h). */
  current_funding_rate?: number;
}

export interface RawPhoenixCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  volumeQuote?: number;
  isFinal?: boolean;
}

export interface RawPhoenixFundingRate {
  /** Seconds. */
  timestamp: number;
  /** Percent per hour, as a string. */
  fundingRatePercentage: string;
}

/** One Phoenix perp with its live stats, in the same shape the rest of Jinx reads perps in. */
export interface PerpMarket {
  /** Phoenix market symbol, e.g. "SOL". */
  coin: string;
  /** Always null on Phoenix (kept so every perp market has the same shape). */
  dex: string | null;
  symbol: string;
  name: string | null;
  assetClass: AssetClass;
  maxLeverage: number | null;
  onlyIsolated: boolean;
  isDelisted: boolean;
  markPx: number | null;
  midPx: number | null;
  oraclePx: number | null;
  prevDayPx: number | null;
  /** Hourly funding rate as a fraction (0.0000125 = 0.00125 %/h). */
  funding: number | null;
  /** Open interest in base units. */
  openInterest: number | null;
  dayNtlVlm: number | null;
  /** Mark price. */
  price: number | null;
  change24hPct: number | null;
  openInterestUsd: number | null;
  /** Taker fee as a fraction (0.00035 = 3.5 bps). */
  takerFee?: number | null;
  /** Maintenance margin as a share of initial margin at max leverage (0.5 = half). */
  maintenanceFactor?: number | null;
}

/* ---------------- parsers ---------------- */

export function phoenixAssetClass(raw: string | null | undefined, symbol: string): AssetClass {
  switch ((raw ?? "").toLowerCase()) {
    case "crypto":
      return "crypto";
    case "equities":
    case "equity":
      return /^(SPY|QQQ|TLT|SOXL)$/i.test(symbol) ? "index" : "equity";
    case "commodities":
    case "commodity":
      return "commodity";
    case "fx":
    case "forex":
      return "fx";
  }
  // Phoenix lists currency pairs without an asset class.
  return /^[A-Z]{6}$/.test(symbol) && /(USD|EUR|JPY|GBP|CHF)/.test(symbol) ? "fx" : "other";
}

export function parsePhoenixMarkets(markets: RawPhoenixMarket[], stats: RawPhoenixStats[]): PerpMarket[] {
  const bySymbol = new Map(stats.map((s) => [s.symbol.toUpperCase(), s]));
  return markets.map((m) => {
    const s = bySymbol.get(m.symbol.toUpperCase());
    const mark = num(s?.mark_price);
    const prev = num(s?.prev_day_mark_price);
    const oi = num(s?.open_interest);
    const fundingPct = num(s?.current_funding_rate);
    const maxLev = m.leverageTiers?.length ? Math.max(...m.leverageTiers.map((t) => t.maxLeverage)) : null;
    const maint = m.riskFactors?.maintenanceBps != null ? m.riskFactors.maintenanceBps / 10_000 : m.riskFactors?.maintenance != null ? m.riskFactors.maintenance / 100 : null;
    return {
      coin: m.symbol,
      dex: null,
      symbol: m.symbol,
      name: m.metadata?.name ?? null,
      assetClass: phoenixAssetClass(m.metadata?.assetClass, m.symbol),
      maxLeverage: maxLev,
      onlyIsolated: !!m.isolatedOnly,
      isDelisted: m.marketStatus != null && m.marketStatus !== "active",
      markPx: mark,
      midPx: null,
      oraclePx: num(s?.oracle_price),
      prevDayPx: prev,
      funding: fundingPct != null ? fundingPct / 100 : null,
      openInterest: oi,
      dayNtlVlm: num(s?.day_volume_usd),
      price: mark,
      change24hPct: pctChange(mark, prev),
      openInterestUsd: oi != null && mark != null ? oi * mark : null,
      takerFee: num(m.takerFee),
      maintenanceFactor: maint,
    };
  });
}

/** Phoenix books are `[price, size]` pairs, best first. */
export function parsePhoenixBook(raw: { bids?: [number, number][]; asks?: [number, number][] }): Book {
  const conv = (ls: [number, number][] | undefined) => (ls ?? []).map(([px, sz]) => ({ px, sz }));
  return normalizeBook({ bids: conv(raw.bids), asks: conv(raw.asks) });
}

/* ---------------- client ---------------- */

export interface PhoenixTtls {
  markets: number;
  stats: number;
  book: number;
  candles: number;
}

const DEFAULT_TTLS: PhoenixTtls = { markets: 60_000, stats: 3_000, book: 1_000, candles: 30_000 };

/** Phoenix candle timeframes (no weekly bars). */
export const PHOENIX_TIMEFRAMES = ["1m", "5m", "15m", "30m", "1h", "4h", "1d"] as const;

export class PhoenixClient {
  readonly url: string;
  private readonly http: Http;
  private readonly ttl: PhoenixTtls;

  constructor(http: Http, opts: { url?: string; ttl?: Partial<PhoenixTtls> } = {}) {
    this.http = http;
    this.url = (opts.url ?? PHOENIX_API_URL).replace(/\/$/, "");
    this.ttl = { ...DEFAULT_TTLS, ...opts.ttl };
  }

  private get<T>(path: string, ttlMs: number): Promise<T> {
    return this.http.json<T>(`${this.url}${path}`, { ttlMs, timeoutMs: 12_000 });
  }

  /** Every Phoenix market with its configuration (fees, leverage tiers, risk factors). */
  rawMarkets(): Promise<RawPhoenixMarket[]> {
    return this.get("/v1/view/exchange/markets", this.ttl.markets);
  }

  /** Latest stats for every market: mark, oracle, 24h, open interest, funding. */
  async rawStats(): Promise<RawPhoenixStats[]> {
    const r = await this.get<{ markets?: RawPhoenixStats[] }>("/v1/markets/stats/latest", this.ttl.stats);
    return r.markets ?? [];
  }

  async markets(): Promise<PerpMarket[]> {
    const [markets, stats] = await Promise.all([this.rawMarkets(), this.rawStats()]);
    return parsePhoenixMarkets(markets, stats);
  }

  async book(symbol: string): Promise<Book> {
    const raw = await this.get<{ bids?: [number, number][]; asks?: [number, number][] }>(`/v1/view/orderbook/${encodeURIComponent(symbol)}`, this.ttl.book);
    return parsePhoenixBook(raw);
  }

  /** Bars with open time in [from, to), oldest first (up to 10,000 per call; pages with the cursor). */
  async candles(symbol: string, timeframe: string, from: number, to: number, opts: { includePartial?: boolean; maxPages?: number } = {}): Promise<RawPhoenixCandle[]> {
    // Round the window so identical requests within the TTL share the cache.
    const bucket = 30_000;
    const end = Math.ceil(to / bucket) * bucket;
    const start = Math.floor(from / bucket) * bucket;
    const out: RawPhoenixCandle[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < (opts.maxPages ?? 5); page++) {
      const q = new URLSearchParams({ timeframe, from: String(start), to: String(end), limit: "10000", includePartial: String(opts.includePartial ?? true) });
      if (cursor) q.set("cursor", cursor);
      const r: { bars?: RawPhoenixCandle[]; page?: { hasMore?: boolean; nextCursor?: string | null } } = await this.get(`/v1/candles_v2/${encodeURIComponent(symbol)}?${q}`, this.ttl.candles);
      out.push(...(r.bars ?? []));
      if (!r.page?.hasMore || !r.page.nextCursor) break;
      cursor = r.page.nextCursor;
    }
    return out;
  }

  /** Hourly funding rates in [from, to] (ms), oldest first. */
  async fundingRates(symbol: string, from: number, to: number): Promise<RawPhoenixFundingRate[]> {
    // The API returns up to 5,000 rows per call: walk the range in 4,000-hour windows.
    const out = new Map<number, RawPhoenixFundingRate>();
    const window = 4_000 * 3_600_000;
    for (let a = from; a <= to; a += window) {
      const b = Math.min(to, a + window - 1);
      const r = await this.get<{ rates?: RawPhoenixFundingRate[] }>(`/v1/funding/${encodeURIComponent(symbol)}/rates?startTime=${a}&endTime=${b}&limit=5000`, 60_000);
      for (const x of r.rates ?? []) out.set(x.timestamp, x);
    }
    return [...out.values()].sort((x, y) => x.timestamp - y.timestamp);
  }
}
