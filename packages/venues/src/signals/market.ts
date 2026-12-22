import type { Instrument } from "@jinx/strategy";
import type { SignalProvider } from "../types.ts";
import type { VenueMarketData } from "../market-data.ts";
import { bookTop, depthWithin, walkBook } from "../book.ts";
import { normalizeYesNo, predictionPrice } from "../jupiter/parse.ts";
import { num, pctChange } from "../util.ts";
import { polymarketOutcome } from "../polymarket.ts";
import { defineProvider, type Fields } from "./common.ts";
import { retiredInstrument } from "../market-data.ts";

/** A one-minute bar: t = open, T = close (ms); prices as strings. */
export interface RawCandle {
  t: number;
  T: number;
  o: string;
  c: string;
  h: string;
  l: string;
  v: string;
}

/**
 * Live market signals: price, funding, liquidity, odds.
 * Field names follow SIGNAL_KINDS in @jinx/strategy exactly.
 */

type OnError = (kind: string, err: unknown) => void;

/* ------------------------------------------------------------------ */
/* price                                                                 */
/* ------------------------------------------------------------------ */

/** Close of the last candle that ended at or before `t` (else first open). */
export function priceAt(candles: RawCandle[], t: number): number | null {
  let px: number | null = null;
  for (const c of candles) {
    if (c.T <= t) px = num(c.c);
    else break;
  }
  if (px == null && candles[0] && candles[0].t <= t) px = num(candles[0].o);
  return px;
}

export function candleChanges(candles: RawCandle[], price: number | null, now: number): { change_5m_pct: number | null; change_1h_pct: number | null } {
  const sorted = [...candles].sort((a, b) => a.t - b.t);
  return {
    change_5m_pct: pctChange(price, priceAt(sorted, now - 5 * 60_000)),
    change_1h_pct: pctChange(price, priceAt(sorted, now - 60 * 60_000)),
  };
}

export async function priceFields(md: VenueMarketData, i: Instrument, now: number): Promise<Fields | null> {
  const ctx = md.ctx;
  if (retiredInstrument(i)) return null;
  const phxCandles = async (symbol: string, price: number | null) => {
    try {
      const bars = await ctx.phx.candles(symbol, "1m", now - 66 * 60_000, now);
      const raw: RawCandle[] = bars.map((b) => ({ t: b.time, T: b.time + 60_000 - 1, o: String(b.open), c: String(b.close), h: String(b.high), l: String(b.low), v: String(b.volume ?? 0) }));
      return candleChanges(raw, price, now);
    } catch {
      return { change_5m_pct: null, change_1h_pct: null };
    }
  };
  switch (i.kind) {
    case "perp": {
      const m = await md.perpMarket(i);
      const price = m.price;
      return { price, ...(await phxCandles(m.symbol, price)), change_24h_pct: pctChange(price, m.prevDayPx), volume_24h_usd: m.dayNtlVlm };
    }
    case "token": {
      const t = await ctx.jup.token(i.mint).catch(() => null);
      if (t?.usdPrice != null) {
        const vol = t.stats24h ? (t.stats24h.buyVolume ?? 0) + (t.stats24h.sellVolume ?? 0) : null;
        return {
          price: t.usdPrice,
          change_5m_pct: t.stats5m?.priceChange ?? null,
          change_1h_pct: t.stats1h?.priceChange ?? null,
          change_24h_pct: t.stats24h?.priceChange ?? null,
          volume_24h_usd: vol,
        };
      }
      const d = await ctx.dex.summary(i.mint);
      if (!d || d.priceUsd == null) return null;
      return { price: d.priceUsd, change_5m_pct: d.priceChange.m5, change_1h_pct: d.priceChange.h1, change_24h_pct: d.priceChange.h24, volume_24h_usd: d.volume24hUsd };
    }
    case "outcome": {
      const q = await md.getQuote(i);
      return { price: q.price, change_5m_pct: null, change_1h_pct: null, change_24h_pct: null, volume_24h_usd: null };
    }
    default:
      return null;
  }
}

/* ------------------------------------------------------------------ */
/* funding                                                               */
/* ------------------------------------------------------------------ */

/** `oiZscore` comes from the OI sampler (null until it holds enough history). */
export function fundingFieldsFrom(m: { funding: number | null; openInterestUsd: number | null }, oiZscore: number | null = null, oiChange: { h1: number | null; h24: number | null } = { h1: null, h24: null }): Fields {
  const h = m.funding;
  return {
    rate_1h_pct: h != null ? h * 100 : null,
    rate_8h_pct: h != null ? h * 100 * 8 : null,
    apr_pct: h != null ? h * 100 * 24 * 365 : null,
    open_interest_usd: m.openInterestUsd,
    // No public OI history: our own sampler (src/oi-history.ts) provides it.
    oi_zscore_30d: oiZscore,
    oi_change_1h_pct: oiChange.h1,
    oi_change_24h_pct: oiChange.h24,
  };
}

/* ------------------------------------------------------------------ */
/* liquidity                                                             */
/* ------------------------------------------------------------------ */

/**
 * AMM-routed tokens have no book, so depth within 2% is ESTIMATED from two
 * router quotes ($1k and $25k): impact(s) ≈ a + b·s, solve for 200 bps, capped
 * at pool liquidity. The intercept `a` absorbs fees/spread so it isn't mistaken
 * for depth.
 */
export function estimateDepth2pct(impact1k: number | null, impact25k: number | null, liquidityUsd: number | null): number | null {
  const cap = liquidityUsd ?? Infinity;
  if (impact1k == null) return liquidityUsd != null ? liquidityUsd * 0.01 : null;
  if (impact1k >= 200) return Math.min(1_000 * (200 / impact1k), cap);
  if (impact25k == null) return impact1k > 0 ? Math.min((1_000 * 200) / impact1k, cap) : liquidityUsd != null ? liquidityUsd * 0.01 : null;
  const b = (impact25k - impact1k) / 24_000;
  if (!(b > 1e-9)) return Number.isFinite(cap) ? cap : null;
  const a = impact1k - b * 1_000;
  return Math.max(0, Math.min((200 - a) / b, cap));
}

export async function liquidityFields(md: VenueMarketData, i: Instrument): Promise<Fields | null> {
  if (retiredInstrument(i)) return null;
  if (i.kind === "token") {
    const [buy, big, sell, t] = await Promise.all([
      md.getQuote(i, { side: "buy", sizeUsd: 1_000 }),
      md.getQuote(i, { side: "buy", sizeUsd: 25_000 }).catch(() => null),
      md.getQuote(i, { side: "sell", sizeUsd: 1_000 }).catch(() => null),
      md.ctx.jup.token(i.mint).catch(() => null),
    ]);
    const impact = buy.priceImpactBps ?? null;
    const depth = estimateDepth2pct(impact, big?.priceImpactBps ?? null, t?.liquidity ?? null);
    const spread = buy.fillPrice != null && sell?.fillPrice != null ? ((buy.fillPrice - sell.fillPrice) / buy.price) * 1e4 : null;
    return { depth_2pct_usd: depth, spread_bps: spread != null ? Math.max(0, spread) : null, price_impact_bps_1k: impact };
  }
  const b = await md.book(i);
  if (!b) return null;
  const top = bookTop(b.book);
  const depth = depthWithin(b.book, 200);
  const fill = walkBook(b.book, "buy", 1_000);
  return {
    depth_2pct_usd: depth?.total ?? null,
    spread_bps: top.spreadBps,
    price_impact_bps_1k: fill ? fill.priceImpactBps : null,
  };
}

/* ------------------------------------------------------------------ */
/* providers                                                             */
/* ------------------------------------------------------------------ */

export function marketProviders(md: VenueMarketData, onError?: OnError): SignalProvider[] {
  return [
    defineProvider(["price"], "live", (s, now) => priceFields(md, s.params.instrument, now), onError),
    defineProvider(
      ["funding"],
      "live",
      async (s) => {
        if (retiredInstrument(s.params.instrument)) return null;
        const m = await md.perpMarket(s.params.instrument);
        const key = `phx:${m.coin}`;
        const t = md.ctx.now(), oi = m.openInterestUsd;
        return fundingFieldsFrom(m, oi != null ? md.ctx.oi.zscore(key, oi, t) : null, {
          h1: oi != null ? md.ctx.oi.changePct(key, 3_600_000, oi, t) : null,
          h24: oi != null ? md.ctx.oi.changePct(key, 86_400_000, oi, t) : null,
        });
      },
      onError
    ),
    defineProvider(["liquidity"], "live", (s) => liquidityFields(md, s.params.instrument), onError),
    defineProvider(
      ["odds"],
      "live",
      async (s) => {
        const i = s.params.instrument;
        if (i.venue === "hyperliquid") return null;
        if (i.venue === "polymarket") {
          const m = await md.ctx.pm.market(i.market);
          const o = polymarketOutcome(m, i.outcome);
          // Polymarket reports the change as a fraction (0.04); the field is in points (4).
          return o ? { prob: o.price, change_24h_pp: o.change24h == null ? null : +(o.change24h * 100).toFixed(4), volume_24h_usd: m.volume24hUsd } : null;
        }
        const outcome = normalizeYesNo(i.outcome);
        if (!outcome) return null;
        const m = await md.ctx.jup.predictionMarket(i.market);
        const p = predictionPrice(m.pricing, outcome);
        let vol: number | null = null;
        if (m.eventId) {
          const ev = await md.ctx.jup.predictionEvent(m.eventId).catch(() => null);
          // Jupiter reports 24h volume per event (micro-USD): exact only for single-market events.
          if (ev && (ev.markets?.length ?? 0) <= 1 && ev.volume24hr != null) vol = Number(ev.volume24hr) / 1e6;
        }
        return { prob: p?.price ?? null, change_24h_pp: null, volume_24h_usd: vol };
      },
      onError
    ),
  ];
}

