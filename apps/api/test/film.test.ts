import { describe, expect, it } from "vitest";
import type { EngineEvent, Fill } from "@jinx/engine";
import { examples } from "@jinx/strategy/examples";
import { closedTrades, filmData } from "../src/lib/film.ts";

const T0 = Date.parse("2026-10-19T03:14:00Z");
const fill = (o: Partial<Fill> & Pick<Fill, "id" | "positionId" | "side" | "qty" | "price" | "reason" | "ts">): Fill => ({ deploymentId: "d", instrumentKey: "hl:perp:BTC", feeUsd: 0.5, ...o });
const entryEvent = (f: Fill, leverage: number, marginUsd: number): EngineEvent => ({ id: `e-${f.id}`, deploymentId: "d", ts: f.ts, type: "fill", message: "Bought", data: { fill: f, leverage, marginUsd } });

describe("trade films", () => {
  it("reads closed trades from fills, newest first, with leverage and what went in", () => {
    const a1 = fill({ id: "a1", positionId: "A", side: "buy", qty: 0.009357, price: 64120, reason: "entry", ts: T0, intentKey: "s:long_btc:flush:1" });
    const a2 = fill({ id: "a2", positionId: "A", side: "sell", qty: 0.009357, price: 66685, reason: "take_profit", ts: T0 + 151 * 60e3, realizedPnlUsd: 22.23 });
    const b1 = fill({ id: "b1", positionId: "B", side: "sell", qty: 1, price: 100, reason: "entry", ts: T0 + 200 * 60e3, instrumentKey: "hl:perp:SOL", intentKey: "s:back:view:123:hl:perp:SOL:short" });
    // B is still half open: not a film yet.
    const b2 = fill({ id: "b2", positionId: "B", side: "buy", qty: 0.5, price: 98, reason: "stop_loss", ts: T0 + 210 * 60e3, instrumentKey: "hl:perp:SOL", realizedPnlUsd: 1 });
    const trades = closedTrades([a1, a2, b1, b2], [entryEvent(a1, 3, 200)]);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ positionId: "A", side: "long", entry: 64120, exit: 66685, leverage: 3, marginUsd: 200, netUsd: 22.23, feesUsd: 1, reason: "take_profit", actionId: "long_btc", triggerId: "flush" });
  });

  it("an older run's leverage is read from the entry message", () => {
    const a1 = fill({ id: "a1", positionId: "A", side: "buy", qty: 1, price: 100, reason: "entry", ts: T0 });
    const a2 = fill({ id: "a2", positionId: "A", side: "sell", qty: 1, price: 110, reason: "close_action", ts: T0 + 60e3, realizedPnlUsd: 9 });
    const [t] = closedTrades([a1, a2], [{ id: "e", deploymentId: "d", ts: T0, type: "fill", message: "Bought 1 BTC @ 100 (5×), fee $0.50", data: { fill: a1 } }]);
    expect(t).toMatchObject({ leverage: 5, marginUsd: 20 });
  });

  it("says why the trade opened: the app's rule, or the post it backed", async () => {
    const s = examples[0]!;
    const BTC = { kind: "perp", venue: "phoenix", symbol: "BTC", assetClass: "crypto" } as const;
    const base = { positionId: "A", instrumentKey: "phx:perp:BTC", side: "long" as const, entry: 64120, exit: 66685, entryAt: T0, exitAt: T0 + 9e6, netUsd: 22.23, feesUsd: 1.77, leverage: 3, marginUsd: 200, reason: "take_profit" as const };
    const ruled = await filmData({ trade: { ...base, actionId: "long_eth", triggerId: "breakout" }, instrument: BTC, strategy: s, practice: false, events: [], showAmounts: true, rules: { breakout: "When ETH price > $2,600" }, logos: [] });
    expect(ruled.trigger).toMatchObject({ text: "When ETH price > $2,600", kind: "rule" });
    expect(ruled.order).toBe("Long BTC 3× · $200.00");
    expect(ruled.result.pct).toBeCloseTo(11.115, 2);
    expect(ruled.result.rows.map((r) => r[0])).toEqual(["Bought", "Sold", "Held", "Fees"]);
    expect(ruled.path[0]).toBe(64120);
    expect(ruled.path.at(-1)).toBe(66685);
    const posted: EngineEvent = { id: "p", deploymentId: "d", ts: T0 - 2_000, type: "trigger_fired", message: "@trader posted bullish on BTC: “breaking out”", data: { copy: "back" } };
    const backed = await filmData({ trade: { ...base, actionId: "back", triggerId: "view" }, instrument: BTC, strategy: s, practice: true, events: [posted], showAmounts: false, logos: [] });
    expect(backed.trigger).toMatchObject({ text: "@trader posted bullish on BTC: “breaking out”", kind: "post" });
    expect(backed.order).toBe("Long BTC 3×");
    expect(backed.result.rows.map((r) => r[0])).toEqual(["Bought", "Sold", "Held"]);
    expect(backed.practice).toBe(true);
  });
});
