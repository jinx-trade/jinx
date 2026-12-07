import { polymarketListings } from "./polymarket.ts";
import { instrumentKey, type Instrument } from "@jinx/strategy";
import type { Catalog, CatalogQuery, MarketListing, Product } from "./types.ts";
import type { VenueMarketData } from "./market-data.ts";
import type { PerpMarket } from "./phoenix/client.ts";
import type { RawPredictionEvent } from "./jupiter/client.ts";
import { matchesSearch } from "./util.ts";

/**
 * What can be traded, per product, sorted by 24h volume (desc).
 *  perps        Phoenix perps on Solana (crypto, stocks, commodities, FX), all margined in USDC
 *  predictions  Jupiter Prediction markets on Solana (Polymarket/Kalshi-backed), plus Polymarket odds to watch
 */
export class VenueCatalog implements Catalog {
  private readonly md: VenueMarketData;

  constructor(md: VenueMarketData) {
    this.md = md;
  }

  async list(product: Product, q: CatalogQuery = {}): Promise<MarketListing[]> {
    return this.listAll(product, q);
  }

  private async listAll(product: Product, q: CatalogQuery): Promise<MarketListing[]> {
    const limit = q.limit ?? 50;
    let rows: (MarketListing & { _rank?: number; _searched?: boolean })[];
    switch (product) {
      case "perps":
        rows = await this.perps();
        // Some Phoenix markets are named after other trading venues: listed last when browsing,
        // in their normal place when someone types the symbol itself.
        rows = rows.map((r) => (r.instrument.kind === "perp" && LISTED_LAST_PERPS.has(r.instrument.symbol.toUpperCase()) && q.search?.trim().toUpperCase() !== r.label.toUpperCase() ? { ...r, _rank: -1 } : r));
        break;
      case "predictions":
        rows = await this.predictions(q.search);
        break;
      default:
        rows = [];
    }
    const filtered = rows.filter((r) =>
      r._searched ||
      matchesSearch(
        q.search,
        r.label,
        r.name,
        r.instrumentKey,
        typeof r.meta?.symbol === "string" ? r.meta.symbol : null,
        typeof r.meta?.category === "string" ? r.meta.category : null
      )
    );
    filtered.sort((a, b) => (b._rank ?? b.volume24hUsd ?? 0) - (a._rank ?? a.volume24hUsd ?? 0));
    return filtered.slice(0, limit).map(({ _rank, _searched, ...r }) => r);
  }

  /** A sports market's team crest ("Como vs Manchester United (…): Manchester United wins?"). */
  async outcomeImage(question: string): Promise<string | null> {
    const team = /:\s*(.{2,60}?) wins\?$/i.exec(question.trim())?.[1]?.trim();
    return team ? this.md.ctx.pm.teamImage(team).catch(() => null) : null;
  }

  /** One listing by instrument key, looking in the products it could belong to. */
  async find(key: string): Promise<MarketListing | null> {
    const products: Product[] = key.startsWith("phx:perp:")
      ? ["perps"]
      : key.includes(":outcome:") ? ["predictions"]
      : [];
    for (const p of products) {
      const all = await this.listAll(p, { limit: 10_000 }).catch(() => []);
      const hit = all.find((r) => r.instrumentKey === key);
      if (hit) return hit;
    }
    // A Jupiter market outside the trending list (found by search, or held by a run): read its event.
    if (key.startsWith("jup:outcome:")) {
      const id = key.split(":")[2]!;
      const m = await this.md.ctx.jup.predictionMarket(id).catch(() => null);
      const ev = m?.eventId ? await this.md.ctx.jup.predictionEvent(m.eventId).catch(() => null) : null;
      const hit = ev ? jupEventListings(ev).find((r) => r.instrumentKey === key) : undefined;
      if (hit) {
        const { _rank: _drop, ...row } = hit;
        return row;
      }
    }
    // Polymarket odds (watch-only) aren't all listed: read the market directly.
    if (key.startsWith("pm:outcome:")) {
      const id = key.split(":")[2]!;
      const m = await this.md.ctx.pm.market(id).catch(() => null);
      return (m && polymarketListings(m).find((r) => r.instrumentKey === key)) ?? null;
    }
    return null;
  }

  /* ---------------- perps ---------------- */

  private async perps(): Promise<MarketListing[]> {
    const markets = await this.md.phoenixMarkets();
    return markets.filter((m) => !m.isDelisted && m.price != null).map((m) => phoenixListing(m, "perps"));
  }

  /* ---------------- predictions ---------------- */

  private async predictions(search?: string): Promise<(MarketListing & { _rank?: number; _searched?: boolean })[]> {
    // Tradable: Jupiter Prediction markets on Solana (Polymarket and Kalshi books, settled in USDC),
    // trending when browsing, Jupiter's own search when searching.
    // Watch-only: Polymarket odds, to use as signals. Tradable markets always sort first.
    const q = search?.trim();
    const [jup, pm] = await Promise.all([
      (q ? this.md.ctx.jup.predictionSearch(q, 20) : this.md.ctx.jup.predictionEvents({ filter: "trending", end: 100 })).catch(() => null),
      (q ? this.md.ctx.pm.search(q, 15) : this.md.ctx.pm.top(30)).catch(() => []),
    ]);
    const out: (MarketListing & { _rank?: number; _searched?: boolean })[] = [];
    (jup?.data ?? []).forEach((e, i) => {
      for (const r of jupEventListings(e)) out.push({ ...r, _rank: 1e15 + (q ? 1e9 - i : (r._rank ?? 0)), ...(q ? { _searched: true } : {}) });
    });
    // Searching keeps Polymarket's relevance order (below every tradable market).
    pm.forEach((m, i) => {
      for (const r of polymarketListings(m)) out.push({ ...r, ...(q ? { _searched: true, _rank: 1e12 - i } : {}) });
    });
    return out;
  }
}

/** Phoenix perps listed after all others when browsing (see Catalog.listAll). */
export const LISTED_LAST_PERPS = new Set(["HYPE", "PUMP", "MET"]);

/* ------------------------------------------------------------------ */
/* Row builders (exported for tests)                                     */
/* ------------------------------------------------------------------ */

export function phoenixListing(m: PerpMarket, product: Product): MarketListing {
  const instrument: Instrument = { kind: "perp", venue: "phoenix", symbol: m.symbol, assetClass: m.assetClass };
  return {
    product,
    instrument,
    instrumentKey: instrumentKey(instrument),
    label: m.symbol,
    ...(m.name ? { name: m.name } : {}),
    price: m.price,
    change24hPct: m.change24hPct,
    volume24hUsd: m.dayNtlVlm,
    openInterestUsd: m.openInterestUsd,
    fundingHourlyPct: m.funding != null ? m.funding * 100 : null,
    maxLeverage: m.maxLeverage,
    meta: { coin: m.coin, assetClass: m.assetClass, onlyIsolated: m.onlyIsolated, oraclePx: m.oraclePx, takerFeeBps: m.takerFee != null ? Math.round(m.takerFee * 1e5) / 10 : null },
    venue: "phoenix",
  };
}

const MICRO = 1e6;

export function jupEventListings(e: RawPredictionEvent): (MarketListing & { _rank?: number })[] {
  const title = e.metadata?.title ?? e.eventId;
  const markets = (e.markets ?? []).filter((m) => (m.status ?? "open") === "open");
  const evVol24 = e.volume24hr != null ? Number(e.volume24hr) / MICRO : null;
  return markets.flatMap((m) => {
    const yb = m.pricing.sellYesPriceUsd ?? 0;
    const ya = m.pricing.buyYesPriceUsd ?? 0;
    const price = yb > 0 && ya > 0 ? (yb + ya) / 2 / MICRO : (yb || ya) / MICRO || null;
    if (price == null) return [];
    const question = markets.length === 1 && m.title === title ? title : `${title} · ${m.title}`;
    const instrument: Instrument = { kind: "outcome", venue: "jupiter", market: m.marketId, outcome: "YES", question };
    return [
      {
        product: "predictions" as const,
        instrument,
        instrumentKey: instrumentKey(instrument),
        label: `${question} · YES`,
        name: title,
        price,
        change24hPct: null,
        // 24h volume is only reported per event; exact for single-market events.
        volume24hUsd: markets.length === 1 ? evVol24 : null,
        _rank: evVol24 != null ? evVol24 / Math.max(1, markets.length) : 0,
        meta: {
          eventId: e.eventId,
          marketId: m.marketId,
          provider: m.provider ?? null,
          category: e.category ?? null,
          eventVolume24hUsd: evVol24,
          bid: yb ? yb / MICRO : null,
          ask: ya ? ya / MICRO : null,
          closeTime: m.closeTime ? new Date(m.closeTime * 1000).toISOString() : (e.metadata?.closeTime ?? null),
          image: m.imageUrl ?? e.metadata?.imageUrl ?? null,
        },
        venue: "jupiter",
      },
    ];
  });
}
