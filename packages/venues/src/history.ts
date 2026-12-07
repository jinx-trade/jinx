import { instrumentKey, type Instrument } from "@jinx/strategy";
import type { Http } from "./http.ts";
import type { VenueMarketData } from "./market-data.ts";
import { DEXSCREENER_URL, type RawDexPair } from "./solana.ts";
import { PhoenixClient, type RawPhoenixCandle, type RawPhoenixFundingRate } from "./phoenix/client.ts";
import { num } from "./util.ts";

/**
 * Historical market data for backtests.
 *
 * - Phoenix perps: Phoenix's candles (1m to 1d) and hourly funding rates.
 * - Solana token prices (watch-only signals in older strategies): GeckoTerminal's free OHLCV API,
 *   with the pool resolved via DexScreener or GeckoTerminal token pools.
 * - Prediction outcomes: unsupported (no history source wired yet).
 *
 * Everything is cached in memory per series (merged ranges), so repeated backtests of
 * the same market only fetch the newest candles.
 */

export type CandleInterval = "1m" | "5m" | "15m" | "30m" | "1h" | "4h" | "1d" | "1w";

export const INTERVAL_MS: Record<CandleInterval, number> = {
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 3_600_000,
  "4h": 4 * 3_600_000,
  "1d": 86_400_000,
  "1w": 7 * 86_400_000,
};

/** One OHLC bar. `t` is the open time (ms); the bar closes at `t + interval`. */
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Traded volume in USD over the bar, when known. */
  volUsd: number | null;
}

export interface CandleSeries {
  instrumentKey: string;
  interval: CandleInterval;
  /** e.g. "phoenix:SOL", "geckoterminal:<pool>". */
  source: string;
  /** Sorted by `t`, unique. Only bars with t in [start, end). May start later than requested. */
  candles: Candle[];
}

/** Funding rate observation: fraction per hour (positive: longs pay). */
export interface FundingPoint {
  time: number;
  rate: number;
}

export interface HistoryProvider {
  /** Why an instrument has no price history (null when supported). Synchronous and cheap. */
  unsupportedReason(i: Instrument): string | null;
  /** Bars with open time in [startMs, endMs). Throws on network failure. */
  candles(i: Instrument, interval: CandleInterval, startMs: number, endMs: number): Promise<CandleSeries>;
  /** Hourly funding in [startMs, endMs]; [] for non-perps. */
  funding(i: Instrument, startMs: number, endMs: number): Promise<FundingPoint[]>;
}

/* ------------------------------------------------------------------ */
/* Parsers                                                               */
/* ------------------------------------------------------------------ */

/** Phoenix `candles_v2` bars (trade OHLC, base volume valued at the close). */
export function parsePhoenixCandles(raw: RawPhoenixCandle[] | null | undefined): Candle[] {
  const out: Candle[] = [];
  for (const r of raw ?? []) {
    const o = num(r.open), h = num(r.high), l = num(r.low), c = num(r.close);
    if (typeof r.time !== "number" || o == null || h == null || l == null || c == null) continue;
    const vq = num(r.volumeQuote), vb = num(r.volume);
    out.push({ t: r.time, o, h, l, c, volUsd: vq ?? (vb != null ? vb * c : null) });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Phoenix funding rates: percent per hour (strings), timestamps in seconds. */
export function parsePhoenixFunding(raw: RawPhoenixFundingRate[] | null | undefined): FundingPoint[] {
  const out: FundingPoint[] = [];
  for (const r of raw ?? []) {
    const pct = num(r.fundingRatePercentage);
    if (pct == null || typeof r.timestamp !== "number") continue;
    out.push({ time: Math.floor((r.timestamp * 1000) / 60_000) * 60_000, rate: pct / 100 });
  }
  return out;
}

/** GeckoTerminal `ohlcv_list` rows: [unixSeconds, o, h, l, c, volumeUsd] (newest first). */
export function parseGeckoOhlcv(raw: unknown): Candle[] {
  const list = (raw as { data?: { attributes?: { ohlcv_list?: unknown[] } } })?.data?.attributes?.ohlcv_list ?? [];
  const out: Candle[] = [];
  for (const row of list) {
    if (!Array.isArray(row)) continue;
    const [ts, o, h, l, c, v] = row.map((x) => num(x));
    if (ts == null || o == null || h == null || l == null || c == null) continue;
    out.push({ t: ts * 1000, o, h, l, c, volUsd: v ?? null });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Merge bars by open time (later wins) and sort. */
export function mergeCandles(a: readonly Candle[], b: readonly Candle[]): Candle[] {
  const m = new Map<number, Candle>();
  for (const c of a) m.set(c.t, c);
  for (const c of b) m.set(c.t, c);
  return [...m.values()].sort((x, y) => x.t - y.t);
}

/* ------------------------------------------------------------------ */
/* Raw fetchers (exported for reuse and tests)                           */
/* ------------------------------------------------------------------ */

export const GECKOTERMINAL_URL = "https://api.geckoterminal.com/api/v2";

/** GeckoTerminal serves these bar sizes only (minute 1/5/15, hour 1/4/12, day 1). */
const GECKO_TIMEFRAME: Partial<Record<CandleInterval, [timeframe: "minute" | "hour" | "day", aggregate: number]>> = {
  "1m": ["minute", 1],
  "5m": ["minute", 5],
  "15m": ["minute", 15],
  "1h": ["hour", 1],
  "4h": ["hour", 4],
  "1d": ["day", 1],
};

/**
 * Thrown when a backwards-paged fetch got some pages and then failed (e.g. a 429).
 * `items` holds the newest bars that did arrive; callers may use them as a shorter history.
 */
export class PartialHistoryError extends Error {
  readonly items: Candle[];
  constructor(message: string, items: Candle[]) {
    super(message);
    this.name = "PartialHistoryError";
    this.items = items;
  }
}

/**
 * GeckoTerminal pool OHLCV in USD for `token` (a mint), paged backwards (1000 bars per page).
 * If a later page fails, throws PartialHistoryError with the bars fetched so far.
 */
export async function fetchGeckoOhlcv(
  http: Http,
  pool: string,
  token: string,
  interval: CandleInterval,
  startMs: number,
  endMs: number,
  opts: { url?: string; maxPages?: number } = {}
): Promise<Candle[]> {
  const frame = GECKO_TIMEFRAME[interval];
  if (!frame) throw new Error(`${interval} bars aren't available for Solana tokens`);
  const [tf, agg] = frame;
  const base = opts.url ?? GECKOTERMINAL_URL;
  let out: Candle[] = [];
  let before = Math.floor(endMs / 1000);
  for (let page = 0; page < (opts.maxPages ?? 10); page++) {
    const url = `${base}/networks/solana/pools/${pool}/ohlcv/${tf}?aggregate=${agg}&limit=1000&currency=usd&token=${token}&before_timestamp=${before}`;
    let got: Candle[];
    try {
      got = parseGeckoOhlcv(await http.json(url, { timeoutMs: 12_000, retries: 1, headers: { accept: "application/json;version=20230302" } }));
    } catch (e) {
      if (!out.length) throw e;
      throw new PartialHistoryError(`geckoterminal: stopped after ${page} pages: ${(e as Error).message}`, out.filter((c) => c.t >= startMs && c.t < endMs));
    }
    out = mergeCandles(out, got);
    const first = got[0];
    if (!first || got.length < 1000 || first.t <= startMs) break;
    before = Math.floor(first.t / 1000) - 1;
  }
  return out.filter((c) => c.t >= startMs && c.t < endMs);
}

/** Deepest Solana pool where `mint` is the base token: DexScreener first, then GeckoTerminal. */
export async function resolveSolanaPool(http: Http, mint: string, opts: { dexscreenerUrl?: string; geckoUrl?: string } = {}): Promise<string | null> {
  try {
    const r = await http.json<RawDexPair[] | { pairs?: RawDexPair[] }>(`${opts.dexscreenerUrl ?? DEXSCREENER_URL}/tokens/v1/solana/${mint}`, { ttlMs: 10 * 60_000 });
    const pairs = (Array.isArray(r) ? r : (r.pairs ?? [])).filter((p) => p.chainId === "solana" && p.baseToken?.address === mint && p.pairAddress);
    pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
    if (pairs[0]) return pairs[0].pairAddress;
  } catch {
    // fall through to GeckoTerminal
  }
  const g = await http.json<{ data?: { attributes?: { address?: string; reserve_in_usd?: string }; relationships?: { base_token?: { data?: { id?: string } } } }[] }>(
    `${opts.geckoUrl ?? GECKOTERMINAL_URL}/networks/solana/tokens/${mint}/pools?page=1`,
    { ttlMs: 10 * 60_000, headers: { accept: "application/json;version=20230302" } }
  );
  const pools = (g.data ?? [])
    .filter((p) => p.relationships?.base_token?.data?.id === `solana_${mint}` && p.attributes?.address)
    .sort((a, b) => (num(b.attributes?.reserve_in_usd) ?? 0) - (num(a.attributes?.reserve_in_usd) ?? 0));
  return pools[0]?.attributes?.address ?? null;
}

/* ------------------------------------------------------------------ */
/* Provider with a merged-range cache                                    */
/* ------------------------------------------------------------------ */

interface CacheEntry<T> {
  from: number;
  to: number;
  items: T[];
  /** When `to` was last extended to "now". */
  refreshedAt: number;
}

export interface VenueHistoryOptions {
  phoenixUrl?: string;
  geckoUrl?: string;
  dexscreenerUrl?: string;
  /** Don't re-fetch the newest bars of a series more often than this. Default 60 s. */
  tailRefreshMs?: number;
  now?: () => number;
}

/** Live history provider over Phoenix and GeckoTerminal. */
export class VenueHistory implements HistoryProvider {
  private readonly http: Http;
  private readonly opts: VenueHistoryOptions;
  private readonly candleCache = new Map<string, CacheEntry<Candle>>();
  private readonly fundingCache = new Map<string, CacheEntry<FundingPoint>>();
  private readonly pools = new Map<string, string | null>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly phx: PhoenixClient;

  constructor(http: Http, md: VenueMarketData | null = null, opts: VenueHistoryOptions = {}) {
    this.http = http;
    this.opts = opts;
    this.phx = md?.ctx.phx ?? new PhoenixClient(http, { url: opts.phoenixUrl, ttl: { candles: 0 } });
  }

  unsupportedReason(i: Instrument): string | null {
    switch (i.kind) {
      case "perp":
        return i.venue === "hyperliquid" ? "This market is no longer available on Jinx" : null;
      case "token":
        return null;
      case "outcome":
        return "Prediction-market price history isn't available yet";
      default:
        return "This market is no longer available on Jinx";
    }
  }

  async candles(i: Instrument, interval: CandleInterval, startMs: number, endMs: number): Promise<CandleSeries> {
    const reason = this.unsupportedReason(i);
    if (reason) throw new Error(reason);
    const key = instrumentKey(i);
    const { source, fetcher } = await this.candleSource(i, interval);
    const items = await this.cached(this.candleCache, `${source}|${interval}`, startMs, endMs, fetcher, (c) => c.t, INTERVAL_MS[interval]);
    return { instrumentKey: key, interval, source, candles: items.filter((c) => c.t >= startMs && c.t < endMs) };
  }

  async funding(i: Instrument, startMs: number, endMs: number): Promise<FundingPoint[]> {
    if (i.kind !== "perp" || i.venue === "hyperliquid") return [];
    const symbol = i.symbol;
    const items = await this.cached(
      this.fundingCache,
      `phx:${symbol}`,
      startMs,
      endMs,
      async (from, to) => parsePhoenixFunding(await this.phx.fundingRates(symbol, from, to)),
      (p) => p.time,
      3_600_000
    );
    return items.filter((p) => p.time >= startMs && p.time <= endMs);
  }

  private async candleSource(i: Instrument, interval: CandleInterval): Promise<{ source: string; fetcher: (from: number, to: number) => Promise<Candle[]> }> {
    switch (i.kind) {
      case "perp": {
        if (interval === "1w") throw new Error("Phoenix has no weekly bars; use 1d");
        const symbol = i.symbol;
        return {
          source: `phoenix:${symbol}`,
          fetcher: async (from: number, to: number) =>
            parsePhoenixCandles(await this.phx.candles(symbol, interval, from, to, { includePartial: true })).filter((c) => c.t >= from && c.t < to),
        };
      }
      case "token": {
        let pool = this.pools.get(i.mint);
        if (pool === undefined) {
          pool = await resolveSolanaPool(this.http, i.mint, { dexscreenerUrl: this.opts.dexscreenerUrl, geckoUrl: this.opts.geckoUrl });
          this.pools.set(i.mint, pool);
        }
        if (!pool) throw new Error(`no Solana pool found for ${i.mint}`);
        const p = pool;
        return {
          source: `geckoterminal:${p}`,
          fetcher: (from, to) => fetchGeckoOhlcv(this.http, p, i.mint, interval, from, to, { url: this.opts.geckoUrl }),
        };
      }
      default:
        throw new Error(`no history for ${(i as Instrument).kind}`);
    }
  }

  /**
   * Range cache: fetch only what's missing in front of / behind what we hold. The newest
   * bars (still forming) are refreshed at most every `tailRefreshMs`. Calls per key are
   * serialized so concurrent backtests share one fetch.
   */
  private async cached<T>(
    cache: Map<string, CacheEntry<T>>,
    key: string,
    start: number,
    end: number,
    fetcher: (from: number, to: number) => Promise<T[]>,
    tOf: (x: T) => number,
    step: number
  ): Promise<T[]> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      const now = (this.opts.now ?? Date.now)();
      const tailMs = this.opts.tailRefreshMs ?? 60_000;
      const merge = (a: T[], b: T[]) => {
        const m = new Map<number, T>();
        for (const x of a) m.set(tOf(x), x);
        for (const x of b) m.set(tOf(x), x);
        return [...m.values()].sort((x, y) => tOf(x) - tOf(y));
      };
      // A partial (backwards-paged) result covers only from its oldest bar on, so the
      // missing older part is fetched again next time.
      const fetchRange = async (from: number, to: number): Promise<{ items: T[]; from: number }> => {
        try {
          return { items: await fetcher(from, to), from };
        } catch (err) {
          if (!(err instanceof PartialHistoryError)) throw err;
          const items = err.items as unknown as T[];
          return { items, from: items.length ? tOf(items[0]!) : to };
        }
      };
      let e = cache.get(key);
      if (!e) {
        const r = await fetchRange(start, end);
        e = { from: r.from, to: end, items: r.items, refreshedAt: now };
        cache.set(key, e);
        return e.items;
      }
      if (start < e.from) {
        try {
          const r = await fetchRange(start, e.from);
          e.items = merge(r.items, e.items);
          e.from = r.from;
        } catch {
          // keep what we have: a shorter history beats none
        }
      }
      if (end > e.to && (end - e.to > step || now - e.refreshedAt > tailMs)) {
        // Re-fetch from one bar before the cached end: that bar may have been incomplete.
        try {
          const r = await fetchRange(Math.max(e.from, e.to - step), end);
          e.items = merge(e.items, r.items);
          e.to = end;
          e.refreshedAt = now;
        } catch (err) {
          if (end - e.to > 6 * step) throw err; // too stale to serve
        }
      }
      return e.items;
    });
    this.locks.set(key, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === run) this.locks.delete(key);
    }
  }
}
