import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LiquidationFeed, coinOf, parseBinance, parseBybit, symbolOf } from "../src/liquidations.ts";
import { liquidationsProvider } from "../src/signals/index.ts";
import { OiHistory } from "../src/oi-history.ts";

const T0 = Date.UTC(2026, 9, 19, 12, 0, 0);
const MIN = 60_000, HOUR = 3_600_000;

describe("liquidation messages", () => {
  it("maps exchange symbols to coins and back", () => {
    expect(coinOf("BTCUSDT")).toBe("BTC");
    expect(coinOf("1000PEPEUSDT")).toBe("kPEPE");
    expect(coinOf("ETHUSDC")).toBe("ETH");
    expect(coinOf("BTCEUR")).toBeNull();
    expect(symbolOf("kPEPE")).toBe("1000PEPEUSDT");
    expect(symbolOf("SOL")).toBe("SOLUSDT");
  });

  it("reads Binance: a SELL order is a long being liquidated", () => {
    const e = parseBinance({ e: "forceOrder", E: T0, o: { s: "BTCUSDT", S: "SELL", o: "LIMIT", q: "2", p: "82000", ap: "81900", X: "FILLED", l: "2", z: "2", T: T0 } });
    expect(e).toEqual({ coin: "BTC", side: "long", usd: 163_800, ts: T0, source: "binance" });
    expect(parseBinance({ o: { s: "ETHUSDT", S: "BUY", z: "10", ap: "3000", T: T0 } })?.side).toBe("short");
    expect(parseBinance({ result: null, id: 1 })).toBeNull();
  });

  it("reads Bybit: S is the liquidated side", () => {
    const es = parseBybit({ topic: "allLiquidation.SOLUSDT", type: "snapshot", ts: T0, data: [{ T: T0, s: "SOLUSDT", S: "Buy", v: "100", p: "180" }, { T: T0 + 5, s: "SOLUSDT", S: "Sell", v: "10", p: "181" }] });
    expect(es.map((e) => [e.coin, e.side, e.usd])).toEqual([["SOL", "long", 18_000], ["SOL", "short", 1_810]]);
    expect(parseBybit({ success: true, op: "subscribe" })).toEqual([]);
  });
});

describe("liquidation feed", () => {
  it("sums by coin and for the whole market, and only once it has watched the whole window", () => {
    let now = T0;
    const feed = new LiquidationFeed({ now: () => now });
    expect(feed.window(null, HOUR)).toBeNull();
    feed.markCovered(T0);
    feed.add({ coin: "BTC", side: "long", usd: 40e6, ts: T0 + 10 * MIN, source: "binance" });
    feed.add({ coin: "BTC", side: "long", usd: 15e6, ts: T0 + 50 * MIN, source: "bybit" });
    feed.add({ coin: "ETH", side: "short", usd: 5e6, ts: T0 + 55 * MIN, source: "bybit" });
    now = T0 + 30 * MIN;
    expect(feed.window("BTC", 5 * MIN)).toEqual({ long: 0, short: 0 });
    expect(feed.window("BTC", HOUR)).toBeNull(); // only 30 minutes watched
    now = T0 + 61 * MIN;
    expect(feed.window("BTC", HOUR)).toEqual({ long: 55e6, short: 0 });
    expect(feed.window(null, HOUR)).toEqual({ long: 55e6, short: 5e6 });
    expect(feed.window("BTC", 5 * MIN)).toEqual({ long: 0, short: 0 });
    expect(feed.window("ETH", 10 * MIN)).toEqual({ long: 0, short: 5e6 });
    now = T0 + 75 * MIN; // the first $40M has left the last hour
    expect(feed.window("BTC", HOUR)).toEqual({ long: 15e6, short: 0 });
    expect(feed.window(null, 24 * HOUR)).toBeNull();
  });

  it("keeps its buckets and coverage across a short restart, not a long one", () => {
    const path = join(mkdtempSync(join(tmpdir(), "liq-")), "liq.json");
    let now = T0;
    const a = new LiquidationFeed({ path, now: () => now });
    a.markCovered(T0 - 2 * HOUR);
    a.add({ coin: "BTC", side: "short", usd: 9e6, ts: T0 - 30 * MIN, source: "bybit" });
    a.flush();
    now = T0 + 3 * MIN;
    const b = new LiquidationFeed({ path, now: () => now });
    expect(b.window("BTC", HOUR)).toEqual({ long: 0, short: 9e6 });
    now = T0 + 30 * MIN;
    const c = new LiquidationFeed({ path, now: () => now });
    expect(c.window("BTC", HOUR)).toBeNull();
  });

  it("gives the signal its fields, finding kPEPE for PEPE", async () => {
    let now = T0 + 2 * HOUR;
    const feed = new LiquidationFeed({ now: () => now });
    feed.markCovered(T0);
    feed.add({ coin: "kPEPE", side: "long", usd: 3e6, ts: now - 2 * MIN, source: "binance" });
    feed.add({ coin: "kPEPE", side: "short", usd: 1e6, ts: now - 20 * MIN, source: "bybit" });
    const p = liquidationsProvider(feed);
    const f = (await p.fetch({ id: "l", kind: "liquidations", params: { coin: "PEPE" } } as never, now))!.fields;
    expect(f).toMatchObject({ long_liq_5m_usd: 3e6, short_liq_5m_usd: 0, long_liq_1h_usd: 3e6, short_liq_1h_usd: 1e6, total_liq_1h_usd: 4e6, long_share_1h: 0.75, long_liq_24h_usd: null });
    const all = (await p.fetch({ id: "l", kind: "liquidations", params: {} } as never, now))!.fields;
    expect(all.total_liq_1h_usd).toBe(4e6);
  });
});

describe("open interest change", () => {
  it("compares with the sample nearest an hour back, and the hourly buckets for a day", () => {
    let now = T0;
    const oi = new OiHistory({ now: () => now });
    for (let m = 0; m <= 26 * 60; m += 1) {
      now = T0 + m * MIN;
      oi.record("BTC", m < 25 * 60 + 30 ? 1_000_000_000 : 1_100_000_000, now);
    }
    expect(oi.changePct("BTC", HOUR, null, now)).toBeCloseTo(10);
    expect(oi.changePct("BTC", 24 * HOUR, null, now)).toBeCloseTo(10);
    const fresh = new OiHistory({ now: () => T0 });
    fresh.record("ETH", 5e8, T0);
    expect(fresh.changePct("ETH", HOUR, 6e8, T0)).toBeNull();
  });
});
