import {
  instrumentKey,
  type Instrument,
  type OutcomeInstrument,
  type PerpInstrument,
  type TokenInstrument,
} from "@jinx/strategy";
import type { MarketData, Quote, QuoteRequest } from "./types.ts";
import type { VenueContext } from "./context.ts";
import { bookTop, walkBook, type Book } from "./book.ts";
import type { PerpMarket } from "./phoenix/client.ts";
import { USDC_MINT, type RawPredictionMarket } from "./jupiter/client.ts";
import { normalizeYesNo, predictionBook, predictionPrice, swapFill } from "./jupiter/parse.ts";
import { polymarketOutcome } from "./polymarket.ts";

/** Instruments older strategies may hold that Jinx no longer prices (it trades Phoenix perps and Jupiter outcomes). */
export function retiredInstrument(i: Instrument): boolean {
  return (i.kind === "perp" && i.venue === "hyperliquid") || i.kind === "spot" || i.kind === "synth" || (i.kind === "outcome" && i.venue === "hyperliquid");
}

function retired(i: Instrument): Error {
  return new Error(`${instrumentKey(i)} is no longer available on Jinx (it trades Phoenix perps and Jupiter prediction markets)`);
}

/** A quote that also says whether the visible book could absorb the full size. */
export interface VenueQuote extends Quote {
  depthExhausted?: boolean;
}

export class VenueMarketData implements MarketData {
  readonly ctx: VenueContext;

  constructor(ctx: VenueContext) {
    this.ctx = ctx;
  }

  /* ------------------------------------------------------------------ */
  /* Phoenix perps (Jinx's perps venue)                                    */
  /* ------------------------------------------------------------------ */

  /** Every Phoenix perp with live stats (mark, 24h, funding, open interest). */
  async phoenixMarkets(): Promise<PerpMarket[]> {
    const markets = await this.ctx.phx.markets();
    // Every OI observation feeds the sampler behind funding.oi_zscore_30d (keys are prefixed with
    // the venue so a series never mixes markets).
    this.ctx.oi.observe(markets.map((m) => ({ ...m, coin: `phx:${m.coin}` })), this.ctx.now());
    return markets;
  }

  async phoenixMarket(symbol: string): Promise<PerpMarket> {
    const markets = await this.phoenixMarkets();
    const up = symbol.toUpperCase().replace(/-PERP$/, "");
    const m = markets.find((x) => x.symbol === symbol) ?? markets.find((x) => x.symbol.toUpperCase() === up);
    if (!m) throw new Error(`phoenix: unknown perp ${symbol}`);
    return m;
  }

  async perpMarket(i: Pick<PerpInstrument, "symbol"> & { venue?: PerpInstrument["venue"] }): Promise<PerpMarket> {
    if (i.venue === "hyperliquid") throw new Error(`${i.symbol} on Hyperliquid is no longer available on Jinx`);
    return this.phoenixMarket(i.symbol);
  }

  /**
   * Current funding rate of a Phoenix perp, as a fraction per hour
   * (positive: longs pay shorts). Null for other instruments or when unknown.
   */
  async getFundingRate(i: Instrument): Promise<{ hourlyRate: number; ts: number } | null> {
    if (i.kind !== "perp") return null;
    const m = await this.perpMarket(i);
    return m.funding != null ? { hourlyRate: m.funding, ts: this.ctx.now() } : null;
  }

  /** Venue max leverage of a perp (from meta). Null for other instruments or when unknown. */
  async getMaxLeverage(i: Instrument): Promise<number | null> {
    if (i.kind !== "perp") return null;
    const m = await this.perpMarket(i);
    return m.maxLeverage != null && m.maxLeverage > 0 ? m.maxLeverage : null;
  }

  /** The venue's taker fee as a fraction (Phoenix perps), null when unknown. */
  async getTakerFee(i: Instrument): Promise<number | null> {
    if (i.kind !== "perp" || retiredInstrument(i)) return null;
    return (await this.phoenixMarket(i.symbol)).takerFee ?? null;
  }

  /* ------------------------------------------------------------------ */
  /* Jupiter prediction                                                    */
  /* ------------------------------------------------------------------ */

  async jupMarket(i: Pick<OutcomeInstrument, "market" | "outcome">): Promise<{ market: RawPredictionMarket; outcome: "YES" | "NO" }> {
    const outcome = normalizeYesNo(i.outcome);
    if (!outcome) throw new Error(`jupiter prediction: outcome must be YES or NO, got ${i.outcome}`);
    return { market: await this.ctx.jup.predictionMarket(i.market), outcome };
  }

  /* ------------------------------------------------------------------ */
  /* Books (for size-aware quotes and the liquidity signal)                */
  /* ------------------------------------------------------------------ */

  /** Order book in USD (or probability) per unit; null where there is none. */
  async book(i: Instrument): Promise<{ book: Book; source: string } | null> {
    if (retiredInstrument(i)) return null;
    switch (i.kind) {
      case "perp":
        return { book: await this.ctx.phx.book((await this.phoenixMarket(i.symbol)).symbol), source: "phoenix:orderbook" };
      case "outcome": {
        if (i.venue === "polymarket") return null;
        const outcome = normalizeYesNo(i.outcome);
        if (!outcome) return null;
        return { book: predictionBook(await this.ctx.jup.predictionOrderbook(i.market), outcome), source: "jupiter:prediction/orderbook" };
      }
      default:
        return null;
    }
  }

  /* ------------------------------------------------------------------ */
  /* MarketData                                                            */
  /* ------------------------------------------------------------------ */

  async getQuote(i: Instrument, req: QuoteRequest = {}): Promise<VenueQuote> {
    if (retiredInstrument(i)) throw retired(i);
    switch (i.kind) {
      case "perp":
        return this.perpQuote(i, req);
      case "token":
        return this.tokenQuote(i, req);
      case "outcome":
        return i.venue === "polymarket" ? this.pmOutcomeQuote(i) : this.jupOutcomeQuote(i, req);
      default:
        throw retired(i);
    }
  }

  async getQuotes(instruments: Instrument[]): Promise<Map<string, Quote>> {
    const out = new Map<string, Quote>();
    const now = this.ctx.now();
    const tokens: TokenInstrument[] = [];
    const rest: Instrument[] = [];
    const phoenix: PerpInstrument[] = [];
    for (const i of instruments) {
      if (retiredInstrument(i)) continue;
      if (i.kind === "perp") phoenix.push(i);
      else if (i.kind === "token") tokens.push(i);
      else rest.push(i);
    }
    const tasks: Promise<void>[] = [];
    if (phoenix.length) {
      tasks.push(
        this.phoenixMarkets().then((markets) => {
          for (const i of phoenix) {
            const m = markets.find((x) => x.symbol.toUpperCase() === i.symbol.toUpperCase());
            if (m?.price != null) out.set(instrumentKey(i), { instrumentKey: instrumentKey(i), price: m.price, ts: now, source: "phoenix:mark" });
          }
        }, () => undefined)
      );
    }
    if (tokens.length) {
      tasks.push(
        this.ctx.jup.prices(tokens.map((t) => t.mint)).then((prices) => {
          for (const t of tokens) {
            const p = prices[t.mint];
            if (p?.usdPrice != null) out.set(instrumentKey(t), { instrumentKey: instrumentKey(t), price: p.usdPrice, ts: now, source: "jupiter:price/v3" });
            else if (p?.liquidity != null && p.liquidity < 1) out.set(instrumentKey(t), { instrumentKey: instrumentKey(t), price: 0, ts: now, source: "jupiter:no-liquidity" });
          }
        }, () => undefined)
      );
    }
    for (const i of rest) {
      tasks.push(this.getQuote(i).then((q) => void out.set(q.instrumentKey, q), () => undefined));
    }
    await Promise.all(tasks);
    return out;
  }

  /* ---------------- per kind ---------------- */

  private async perpQuote(i: PerpInstrument, req: QuoteRequest): Promise<VenueQuote> {
    const key = instrumentKey(i);
    const m = await this.phoenixMarket(i.symbol);
    if (req.sizeUsd && req.sizeUsd > 0) {
      const q = this.bookQuote(key, await this.ctx.phx.book(m.symbol), req, "phoenix:orderbook");
      // Phoenix marks at its own mark price; the book walk prices the fill.
      return m.price != null ? { ...q, price: m.price } : q;
    }
    if (m.price == null) throw new Error(`phoenix: no mark price for ${m.symbol}`);
    return { instrumentKey: key, price: m.price, ts: this.ctx.now(), source: "phoenix:mark" };
  }

  /** Polymarket odds (watch-only): the outcome's last price, no book. */
  private async pmOutcomeQuote(i: OutcomeInstrument): Promise<VenueQuote> {
    const m = await this.ctx.pm.market(i.market);
    const o = polymarketOutcome(m, i.outcome);
    if (o?.price == null) throw new Error(`polymarket: no price for ${i.market} ${i.outcome}`);
    return { instrumentKey: instrumentKey(i), price: o.price, ts: this.ctx.now(), source: "polymarket:gamma" };
  }

  private async jupOutcomeQuote(i: OutcomeInstrument, req: QuoteRequest): Promise<VenueQuote> {
    const key = instrumentKey(i);
    const { market, outcome } = await this.jupMarket(i);
    const closesAt = market.closeTime ? market.closeTime * 1000 : undefined;
    // Resolved: the outcome is worth its payout, $1 a contract if it won, nothing if it lost.
    const result = (market.result ?? "").toUpperCase();
    if (result === "YES" || result === "NO") {
      const won = result === outcome ? 1 : 0;
      return { instrumentKey: key, price: won, bid: won, ask: won, ts: this.ctx.now(), source: "jupiter:prediction/result", settled: true, ...(closesAt ? { closesAt } : {}) };
    }
    if (market.status && market.status !== "open") throw new Error(`jupiter prediction: ${i.market} is ${market.status}, waiting for its result`);
    const p = predictionPrice(market.pricing, outcome);
    if (!p) throw new Error(`jupiter prediction: no price for ${i.market}`);
    const base: VenueQuote = {
      instrumentKey: key,
      ...(closesAt ? { closesAt } : {}),
      price: p.price,
      ...(p.bid != null ? { bid: p.bid } : {}),
      ...(p.ask != null ? { ask: p.ask } : {}),
      ts: this.ctx.now(),
      source: "jupiter:prediction/markets",
    };
    if (!(req.sizeUsd && req.sizeUsd > 0)) return base;
    try {
      const book = predictionBook(await this.ctx.jup.predictionOrderbook(i.market), outcome);
      const fill = walkBook(book, req.side ?? "buy", req.sizeUsd, p.price);
      if (fill) return { ...base, fillPrice: fill.fillPrice, priceImpactBps: fill.priceImpactBps, depthExhausted: fill.exhausted, source: "jupiter:prediction/orderbook" };
    } catch {
      /* fall through to top-of-book */
    }
    const px = (req.side ?? "buy") === "buy" ? p.ask : p.bid;
    return px != null ? { ...base, fillPrice: px, priceImpactBps: Math.abs(px - p.price) / p.price * 1e4 } : base;
  }

  private async tokenQuote(i: TokenInstrument, req: QuoteRequest): Promise<VenueQuote> {
    const key = instrumentKey(i);
    const now = this.ctx.now();
    let price: number | null = null;
    let decimals: number | null = null;
    let source = "jupiter:price/v3";
    try {
      const p = (await this.ctx.jup.prices([i.mint]))[i.mint];
      price = p?.usdPrice ?? null;
      decimals = p?.decimals ?? null;
      // No price and (almost) no liquidity left: the pool was pulled. Worth nothing, so its stop can
      // fire and the run shows the truth, rather than an old price from somewhere else.
      if (price == null && p?.liquidity != null && p.liquidity < 1) return { instrumentKey: key, price: 0, ts: now, source: "jupiter:no-liquidity" };
    } catch {
      /* fall back below */
    }
    if (price == null || decimals == null) {
      const t = await this.ctx.jup.token(i.mint).catch(() => null);
      if (t) {
        price ??= t.usdPrice ?? null;
        decimals ??= t.decimals;
        source = "jupiter:tokens/v2";
      }
    }
    if (price == null) {
      const d = await this.ctx.dex.summary(i.mint).catch(() => null);
      if (d?.priceUsd != null) {
        price = d.priceUsd;
        source = "dexscreener";
      }
    }
    if (price == null) throw new Error(`no price for token ${i.mint}`);
    const base: VenueQuote = { instrumentKey: key, price, ts: now, source };
    if (!(req.sizeUsd && req.sizeUsd > 0) || decimals == null) return base;
    const side = req.side ?? "buy";
    const q =
      side === "buy"
        ? await this.ctx.jup.quote(USDC_MINT, i.mint, Math.round(req.sizeUsd * 1e6))
        : await this.ctx.jup.quote(i.mint, USDC_MINT, BigInt(Math.round((req.sizeUsd / price) * 10 ** decimals)));
    const fill = swapFill(q, side, decimals, price);
    if (!fill) return base;
    return { ...base, fillPrice: fill.fillPrice, priceImpactBps: fill.priceImpactBps, source: `jupiter:swap/v1/quote${fill.route ? ` (${fill.route})` : ""}` };
  }

  private bookQuote(key: string, book: Book, req: QuoteRequest, source: string): VenueQuote {
    const top = bookTop(book);
    if (top.mid == null) throw new Error(`empty book for ${key}`);
    const q: VenueQuote = { instrumentKey: key, price: top.mid, ts: book.ts ?? this.ctx.now(), source };
    if (top.bid != null) q.bid = top.bid;
    if (top.ask != null) q.ask = top.ask;
    const fill = walkBook(book, req.side ?? "buy", req.sizeUsd ?? 0);
    if (fill) {
      q.fillPrice = fill.fillPrice;
      q.priceImpactBps = fill.priceImpactBps;
      q.depthExhausted = fill.exhausted;
    } else {
      q.depthExhausted = true;
    }
    return q;
  }
}
