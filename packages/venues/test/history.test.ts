import { describe, expect, it } from "vitest";
import { Http } from "../src/http.ts";
import {
  VenueHistory,
  fetchGeckoOhlcv,
  parseGeckoOhlcv,
  resolveSolanaPool,
} from "../src/history.ts";
import { createVenues } from "../src/index.ts";
import { fixture, fixtureRouter, mockFetch, NOW } from "./helpers.ts";

const H = 3_600_000;
const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const WIF_POOL = "EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx";

const gt = fixture("gt_ohlcv_wif_hour.json");
const gtPools = fixture("gt_pools_wif.json");

const http = (router: Parameters<typeof mockFetch>[0]) => {
  const f = mockFetch(router);
  return { f, http: new Http({ fetch: f, retries: 0, sleep: async () => {} }) };
};

describe("history parsers", () => {
  it("parses GeckoTerminal OHLCV oldest first, in ms", () => {
    const c = parseGeckoOhlcv(gt);
    expect(c.length).toBe(48);
    expect(c[0]!.t).toBeLessThan(c.at(-1)!.t);
    expect(c[0]!.t % 1000).toBe(0);
    expect(c.at(-1)!.volUsd).toBeGreaterThan(0);
  });
});

describe("raw fetchers", () => {
  it("pages GeckoTerminal backwards with before_timestamp", async () => {
    const all = Array.from({ length: 2_500 }, (_, k) => [k * 3600, 1, 1, 1, 1 + k / 1e4, 100]);
    const { http: h, f } = http((url) => {
      const before = Number(new URL(url).searchParams.get("before_timestamp"));
      const rows = all.filter((r) => r[0]! <= before).reverse().slice(0, 1_000);
      return { data: { attributes: { ohlcv_list: rows } } };
    });
    const out = await fetchGeckoOhlcv(h, WIF_POOL, WIF, "1h", 100 * H, 2_400 * H);
    expect(out[0]!.t).toBe(100 * H);
    expect(out.at(-1)!.t).toBe(2_399 * H);
    expect(f.calls.length).toBe(3);
    expect(f.calls[0]!.url).toContain(`/pools/${WIF_POOL}/ohlcv/hour?aggregate=1`);
    expect(f.calls[0]!.url).toContain(`token=${WIF}`);
  });

  it("resolves a token's pool from DexScreener, falling back to GeckoTerminal", async () => {
    const dex = http((url) => (url.includes("dexscreener") ? fixture("dexscreener_jup.json") : undefined));
    const jup = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
    expect(await resolveSolanaPool(dex.http, jup)).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

    const gecko = http((url) => (url.includes("dexscreener") ? [] : url.includes("geckoterminal") ? gtPools : undefined));
    expect(await resolveSolanaPool(gecko.http, WIF)).toBe(WIF_POOL);
  });
});

describe("VenueHistory", () => {
  it("serves Phoenix perps and caches merged ranges", async () => {
    const end = Math.floor(NOW / H) * H, start = end - 120 * H;
    const { http: h, f } = http(fixtureRouter);
    const hist = new VenueHistory(h, null, { now: () => end });
    const perp = { kind: "perp", venue: "phoenix", symbol: "BTC", assetClass: "crypto" } as const;
    const candleCalls = () => f.calls.filter((c) => c.url.includes("/candles_v2/"));

    const a = await hist.candles(perp, "1h", start + 48 * H, end);
    expect(a.instrumentKey).toBe("phx:perp:BTC");
    expect(a.candles).toHaveLength(72);
    const first = candleCalls().length;
    expect(first).toBeGreaterThan(0);

    // Same window again: cache hit.
    await hist.candles(perp, "1h", start + 48 * H, end);
    expect(candleCalls()).toHaveLength(first);

    // Wider window: only the missing head is fetched.
    const b = await hist.candles(perp, "1h", start, end);
    expect(b.candles).toHaveLength(120);
    expect(candleCalls().length).toBeGreaterThan(first);

    // Funding works for Phoenix perps, is empty for anything else.
    const fund = await hist.funding(perp, start, end);
    expect(fund.length).toBe(121);
    expect(await hist.funding({ kind: "perp", venue: "hyperliquid", symbol: "BTC", assetClass: "crypto" }, start, end)).toEqual([]);
  });

  it("keeps the newest GeckoTerminal pages when an older page is rate limited", async () => {
    const all = Array.from({ length: 2_500 }, (_, k) => [k * 3600, 1, 1, 1, 1, 100]);
    let pages = 0;
    const { http: h } = http((url) => {
      if (url.includes("dexscreener")) return [{ chainId: "solana", pairAddress: WIF_POOL, baseToken: { address: WIF }, liquidity: { usd: 1 } }];
      if (++pages > 1) return { status: 429, body: "slow down" };
      const before = Number(new URL(url).searchParams.get("before_timestamp"));
      return { data: { attributes: { ohlcv_list: all.filter((r) => r[0]! <= before).reverse().slice(0, 1_000) } } };
    });
    const hist = new VenueHistory(h, null, { now: () => 2_500 * H });
    const token = { kind: "token", chain: "solana", mint: WIF, quote: "SOL", route: "auto", assetClass: "crypto" } as const;
    const s = await hist.candles(token, "1h", 0, 2_500 * H);
    expect(s.candles).toHaveLength(1_000);
    expect(s.candles[0]!.t).toBe(1_500 * H);
  });

  it("reports unsupported products", () => {
    const hist = new VenueHistory(new Http(), null);
    expect(hist.unsupportedReason({ kind: "outcome", venue: "jupiter", market: "1", outcome: "YES" })).toMatch(/Prediction-market/);
    expect(hist.unsupportedReason({ kind: "perp", venue: "phoenix", symbol: "NVDA", assetClass: "equity" })).toBeNull();
    expect(hist.unsupportedReason({ kind: "perp", venue: "hyperliquid", symbol: "NVDA", assetClass: "equity" })).toMatch(/no longer available/);
  });

  it("serves Solana tokens from GeckoTerminal via createVenues", async () => {
    const f = mockFetch((url, body) => {
      if (url.includes("dexscreener")) return [];
      if (url.includes("/tokens/") && url.includes("geckoterminal")) return gtPools;
      if (url.includes("/ohlcv/")) return gt;
      return fixtureRouter(url, body);
    });
    const v = createVenues({ fetch: f, retries: 0 });
    const end = parseGeckoOhlcv(gt).at(-1)!.t;
    const s = await v.history.candles({ kind: "token", chain: "solana", mint: WIF, quote: "SOL", route: "auto", assetClass: "crypto" }, "1h", end - 24 * H, end);
    expect(s.source).toBe(`geckoterminal:${WIF_POOL}`);
    expect(s.candles).toHaveLength(24);
    expect(s.candles.at(-1)!.t).toBe(end - H);
  });
});
