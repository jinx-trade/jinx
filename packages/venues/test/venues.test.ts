import { describe, expect, it } from "vitest";
import { SIGNAL_KINDS, instrumentKey, type Instrument, type Signal, type SignalKind } from "@jinx/strategy";
import { createVenues } from "../src/index.ts";
import { jupEventListings } from "../src/catalog.ts";
import { estimateDepth2pct, candleChanges } from "../src/signals/market.ts";
import { fixture, fixtureRouter, mockFetch, FRESH_MINT, JUP_MINT, NOW } from "./helpers.ts";

function venues() {
  const fetch = mockFetch(fixtureRouter);
  return { v: createVenues({ fetch, now: () => NOW, retries: 0 }), fetch };
}

const sol: Instrument = { kind: "perp", venue: "phoenix", symbol: "SOL", assetClass: "crypto" };
const jup: Instrument = { kind: "token", chain: "solana", mint: JUP_MINT, symbol: "JUP", quote: "USDC", route: "auto", assetClass: "crypto" };
const lol: Instrument = { kind: "outcome", venue: "jupiter", market: "POLY-5430457-0", outcome: "YES" };
/** Instruments only older strategies hold: never priced any more. */
const retired: Instrument[] = [
  { kind: "perp", venue: "hyperliquid", symbol: "BTC", assetClass: "crypto" },
  { kind: "spot", venue: "hyperliquid", symbol: "HYPE/USDC", assetClass: "crypto" },
  { kind: "outcome", venue: "hyperliquid", market: "3600", outcome: "YES" },
  { kind: "synth", venue: "papertrade", symbol: "BTC", assetClass: "crypto" },
];

describe("MarketData.getQuote", () => {
  it("retired markets (Hyperliquid, spot, Papertrade) are refused and skipped", async () => {
    const { v, fetch } = venues();
    for (const i of retired) await expect(v.marketData.getQuote(i)).rejects.toThrow(/no longer available/);
    expect(await v.marketData.book(retired[0]!)).toBeNull();
    expect((await v.marketData.getQuotes(retired)).size).toBe(0);
    expect(fetch.calls.some((c) => c.url.includes("hyperliquid"))).toBe(false);
  });

  it("token: Jupiter price v3, router quote for size", async () => {
    const { v } = venues();
    const q = await v.marketData.getQuote(jup);
    expect(q.price).toBe(0.35272529155082416);
    const s = await v.marketData.getQuote(jup, { side: "buy", sizeUsd: 1_000 });
    expect(s.fillPrice).toBeGreaterThan(q.price);
    expect(s.priceImpactBps).toBeGreaterThan(0);
    expect(s.source).toMatch(/^jupiter:swap\/v1\/quote/);
  });

  it("outcomes: Jupiter prediction book", async () => {
    const { v } = venues();
    const j = await v.marketData.getQuote(lol, { side: "buy", sizeUsd: 10 });
    expect(j).toMatchObject({ price: 0.825, bid: 0.82, ask: 0.83, fillPrice: 0.82, source: "jupiter:prediction/orderbook" });
  });

  it("getQuotes batches one Phoenix read for perps and one price call for tokens", async () => {
    const { v, fetch } = venues();
    const m = await v.marketData.getQuotes([sol, { ...sol, symbol: "ETH" }, { ...sol, symbol: "NVDA", assetClass: "equity" }, jup]);
    expect([...m.keys()].sort()).toEqual(["phx:perp:SOL", "phx:perp:ETH", "phx:perp:NVDA", `sol:token:${JUP_MINT}`].sort());
    expect(fetch.calls.filter((c) => c.url.includes("/price/v3"))).toHaveLength(1);
  });
});

describe("Phoenix perps", () => {
  it("quotes the mark; size-aware quotes walk the Phoenix book", async () => {
    const { v } = venues();
    const q = await v.marketData.getQuote(sol);
    expect(q).toMatchObject({ instrumentKey: "phx:perp:SOL", price: 62.66, source: "phoenix:mark" });
    const s = await v.marketData.getQuote(sol, { side: "buy", sizeUsd: 1_000 });
    expect(s).toMatchObject({ price: 62.66, bid: 62.67, ask: 62.68, fillPrice: 62.68, source: "phoenix:orderbook" });
    const m = await v.marketData.getQuotes([sol, { ...sol, symbol: "BTC" }]);
    expect(m.get("phx:perp:BTC")?.price).toBe(48647);
  });

  it("funding (fraction per hour), max leverage and taker fee", async () => {
    const { v } = venues();
    const f = await v.marketData.getFundingRate(sol);
    const stats = fixture("phx_stats.json").markets.find((m: { symbol: string }) => m.symbol === "SOL");
    expect(f!.hourlyRate).toBeCloseTo(stats.current_funding_rate / 100, 15);
    expect(await v.marketData.getMaxLeverage(sol)).toBe(25);
    expect(await v.marketData.getTakerFee(sol)).toBe(0.00035);
    await expect(v.marketData.getQuote({ ...sol, symbol: "NOPE" })).rejects.toThrow(/unknown perp/);
  });

  it("price and funding signals read Phoenix", async () => {
    const { v } = venues();
    const price = await v.signals.fetch({ id: "p", kind: "price", params: { instrument: sol } } as Signal, NOW);
    expect(price?.fields.price).toBe(62.66);
    expect(price?.fields.change_24h_pct).toBeCloseTo((62.66 / fixture("phx_stats.json").markets.find((m: { symbol: string }) => m.symbol === "SOL").prev_day_mark_price - 1) * 100, 9);
    expect(typeof price?.fields.change_1h_pct).toBe("number");
    const funding = await v.signals.fetch({ id: "f", kind: "funding", params: { instrument: sol } } as Signal, NOW);
    expect(funding?.fields.rate_1h_pct).toBeCloseTo(fixture("phx_stats.json").markets.find((m: { symbol: string }) => m.symbol === "SOL").current_funding_rate, 12);
  });

  it("history: Phoenix candles and hourly funding for backtests", async () => {
    const { v } = venues();
    const end = Math.floor(NOW / 3_600_000) * 3_600_000, start = end - 48 * 3_600_000;
    const s = await v.history.candles(sol, "1h", start, end);
    expect(s.source).toBe("phoenix:SOL");
    expect(s.candles).toHaveLength(48);
    expect(s.candles[0]).toMatchObject({ t: start, o: 60, c: 60.1, volUsd: 600 });
    const f = await v.history.funding(sol, start, end);
    expect(f).toHaveLength(49);
    expect(f[0]).toEqual({ time: start, rate: 0.00001 });
  });
});

describe("Catalog", () => {
  it("perps: every Phoenix market, delisted excluded, sorted by volume", async () => {
    const { v } = venues();
    const rows = await v.catalog.list("perps");
    expect(rows.map((r) => r.label)).toEqual(["BTC", "ETH", "SOL", "NVDA", "EURUSD", "GOLD"]);
    expect(rows[0]).toMatchObject({ product: "perps", venue: "phoenix", maxLeverage: 40, instrumentKey: "phx:perp:BTC" });
    const sol = rows.find((r) => r.label === "SOL")!;
    const stats = fixture("phx_stats.json").markets.find((m: { symbol: string }) => m.symbol === "SOL");
    expect(sol.price).toBe(stats.mark_price);
    expect(sol.fundingHourlyPct).toBeCloseTo(stats.current_funding_rate, 12);
    expect(sol.meta?.takerFeeBps).toBe(3.5);
    expect(rows.find((r) => r.label === "GOLD")!.instrument).toMatchObject({ kind: "perp", venue: "phoenix", symbol: "GOLD", assetClass: "commodity" });
  });

  it("predictions: Jupiter markets first (tradable), Polymarket odds after (watch-only)", async () => {
    const { v } = venues();
    const rows = await v.catalog.list("predictions", { limit: 200 });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]!.venue).toBe("jupiter");
    const fed = rows.find((r) => r.instrumentKey === "jup:outcome:POLY-2589812:YES")!;
    expect(fed).toMatchObject({ product: "predictions", instrument: { kind: "outcome", venue: "jupiter" } });
    const firstOther = rows.findIndex((r) => r.venue !== "jupiter");
    if (firstOther >= 0) expect(rows.slice(firstOther).every((r) => r.venue !== "jupiter")).toBe(true);
  });

  it("parses Jupiter prediction events", () => {
    const events = fixture("jup_pred_events.json") as { data: Parameters<typeof jupEventListings>[0][] };
    const single = events.data.flatMap(jupEventListings).find((r) => r.instrumentKey === "jup:outcome:POLY-2589812:YES")!;
    expect(single.label).toBe("Fed Decision in October? · No change · YES");
  });
});

describe("Signal providers", () => {
  const sig = (kind: SignalKind, params: unknown) => ({ id: `s_${kind}`, kind, params }) as Signal;
  const cases: [SignalKind, unknown][] = [
    ["price", { instrument: sol }],
    ["indicator", { instrument: sol, interval: "1m", length: 10 }],
    ["funding", { instrument: sol }],
    ["liquidity", { instrument: sol }],
    ["odds", { instrument: lol }],
    ["token_onchain", { mint: JUP_MINT }],
    ["forecast", { source: "noaa_cpc", series: "nino34_anomaly" }],
    ["macro", { series: "USDBRL" }],
    ["calendar", { event: "fomc" }],
    ["social", { platform: "x", cashtags: ["PUMP"], keywords: [], accounts: [] }],
    ["post_match", { accounts: ["@fed"], claim: "rates will be cut" }],
    ["news", { query: "wheat" }],
    ["model", { question: "Will the Fed hold in October?", instrument: lol }],
  ];

  it.each(cases)("%s produces exactly the declared fields", async (kind, params) => {
    const { v } = venues();
    const snap = await v.signals.fetch(sig(kind, params), NOW);
    expect(snap, kind).not.toBeNull();
    expect(snap!.asOf).toBe(NOW);
    expect(Object.keys(snap!.fields).sort()).toEqual(Object.keys(SIGNAL_KINDS[kind].fields).sort());
    for (const [f, t] of Object.entries(SIGNAL_KINDS[kind].fields)) {
      const val = snap!.fields[f];
      if (val != null) expect(typeof val, `${kind}.${f}`).toBe(t);
    }
  });

  it("modes: market data and news live, social/post_match/model simulated, position not handled", async () => {
    const { v } = venues();
    expect(v.signals.modeOf("price")).toBe("live");
    expect(v.signals.modeOf("calendar")).toBe("live");
    expect(v.signals.modeOf("news")).toBe("live");
    for (const k of ["social", "post_match", "model"] as const) expect(v.signals.modeOf(k)).toBe("simulated");
    expect(v.signals.providerFor("position")).toBeUndefined();
    expect(await v.signals.fetch(sig("position", {}), NOW)).toBeNull();
  });

  it("values: price candles, funding math, odds, forecast, macro", async () => {
    const { v } = venues();
    const p = (await v.signals.fetch(sig("price", { instrument: sol }), NOW))!.fields;
    expect(p.price).toBe(62.66);
    expect(p.change_1h_pct).not.toBeNull();
    const solStats = fixture("phx_stats.json").markets.find((m: { symbol: string }) => m.symbol === "SOL");
    expect(p.volume_24h_usd).toBeCloseTo(solStats.day_volume_usd, 3);
    const f = (await v.signals.fetch(sig("funding", { instrument: sol }), NOW))!.fields;
    expect(f.rate_1h_pct).toBeCloseTo(solStats.current_funding_rate, 12);
    expect(f.rate_8h_pct).toBeCloseTo(solStats.current_funding_rate * 8, 12);
    expect(f.oi_zscore_30d).toBeNull();
    for (const i of retired) expect(await v.signals.fetch(sig("price", { instrument: i }), NOW)).toBeNull();
    const n = (await v.signals.fetch(sig("forecast", { source: "noaa_cpc", series: "nino34_anomaly" }), NOW))!.fields;
    expect(n).toEqual({ value: 3.3, change_7d: 0.1 });
    expect(await v.signals.fetch(sig("forecast", { source: "ecmwf", series: "x" }), NOW)).toBeNull();
    const fx = (await v.signals.fetch(sig("macro", { series: "USDBRL" }), NOW))!.fields;
    expect(fx.value).toBe(5.005);
    expect(fx.change_1d).toBeCloseTo(5.005 - 5.0168, 9);
    expect(fx.change_5d).toBeCloseTo(5.005 - 5.2214, 9);
    const us2y = (await v.signals.fetch(sig("macro", { series: "US2Y" }), NOW))!.fields;
    expect(us2y.value).toBe(4.75);
    const macro = async (series: string) => (await v.signals.fetch(sig("macro", { series }), NOW))?.fields ?? null;
    expect(await macro("FEAR_GREED")).toEqual({ value: 55, change_1d: -8, change_5d: 25 });
    expect(await macro("BTC_DOMINANCE")).toEqual({ value: 59.3, change_1d: null, change_5d: null });
    expect((await macro("CRYPTO_MCAP"))!.value).toBe(2759.34);
    expect((await macro("CRYPTO_MCAP"))!.change_1d).toBeCloseTo(-97.62, 1);
    expect(await macro("STABLECOIN_MCAP")).toEqual({ value: 306, change_1d: 1, change_5d: 5 });
    expect((await macro("TVL:Solana"))!.value).toBe(6.5);
    expect(await macro("FEES:Jupiter")).toEqual({ value: 3.1, change_1d: -1.3, change_5d: 0.1 });
    expect((await macro("REVENUE:jupiter"))!.value).toBe(2.48);
    expect(await macro("NOT_A_SERIES")).toBeNull();
    const jo = (await v.signals.fetch(sig("odds", { instrument: lol }), NOW))!.fields;
    expect(jo.prob).toBe(0.825);
  });

  it("never throws: unknown instruments give null", async () => {
    const { v } = venues();
    expect(await v.signals.fetch(sig("price", { instrument: { ...sol, symbol: "NOPE" } }), NOW)).toBeNull();
    expect(await v.signals.fetch(sig("odds", { instrument: { ...lol, outcome: "MAYBE" } }), NOW)).toBeNull();
  });

  it("candle changes and token depth estimate", () => {
    const now = 70 * 60_000;
    // One bar a minute, the price climbing 1 a minute from 100.
    const candles = Array.from({ length: 70 }, (_, k) => ({ t: k * 60_000, T: (k + 1) * 60_000 - 1, o: String(100 + k), c: String(101 + k), h: String(101 + k), l: String(100 + k), v: "1" }));
    const ch = candleChanges(candles, 170, now);
    expect(ch.change_5m_pct).toBeCloseTo((170 / 165 - 1) * 100, 9);
    expect(ch.change_1h_pct).toBeCloseTo((170 / 110 - 1) * 100, 9);
    expect(estimateDepth2pct(10, 10, 5e6)).toBe(5e6); // flat impact → capped at pool liquidity
    expect(estimateDepth2pct(10, 34, null)).toBeCloseTo((200 - 9) / 0.001, 6); // a=9, b=0.001/$
    expect(estimateDepth2pct(400, null, 1e6)).toBe(500);
    expect(estimateDepth2pct(null, null, null)).toBeNull();
  });
});

describe("TokenFacts", () => {
  it("JUP: facts + price impact for the order size", async () => {
    const { v } = venues();
    const f = (await v.tokenFacts.getTokenFacts(JUP_MINT, { sizeUsd: 1_000 }))!;
    expect(f.mint_authority_revoked).toBe(true);
    expect(f.freeze_authority_revoked).toBe(true);
    expect(f.top10_holders_pct).toBeCloseTo(15.4485, 3);
    expect(f.price_impact_bps).toBeGreaterThan(0);
    expect(f.unknown).toEqual(["dev_sold_pct"]);
  });

  it("fresh token without liquidity data falls back to DexScreener, never throws", async () => {
    const { v } = venues();
    const f = await v.tokenFacts.getTokenFacts(FRESH_MINT);
    expect(f).not.toBeNull();
    expect(f!.price_impact_bps).toBeUndefined();
  });

  it("returns null when no source knows the token", async () => {
    const fetch = mockFetch((url, body) => (url.includes("dexscreener") ? [] : fixtureRouter(url, body)));
    const v = createVenues({ fetch, now: () => NOW, retries: 0 });
    expect(await v.tokenFacts.getTokenFacts("11111111111111111111111111111111")).toBeNull();
  });
});
