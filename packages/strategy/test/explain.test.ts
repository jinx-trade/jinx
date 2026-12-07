import { describe, expect, it } from "vitest";
import { checkClauses, defineStrategy, evaluate, explainRule, initialState, type EvalState, type Strategy } from "../src/index.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 9, 25, 12, 0, 0);
const BTC = { kind: "perp", venue: "hyperliquid", symbol: "BTC", assetClass: "crypto" } as const;

const strat = (when: unknown, trigger: Record<string, unknown> = {}, open: Record<string, unknown> = {}): Strategy =>
  defineStrategy({
    schemaVersion: 1, id: "why", name: "why", thesis: "t",
    signals: [
      { id: "ta", kind: "indicator", params: { instrument: BTC, interval: "4h" } },
      { id: "px", kind: "price", params: { instrument: BTC } },
    ],
    triggers: [{ id: "entry", when, ...trigger }],
    actions: [{ id: "buy", type: "open", on: ["entry"], instrument: BTC, side: "long", size: { unit: "usd", value: 100 }, exits: { stopLoss: { pct: 5 } }, ...open }],
  } as never);

function run(s: Strategy) {
  let state: EvalState = initialState(s);
  return (now: number, fields: Record<string, Record<string, number | null>>, positions: { actionId: string; instrumentKey: string; sizeUsd: number }[] = []) => {
    const signals = Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, { asOf: now, fields: f }]));
    const r = evaluate(s, { now, equityUsd: 1000, signals, positions }, state);
    state = r.state;
    const lookup = (ref: string) => { const [sid, f] = ref.split("."); return fields[sid!]?.[f!] ?? null; };
    return { r, why: (holding: string[] = [], actionFires: Record<string, number> = {}) => explainRule(s, s.triggers[0]!, r.triggers[0], lookup, now, { holding: new Set(holding), actionFires }) };
  };
}

const rsiUnder30 = { op: "lt", left: { ref: "ta.rsi_14" }, right: { value: 30 } };
const priceOver = { op: "gt", left: { ref: "px.price" }, right: { value: 100_000 } };

describe("checkClauses", () => {
  const lookup = (v: Record<string, number | boolean | null>) => (ref: string) => v[ref] ?? null;

  it("checks each top-level condition with its live value and target", () => {
    const c = checkClauses({ op: "and", args: [rsiUnder30, priceOver] } as never, lookup({ "ta.rsi_14": 38.4, "px.price": 101_000 }));
    expect(c).toEqual([
      { index: 0, op: "lt", ok: false, now: 38.4, target: 30, ref: "ta.rsi_14" },
      { index: 1, op: "gt", ok: true, now: 101_000, target: 100_000, ref: "px.price" },
    ]);
  });

  it("says when a crossing is already past its line", () => {
    const cross = { op: "crosses_above", left: { ref: "px.price" }, right: { ref: "ta.sma_200" } };
    expect(checkClauses(cross as never, lookup({ "px.price": 105, "ta.sma_200": 100 }))[0]).toMatchObject({ ok: false, past: true, now: 105, target: 100 });
    expect(checkClauses(cross as never, lookup({ "px.price": 95, "ta.sma_200": 100 }))[0]).not.toHaveProperty("past");
    expect(checkClauses(cross as never, lookup({ "px.price": 95 }))[0]!.ok).toBeNull();
  });

  it("reads between ranges and flags", () => {
    const [b] = checkClauses({ op: "between", value: { ref: "ta.rsi_14" }, min: { value: 40 }, max: { value: 60 } } as never, lookup({ "ta.rsi_14": 70 }));
    expect(b).toMatchObject({ ok: false, now: 70, range: [40, 60] });
    const [f] = checkClauses({ op: "is", ref: "px.open", value: true } as never, lookup({ "px.open": false }));
    expect(f).toMatchObject({ ok: false, now: false });
  });
});

describe("explainRule", () => {
  it("counts the conditions still open, and names missing data", () => {
    const tick = run(strat({ op: "and", args: [rsiUnder30, priceOver] }));
    expect(tick(T0, { ta: { rsi_14: 38 }, px: { price: 101_000 } }).why().wait).toEqual({ kind: "conditions", open: 1 });
    expect(tick(T0 + MIN, { px: { price: 101_000 } }).why().wait).toEqual({ kind: "no_data", refs: ["ta.rsi_14"] });
  });

  it("explains a timer, a cooldown and a rule that has to re-arm", () => {
    const timer = run(strat(rsiUnder30, { forMinutes: 30 }));
    timer(T0, { ta: { rsi_14: 25 } });
    expect(timer(T0 + 12 * MIN, { ta: { rsi_14: 25 } }).why().wait).toEqual({ kind: "timer", heldMin: 12, needMin: 30 });

    const cool = run(strat(rsiUnder30, { cooldownMinutes: 60 }));
    expect(cool(T0, { ta: { rsi_14: 25 } }).r.triggers[0]!.fired).toBe(true);
    cool(T0 + MIN, { ta: { rsi_14: 35 } });
    expect(cool(T0 + 2 * MIN, { ta: { rsi_14: 25 } }).why().wait).toEqual({ kind: "cooldown", until: T0 + 60 * MIN });

    const again = run(strat(rsiUnder30));
    again(T0, { ta: { rsi_14: 25 } });
    expect(again(T0 + MIN, { ta: { rsi_14: 24 } }).why().wait).toEqual({ kind: "rearm" });
  });

  it("says a rule is held by its own open position, or only buys once", () => {
    const tick = run(strat(rsiUnder30));
    tick(T0, { ta: { rsi_14: 25 } });
    expect(tick(T0 + MIN, { ta: { rsi_14: 25 } }).why(["buy"]).wait).toEqual({ kind: "holding" });

    const once = run(strat(rsiUnder30, {}, { reentry: "never" }));
    once(T0, { ta: { rsi_14: 25 } });
    expect(once(T0 + MIN, { ta: { rsi_14: 25 } }).why([], { buy: 1 }).wait).toEqual({ kind: "bought_once" });
  });

  it("knows when a rule has fired as often as it may", () => {
    const tick = run(strat(rsiUnder30, { maxFires: 1 }));
    tick(T0, { ta: { rsi_14: 25 } });
    tick(T0 + MIN, { ta: { rsi_14: 35 } });
    expect(tick(T0 + 2 * MIN, { ta: { rsi_14: 25 } }).why().wait).toEqual({ kind: "done", fires: 1 });
  });

  it("evaluate reports when a rule became true and last fired", () => {
    const tick = run(strat(rsiUnder30));
    const { r } = tick(T0, { ta: { rsi_14: 25 } });
    expect(r.triggers[0]).toMatchObject({ since: T0, lastFiredAt: T0, fires: 1 });
  });
});
