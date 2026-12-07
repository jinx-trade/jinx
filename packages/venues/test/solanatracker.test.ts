import { describe, expect, it } from "vitest";
import { parseStSearch, parseStToken } from "../src/solanatracker.ts";
import { stFields } from "../src/tokens.ts";

describe("Solana Tracker", () => {
  const token = {
    token: { symbol: "$WIF", name: "dogwifhat", description: "  ", website: "https://old.example", strictSocials: { website: "https://dogwifcoin.org", twitter: "https://x.com/dogwifcoin" } },
    risk: { snipers: { totalPercentage: 4.2 }, insiders: { totalPercentage: 1.1 }, bundlers: { totalPercentage: 8.6 }, top10: 36.2, dev: { percentage: 2.5 }, rugged: false, score: 3 },
    pools: [
      { liquidity: { usd: 1000 }, marketCap: { usd: 50_000 }, price: { usd: 0.00005 }, lpBurn: 0 },
      { liquidity: { usd: 5_900_000 }, marketCap: { usd: 206_948_890 }, price: { usd: 0.2072 }, lpBurn: 99 },
    ],
    events: { "1m": { priceChangePercentage: 0 }, "5m": { priceChangePercentage: -0.04 }, "1h": { priceChangePercentage: 1.54 } },
    holders: 265_525,
    buys: 742_483,
    sells: 706_471,
  };

  it("reads a token's risk, its deepest pool and its short-window moves", () => {
    const t = parseStToken("MINT", token)!;
    expect(t).toMatchObject({ symbol: "WIF", devPct: 2.5, snipersPct: 4.2, insidersPct: 1.1, bundlersPct: 8.6, riskScore: 3, rugged: false, lpBurnPct: 99, liquidityUsd: 5_900_000, priceUsd: 0.2072, holders: 265_525 });
    expect(t.priceChange).toEqual({ "1m": 0, "5m": -0.04, "1h": 1.54 });
    // What it says about itself, for telling its kind: the checked socials first, blanks left out.
    expect(t).toMatchObject({ name: "dogwifhat", website: "https://dogwifcoin.org", twitter: "https://x.com/dogwifcoin" });
    expect(t.description).toBeUndefined();
    expect(parseStToken("MINT", { error: "nope" })).toBeNull();
  });

  it("merges into the token signal: risk fields, distance under the all-time high, and what Jupiter didn't know", () => {
    const f = stFields(parseStToken("MINT", token)!, { holders: null, top10_holders_pct: 40, lp_locked: null }, { priceUsd: 0.8288 });
    expect(f).toMatchObject({ dev_pct: 2.5, snipers_pct: 4.2, risk_score: 3, rugged: false, lp_burn_pct: 99, lp_locked: true, holders: 265_525, price_change_5m_pct: -0.04, ath_drawdown_pct: -75 });
    expect(f.top10_holders_pct).toBeUndefined(); // Jupiter's value stays
  });

  it("reads search hits with their bonding-curve progress", () => {
    const hits = parseStSearch({ status: "success", data: [{ mint: "M1", symbol: "Gary", createdAt: 1, marketCapUsd: 23_592, liquidityUsd: 17_982, holders: 148, launchpad: { curvePercentage: 77.9 }, volume_5m: 17_329, riskScore: 10, market: "pumpfun" }, { name: "no mint" }] });
    expect(hits).toEqual([{ mint: "M1", symbol: "Gary", name: undefined, createdAt: 1, marketCapUsd: 23_592, liquidityUsd: 17_982, holders: 148, curvePct: 77.9, volume5mUsd: 17_329, riskScore: 10, market: "pumpfun" }]);
    expect(parseStSearch(null)).toEqual([]);
  });
});

describe("screener parameters", () => {
  it("map onto the search's own names, ages onto creation times", async () => {
    const { screenerParams } = await import("../src/solanatracker.ts");
    const now = 999_999_990_000; // on a half minute, so the rounding leaves it as is
    const p = screenerParams({ launchpad: "pump.fun", minCurvePct: 80, maxCurvePct: 95, minHolders: 300, maxDevPct: 3, maxBundlersPct: 5, minVolume5mUsd: 5_000, maxAgeMinutes: 60, lpBurned: true, sortBy: "volume_5m" }, now);
    expect(p).toMatchObject({ launchpad: "pumpfun", minCurvePercentage: 80, maxCurvePercentage: 95, minHolders: 300, maxDev: 3, maxBundlerPercentage: 5, minVolume_5m: 5_000, minCreatedAt: now - 3_600_000, lpBurn: 100, sortBy: "volume_5m", sortOrder: "desc", limit: 50 });
    expect(screenerParams({ graduated: true }, now)).toMatchObject({ minGraduatedAt: 1, sortBy: "createdAt" });
  });
});

describe("leaderboards", () => {
  it("reads wallets best first with names; leaves bots out only when asked", async () => {
    const { parseTopWallets } = await import("../src/solanatracker.ts");
    const board = {
      traders: [
        { wallet: "BOT", period: { realized: 6_600_000, tradingDays: 5 }, counts: { trades: 86_567 } },
        { wallet: "KOL1", period: { realized: 137_099, tradingDays: 7 }, identity: { name: "Cented", twitter: "@Cented7" } },
        { wallet: "W2", period: { realized: 50_000, tradingDays: 7 }, counts: { trades: 140 } },
      ],
    };
    expect(parseTopWallets(board).map((r) => r.wallet)).toEqual(["BOT", "KOL1", "W2"]);
    expect(parseTopWallets(board, 300)).toEqual([{ wallet: "KOL1", name: "Cented", pnlUsd: 137_099 }, { wallet: "W2", pnlUsd: 50_000 }]);
    expect(parseTopWallets({})).toEqual([]);
  });
});
