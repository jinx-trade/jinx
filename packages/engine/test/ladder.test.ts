import { describe, expect, it } from "vitest";
import { MIN, setup, simpleStrategy } from "./fakes.ts";
import { BTC } from "./fakes.ts";

async function opened(exits: Record<string, unknown>) {
  const t = setup();
  t.market.set(BTC, 100);
  t.signals.set("go", { value: 1 });
  const d = await t.engine.createDeployment({ strategy: simpleStrategy({ instrument: BTC, side: "long", size: { unit: "usd", value: 1_000 }, leverage: 1, exits }), allocationUsd: 10_000 });
  await t.engine.tick(d.id);
  const at = async (px: number) => {
    t.clock.t += MIN;
    t.market.set(BTC, px);
    await t.engine.tick(d.id);
    return (await t.engine.getSnapshot(d.id))!;
  };
  return { ...t, d, at };
}

describe("take-profit ladders", () => {
  it("sells each rung's share of the position as opened, once, and moves the stop to break-even after the first", async () => {
    const t = await opened({ takeProfits: [{ at: { pct: 100 }, sell: 0.5 }, { at: { pct: 400 }, sell: 0.5 }], breakevenAfterTp: true });
    const q0 = (await t.engine.getSnapshot(t.d.id))!.positions[0]!.qty;
    let s = await t.at(150);
    expect(s.positions[0]!.qty).toBeCloseTo(q0, 9);
    s = await t.at(210);
    expect(s.positions[0]!.qty).toBeCloseTo(q0 / 2, 6);
    expect(s.positions[0]!.exits.stopLoss).toEqual({ price: 100 });
    // Back at 210 again: the rung already sold, nothing more goes.
    s = await t.at(205);
    expect(s.positions[0]!.qty).toBeCloseTo(q0 / 2, 6);
    // Falls to entry: the break-even stop sells the rest.
    s = await t.at(99);
    expect(s.positions).toHaveLength(0);
    const fills = (await t.engine.getFills(t.d.id)).map((f) => f.reason);
    expect(fills).toEqual(["entry", "take_profit", "stop_loss"]);
  });

  it("the last rung sells whatever is left when the rungs add up to the whole; otherwise the rest rides", async () => {
    const whole = await opened({ takeProfits: [{ at: { pct: 50 }, sell: 0.5 }, { at: { pct: 100 }, sell: 0.5 }] });
    await whole.at(160);
    expect((await whole.at(205)).positions).toHaveLength(0);
    const part = await opened({ takeProfits: [{ at: { pct: 50 }, sell: 0.3 }, { at: { pct: 100 }, sell: 0.3 }] });
    const q0 = (await part.engine.getSnapshot(part.d.id))!.positions[0]!.qty;
    await part.at(160);
    const s = await part.at(205);
    expect(s.positions[0]!.qty).toBeCloseTo(q0 * 0.4, 6);
  });

  it("a trailing stop with trailingFromPct waits until the price is up that far", async () => {
    const t = await opened({ trailingStopPct: 20, trailingFromPct: 50 });
    let s = await t.at(130);
    s = await t.at(104); // down 20% from the 130 peak, but it never got to +50%: still open
    expect(s.positions).toHaveLength(1);
    s = await t.at(160); // armed
    s = await t.at(127); // 20% under 160
    expect(s.positions).toHaveLength(0);
  });

  it("refuses rungs that sell more than the position, or go down", async () => {
    const { defineStrategy } = await import("@jinx/strategy");
    const bad = (takeProfits: unknown) =>
      defineStrategy({ ...simpleStrategy({ instrument: BTC, side: "long", size: { unit: "usd", value: 10 }, exits: { takeProfits } }), id: "x" } as never);
    expect(() => bad([{ at: { pct: 100 }, sell: 0.7 }, { at: { pct: 200 }, sell: 0.7 }])).toThrow(/at most 100%/);
    expect(() => bad([{ at: { pct: 200 }, sell: 0.5 }, { at: { pct: 100 }, sell: 0.5 }])).toThrow(/lowest level to the highest/);
  });
});

describe("market-cap exits", () => {
  it("turns market-cap levels into prices when the token is bought, from its market cap and the fill price", async () => {
    const { defineStrategy } = await import("@jinx/strategy");
    const { replay } = await import("../src/index.ts");
    const { T0, ZERO_SLIPPAGE } = await import("./fakes.ts");
    const MINT = "TokenA11111111111111111111111111111111111111";
    const key = `sol:token:${MINT}`;
    const s = defineStrategy({
      schemaVersion: 1, id: "mcap", name: "mcap", thesis: "buy now, half at $200k mcap, rest at $400k, stop at $50k", signals: [{ id: "pos", kind: "position", params: {} }], triggers: [{ id: "now", when: { op: "eq", left: { value: 1 }, right: { value: 1 } }, maxFires: 1 }],
      actions: [{ id: "buy", on: ["now"], type: "open", instrument: { kind: "token", chain: "solana", mint: MINT, quote: "SOL", route: "auto", assetClass: "crypto" }, side: "long", size: { unit: "usd", value: 100 },
        exits: { takeProfits: [{ at: { mcap: 200_000 }, sell: 0.5 }, { at: { mcap: 400_000 }, sell: 0.5 }], stopLoss: { mcap: 50_000 } } }],
    } as never);
    const facts = { liquidity_usd: 50_000, top10_holders_pct: 10, mint_authority_revoked: true, freeze_authority_revoked: true, age_minutes: 60, dev_sold_pct: 0, market_cap_usd: 100_000 };
    const f = (m: number, px: number) => ({ now: T0 + m * MIN, signals: {}, quotes: { [key]: px } });
    const r = await replay(s, [f(0, 1), f(1, 2.05), f(2, 4.1)], { slippageBps: ZERO_SLIPPAGE, tokenFacts: { [MINT]: facts } });
    expect(r.fills.map((x) => x.reason)).toEqual(["entry", "take_profit", "take_profit"]);
  });

  it("refuses market-cap levels on anything but a Solana token", async () => {
    const { defineStrategy } = await import("@jinx/strategy");
    expect(() =>
      defineStrategy({ ...simpleStrategy({ instrument: BTC, side: "long", size: { unit: "usd", value: 10 }, exits: { stopLoss: { mcap: 1_000_000 } } }), id: "y" } as never),
    ).toThrow(/Solana tokens only/);
  });
});

describe("buying more on dips", () => {
  it("adds its multiple of the first buy at each rung, once, measured from the first buy; the entry becomes the average", async () => {
    const t = await opened({ buyMore: [{ at: { pct: 30 }, add: 1 }, { at: { pct: 50 }, add: 2 }] });
    const p0 = (await t.engine.getSnapshot(t.d.id))!.positions[0]!;
    let s = await t.at(80);
    expect(s.positions[0]!.qty).toBeCloseTo(p0.qty, 9);
    s = await t.at(70);
    expect(s.positions).toHaveLength(1);
    expect(s.positions[0]!.qty).toBeCloseTo(p0.qty + 1000 / 70, 6);
    expect(s.positions[0]!.entryPrice).toBeCloseTo(2000 / (p0.qty + 1000 / 70), 6);
    s = await t.at(65); // the second rung is −50% from the FIRST buy (100), not from the new average
    expect(s.positions[0]!.qty).toBeCloseTo(p0.qty + 1000 / 70, 6);
    s = await t.at(50);
    expect(s.positions[0]!.qty).toBeCloseTo(p0.qty + 1000 / 70 + 2000 / 50, 6);
    expect(s.positions[0]!.sizeUsd).toBeCloseTo(4000, 6);
    const reasons = (await t.engine.getFills(t.d.id)).map((f) => f.reason);
    expect(reasons).toEqual(["entry", "entry", "entry"]);
  });

  it("a ladder sells its share of the whole position after buying more", async () => {
    const t = await opened({ buyMore: [{ at: { pct: 50 }, add: 1 }], takeProfits: [{ at: { pct: 20 }, sell: 0.5 }] });
    await t.at(50);
    const before = (await t.engine.getSnapshot(t.d.id))!.positions[0]!;
    // average entry 66.67 → +20% is 80
    const s = await t.at(81);
    expect(s.positions[0]!.qty).toBeCloseTo(before.qty / 2, 6);
  });

  it("skips a rung it can't pay for, and says so", async () => {
    const t = await opened({ buyMore: [{ at: { pct: 30 }, add: 10 }] });
    const s = await t.at(69);
    expect(s.positions[0]!.sizeUsd).toBeCloseTo(1000, 6);
    expect((await t.engine.getEvents(t.d.id)).some((e) => e.type === "rejected" && /Didn’t buy more/.test(e.message))).toBe(true);
  });
});

describe("token-health exits", () => {
  it("sells a token when its liquidity falls by half since the buy, or holders thin out", async () => {
    const { defineStrategy } = await import("@jinx/strategy");
    const { replay } = await import("../src/index.ts");
    const { T0, ZERO_SLIPPAGE } = await import("./fakes.ts");
    const MINT = "TokenA11111111111111111111111111111111111111";
    const key = `sol:token:${MINT}`;
    const s = defineStrategy({
      schemaVersion: 1, id: "health", name: "health", thesis: "buy now, sell if liquidity halves", signals: [{ id: "pos", kind: "position", params: {} }],
      triggers: [{ id: "now", when: { op: "eq", left: { value: 1 }, right: { value: 1 } }, maxFires: 1 }],
      actions: [{ id: "buy", on: ["now"], type: "open", instrument: { kind: "token", chain: "solana", mint: MINT, quote: "SOL", route: "auto", assetClass: "crypto" }, side: "long", size: { unit: "usd", value: 100 }, exits: { sellIf: { liquidityDropPct: 50, top10AbovePct: 60 } } }],
    } as never);
    let liq = 80_000;
    const base = { top10_holders_pct: 20, mint_authority_revoked: true, freeze_authority_revoked: true, age_minutes: 60, dev_sold_pct: 0, holders: 500 };
    const tokenFacts = { getTokenFacts: async () => ({ ...base, liquidity_usd: liq }) };
    const f = (m: number) => ({ now: T0 + m * MIN, signals: {}, quotes: { [key]: 1 } });
    const frames = [f(0), f(1), f(2), f(3)];
    let i = 0;
    const r = await replay(s, frames, { slippageBps: ZERO_SLIPPAGE, tokenFacts: { getTokenFacts: async (m: string, o?: { sizeUsd?: number }) => { if (i++ >= 3) liq = 30_000; return tokenFacts.getTokenFacts(); } } as never });
    expect(r.fills.map((x) => x.reason)).toEqual(["entry", "token_health"]);
    expect(r.events.some((e) => e.type === "trigger_fired" && /liquidity fell \d+% since the buy/.test(e.message))).toBe(true);
  });
});

describe("day rules", () => {
  const perp = (symbol: string) => ({ kind: "perp" as const, venue: "phoenix" as const, symbol, assetClass: "crypto" as const });
  const symbols = ["BTC", "ETH", "SOL"];
  const always = [{ id: "now", when: { op: "eq", left: { value: 1 }, right: { value: 1 } }, maxFires: 1 }];
  const opens = symbols.map((sym) => ({ id: `buy_${sym.toLowerCase()}`, on: ["now"], type: "open", instrument: perp(sym), side: "long", size: { unit: "usd", value: 10 } }));
  const quotes = Object.fromEntries(symbols.map((sym) => [`phx:perp:${sym}`, 100]));

  it("opens at most maxOpensPerDay new positions a day", async () => {
    const { defineStrategy } = await import("@jinx/strategy");
    const { replay } = await import("../src/index.ts");
    const { T0, ZERO_SLIPPAGE } = await import("./fakes.ts");
    const s = defineStrategy({
      schemaVersion: 1, id: "cap", name: "three longs, 2 a day", thesis: "go long BTC, ETH and SOL, at most 2 new positions a day", signals: [{ id: "pos", kind: "position", params: {} }], triggers: always, risk: { maxOpensPerDay: 2 },
      actions: opens,
    } as never);
    const r = await replay(s, [{ now: T0, signals: {}, quotes }, { now: T0 + MIN, signals: {}, quotes }], { slippageBps: ZERO_SLIPPAGE });
    expect(r.fills.filter((f) => f.reason === "entry")).toHaveLength(2);
    expect(r.events.some((e) => e.type === "warning" && /2 new positions already/.test(e.message))).toBe(true);
  });

  it("holds new entries outside trading hours", async () => {
    const { defineStrategy } = await import("@jinx/strategy");
    const { replay } = await import("../src/index.ts");
    const { ZERO_SLIPPAGE } = await import("./fakes.ts");
    const night = Date.parse("2026-10-20T03:00:00Z");
    const s = defineStrategy({
      schemaVersion: 1, id: "hours", name: "day trader", thesis: "go long BTC, only 9 to 17 UTC", signals: [{ id: "pos", kind: "position", params: {} }], triggers: always, risk: { tradingHours: { from: "09:00", to: "17:00", tz: "UTC" } },
      actions: [opens[0]],
    } as never);
    const r = await replay(s, [{ now: night, signals: {}, quotes }, { now: night + MIN, signals: {}, quotes }], { slippageBps: ZERO_SLIPPAGE });
    expect(r.fills).toHaveLength(0);
    expect(r.events.some((e) => e.type === "warning" && /outside its trading hours/.test(e.message))).toBe(true);
  });
});

describe("holder and risk data", () => {
  it("filters on dev, snipers, bundlers and risk score; unknown data is a skip", async () => {
    const { tokenFilterMiss } = await import("@jinx/strategy");
    const base = { top10_holders_pct: 20, age_minutes: 30 };
    const f = { maxDevPct: 3, maxSnipersPct: 10, maxBundlersPct: 5, maxRiskScore: 4 };
    expect(tokenFilterMiss(f, { ...base, dev_pct: 1, snipers_pct: 2, insiders_pct: 0, bundlers_pct: 1, risk_score: 2 })).toBeNull();
    expect(tokenFilterMiss(f, { ...base, dev_pct: 6, snipers_pct: 2, bundlers_pct: 1, risk_score: 2 })).toMatch(/the dev holds 6%, over 3%/);
    expect(tokenFilterMiss(f, { ...base, dev_pct: 1, snipers_pct: 2, bundlers_pct: 9, risk_score: 2 })).toMatch(/bundlers hold 9%/);
    expect(tokenFilterMiss(f, { ...base, dev_pct: 1, snipers_pct: 2, bundlers_pct: 1, risk_score: 8 })).toMatch(/risk score is 8\/10/);
    expect(tokenFilterMiss(f, { ...base })).toMatch(/isn't known/);
  });

  it("sells when the dev sells most of what they held at the buy", async () => {
    const { tokenHealthMiss } = await import("../src/tick.ts");
    const p = { exits: { sellIf: { devSellsPct: 50, rugged: true } }, entryDevPct: 4 } as never;
    const facts = { liquidity_usd: 1, top10_holders_pct: 20, mint_authority_revoked: true, freeze_authority_revoked: true, age_minutes: 1, dev_sold_pct: 0 };
    expect(tokenHealthMiss(p, { ...facts, dev_pct: 3 })).toBeNull();
    expect(tokenHealthMiss(p, { ...facts, dev_pct: 1 })).toMatch(/the dev sold 75%/);
    expect(tokenHealthMiss(p, { ...facts, dev_pct: 4, rugged: true })).toMatch(/rugged/);
  });
});
