import type { Http } from "./http.ts";

/**
 * Solana Tracker Data API (data.solanatracker.io, x-api-key): what Jupiter and DexScreener don't
 * say about a token: who holds it (dev, snipers, insiders, bundlers), its risk score, whether its LP
 * is burned, short-window price moves, its all-time high; plus a token search with launchpad,
 * bonding-curve and holder filters (the screener), and trader / KOL leaderboards.
 * REST only on our plan (no Datastream), so everything is cached and shared between strategies.
 */

export const SOLANA_TRACKER_URL = "https://data.solanatracker.io";

/** One token's risk and flow, normalised (percentages are of the supply, 0–100). */
export interface StToken {
  mint: string;
  symbol?: string;
  /** What the token says about itself (its metadata): for telling what kind of project it is. */
  name?: string;
  description?: string;
  website?: string;
  twitter?: string;
  holders?: number;
  top10Pct?: number;
  devPct?: number;
  snipersPct?: number;
  insidersPct?: number;
  bundlersPct?: number;
  /** 0 (clean) to 10 (most risky). */
  riskScore?: number;
  rugged?: boolean;
  /** Best LP burn across its pools, 0–100. */
  lpBurnPct?: number;
  liquidityUsd?: number;
  marketCapUsd?: number;
  priceUsd?: number;
  priceChange?: Partial<Record<"1m" | "5m" | "15m" | "30m" | "1h" | "6h" | "24h", number>>;
  buys?: number;
  sells?: number;
}

/** A token the search returned (the screener), with what's needed to buy and to say why. */
export interface StSearchHit {
  mint: string;
  symbol?: string;
  name?: string;
  createdAt?: number;
  marketCapUsd?: number;
  liquidityUsd?: number;
  holders?: number;
  curvePct?: number;
  volume5mUsd?: number;
  riskScore?: number;
  market?: string;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** /tokens/{mint} → StToken. */
export function parseStToken(mint: string, j: unknown): StToken | null {
  const d = j as {
    token?: { symbol?: string; name?: string; description?: string; website?: string; twitter?: string; strictSocials?: { website?: string; twitter?: string } };
    risk?: { snipers?: { totalPercentage?: number }; insiders?: { totalPercentage?: number }; bundlers?: { totalPercentage?: number }; top10?: number; dev?: { percentage?: number }; rugged?: boolean; score?: number };
    pools?: { liquidity?: { usd?: number }; marketCap?: { usd?: number }; price?: { usd?: number }; lpBurn?: number }[];
    events?: Record<string, { priceChangePercentage?: number }>;
    holders?: number;
    buys?: number;
    sells?: number;
  } | null;
  if (!d || typeof d !== "object" || (!d.risk && !d.pools)) return null;
  // The deepest pool speaks for the token.
  const pools = Array.isArray(d.pools) ? d.pools : [];
  const main = [...pools].sort((a, b) => (num(b.liquidity?.usd) ?? 0) - (num(a.liquidity?.usd) ?? 0))[0];
  const burns = pools.map((p) => num(p.lpBurn)).filter((x): x is number => x != null);
  const change: StToken["priceChange"] = {};
  for (const k of ["1m", "5m", "15m", "30m", "1h", "6h", "24h"] as const) {
    const v = num(d.events?.[k]?.priceChangePercentage);
    if (v != null) change[k] = v;
  }
  const r = d.risk ?? {};
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const tk = d.token ?? {};
  const meta = { name: str(tk.name), description: str(tk.description)?.slice(0, 1_000), website: str(tk.strictSocials?.website ?? tk.website), twitter: str(tk.strictSocials?.twitter ?? tk.twitter) };
  return {
    mint,
    ...(d.token?.symbol ? { symbol: d.token.symbol.replace(/^\$/, "") } : {}),
    ...Object.fromEntries(Object.entries(meta).filter(([, v]) => v != null)),
    holders: num(d.holders),
    top10Pct: num(r.top10),
    devPct: num(r.dev?.percentage),
    snipersPct: num(r.snipers?.totalPercentage),
    insidersPct: num(r.insiders?.totalPercentage),
    bundlersPct: num(r.bundlers?.totalPercentage),
    riskScore: num(r.score),
    rugged: typeof r.rugged === "boolean" ? r.rugged : undefined,
    lpBurnPct: burns.length ? Math.max(...burns) : undefined,
    liquidityUsd: num(main?.liquidity?.usd),
    marketCapUsd: num(main?.marketCap?.usd),
    priceUsd: num(main?.price?.usd),
    priceChange: change,
    buys: num(d.buys),
    sells: num(d.sells),
  };
}

/** /search → hits. */
export function parseStSearch(j: unknown): StSearchHit[] {
  const rows = (j as { data?: Record<string, unknown>[] } | null)?.data;
  if (!Array.isArray(rows)) return [];
  const out: StSearchHit[] = [];
  for (const r of rows) {
    const mint = typeof r.mint === "string" ? r.mint : null;
    if (!mint) continue;
    const lp = r.launchpad as { curvePercentage?: number } | undefined;
    out.push({
      mint,
      symbol: typeof r.symbol === "string" ? r.symbol : undefined,
      name: typeof r.name === "string" ? r.name : undefined,
      createdAt: num(r.createdAt),
      marketCapUsd: num(r.marketCapUsd),
      liquidityUsd: num(r.liquidityUsd),
      holders: num(r.holders),
      curvePct: num(lp?.curvePercentage),
      volume5mUsd: num(r.volume_5m),
      riskScore: num(r.riskScore),
      market: typeof r.market === "string" ? r.market : undefined,
    });
  }
  return out;
}

/** A leaderboard (/v2/pnl/leaderboard/top or /kols/period) → wallets, best first; with a cap, busier wallets (bots) left out. */
export function parseTopWallets(j: unknown, maxTradesPerDay?: number): { wallet: string; name?: string; pnlUsd?: number }[] {
  const rows = (j as { traders?: Record<string, unknown>[] } | null)?.traders;
  if (!Array.isArray(rows)) return [];
  const out: { wallet: string; name?: string; pnlUsd?: number }[] = [];
  for (const r of rows) {
    const wallet = typeof r.wallet === "string" ? r.wallet : null;
    if (!wallet) continue;
    const period = r.period as { realized?: number; tradingDays?: number } | undefined;
    const trades = num((r.counts as { trades?: number } | undefined)?.trades);
    const days = Math.max(1, num(period?.tradingDays) ?? 1);
    if (maxTradesPerDay != null && trades != null && trades / days > maxTradesPerDay) continue;
    const ident = r.identity as { name?: string; twitter?: string } | undefined;
    const name = ident?.name ?? ident?.twitter;
    const pnlUsd = num(period?.realized);
    out.push({ wallet, ...(name ? { name } : {}), ...(pnlUsd != null ? { pnlUsd } : {}) });
  }
  return out;
}

/** A screener's filters, as Jinx's strategies write them. */
export interface ScreenerQuery {
  launchpad?: string;
  minCurvePct?: number;
  maxCurvePct?: number;
  graduated?: boolean;
  minMarketCapUsd?: number;
  maxMarketCapUsd?: number;
  minLiquidityUsd?: number;
  maxLiquidityUsd?: number;
  minHolders?: number;
  maxTop10Pct?: number;
  maxDevPct?: number;
  maxInsidersPct?: number;
  maxSnipersPct?: number;
  maxBundlersPct?: number;
  maxRiskScore?: number;
  minVolume5mUsd?: number;
  minVolume1hUsd?: number;
  minBuys?: number;
  minAgeMinutes?: number;
  maxAgeMinutes?: number;
  lpBurned?: boolean;
  hasSocials?: boolean;
  sortBy?: "newest" | "volume_5m" | "holders" | "market_cap" | "curve";
}

/**
 * Screener filters → the search's own parameters. Ages become creation times, rounded to the half
 * minute so strategies asking the same thing share one cached answer.
 */
export function screenerParams(f: ScreenerQuery, now: number): Record<string, string | number | boolean> {
  const p: Record<string, string | number | boolean> = { limit: 50, sortOrder: "desc" };
  const set = (k: string, v: string | number | boolean | undefined) => {
    if (v !== undefined) p[k] = v;
  };
  set("launchpad", f.launchpad?.toLowerCase().replace(/[\s.]/g, "").replace(/^pump(fun)?$/, "pumpfun"));
  set("minCurvePercentage", f.minCurvePct);
  set("maxCurvePercentage", f.maxCurvePct);
  if (f.graduated) p.minGraduatedAt = 1;
  set("minMarketCap", f.minMarketCapUsd);
  set("maxMarketCap", f.maxMarketCapUsd);
  set("minLiquidity", f.minLiquidityUsd);
  set("maxLiquidity", f.maxLiquidityUsd);
  set("minHolders", f.minHolders);
  set("maxTop10", f.maxTop10Pct);
  set("maxDev", f.maxDevPct);
  set("maxInsiders", f.maxInsidersPct);
  set("maxSnipers", f.maxSnipersPct);
  set("maxBundlerPercentage", f.maxBundlersPct);
  set("maxRiskScore", f.maxRiskScore);
  set("minVolume_5m", f.minVolume5mUsd);
  set("minVolume_1h", f.minVolume1hUsd);
  set("minBuys", f.minBuys);
  const t = Math.floor(now / 30_000) * 30_000;
  if (f.maxAgeMinutes != null) p.minCreatedAt = t - f.maxAgeMinutes * 60_000;
  if (f.minAgeMinutes != null) p.maxCreatedAt = t - f.minAgeMinutes * 60_000;
  if (f.lpBurned) p.lpBurn = 100;
  if (f.hasSocials) p.hasSocials = true;
  p.sortBy = { newest: "createdAt", volume_5m: "volume_5m", holders: "holders", market_cap: "marketCapUsd", curve: "curvePercentage" }[f.sortBy ?? "newest"];
  return p;
}

export class SolanaTrackerClient {
  private readonly http: Http;
  private readonly key: string;
  private readonly base: string;

  constructor(http: Http, key: string, base = SOLANA_TRACKER_URL) {
    this.http = http;
    this.key = key;
    this.base = base;
  }

  private get<T>(path: string, ttlMs: number): Promise<T> {
    return this.http.json<T>(`${this.base}${path}`, { ttlMs, timeoutMs: 12_000, headers: { "x-api-key": this.key } });
  }

  /** Risk, holders and short-window moves for one token (30 s cache: shared by every strategy). */
  async token(mint: string): Promise<StToken | null> {
    const t = parseStToken(mint, await this.get(`/tokens/${encodeURIComponent(mint)}`, 30_000));
    // The token response sometimes leaves bundlers out; their own endpoint always has the share.
    if (t && t.bundlersPct == null) {
      const b = await this.get<{ percentage?: number }>(`/tokens/${encodeURIComponent(mint)}/bundlers`, 60_000).catch(() => null);
      const pct = num(b?.percentage);
      if (pct != null) t.bundlersPct = pct;
    }
    return t;
  }

  /** All-time high price (USD) and market cap. */
  async ath(mint: string): Promise<{ priceUsd: number; marketCapUsd?: number } | null> {
    const j = await this.get<{ highest_price?: number; highest_market_cap?: number }>(`/tokens/${encodeURIComponent(mint)}/ath`, 10 * 60_000);
    return num(j?.highest_price) ? { priceUsd: j.highest_price!, marketCapUsd: num(j.highest_market_cap) } : null;
  }

  /**
   * Token search with filters (the API's own parameter names), newest first unless sorted otherwise.
   * `maxAgeMs`: how old a shared answer may be (the entry watcher asks for fresher than the runs do).
   */
  async search(params: Record<string, string | number | boolean>, maxAgeMs = 10_000): Promise<StSearchHit[]> {
    const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    return parseStSearch(await this.get(`/search?${q}`, maxAgeMs));
  }

  /**
   * Top wallets by realized PnL: all traders over `days`, or the labelled KOLs over the period.
   * With maxTradesPerDay, wallets trading more than that a day (bots) are left out.
   */
  async topWallets(o: { kols: boolean; days: 1 | 7 | 30; limit: number; maxTradesPerDay?: number }): Promise<{ wallet: string; name?: string; pnlUsd?: number }[]> {
    const want = Math.min(100, o.limit * 4);
    const path = o.kols ? `/v2/pnl/leaderboard/kols/period?period=${o.days}d&sort=realized&limit=${want}` : `/v2/pnl/leaderboard/top?days=${o.days}&sort=realized&direction=desc&limit=${want}`;
    return parseTopWallets(await this.get<unknown>(path, 60 * 60_000), o.maxTradesPerDay).slice(0, o.limit);
  }

}
