import { describe, expect, it } from "vitest";
import { crowdedFade } from "@jinx/strategy/examples";
import { replay, type ReplayFrame } from "../src/index.ts";
import { HOUR, MIN, T0, ZERO_SLIPPAGE } from "./fakes.ts";

const snap = (now: number, fields: Record<string, number | boolean | null>) => ({ asOf: now, fields });

describe("replay", () => {
  it("crowded fade: shorts after the condition holds 60 min, takes profit, re-enters after close", async () => {
    const SOL = "phx:perp:SOL";
    const frames: ReplayFrame[] = [];
    const add = (min: number, rate: number, z: number, px: number) => {
      const now = T0 + min * MIN;
      frames.push({ now, signals: { sol_funding: snap(now, { rate_8h_pct: rate, rate_1h_pct: rate / 8, apr_pct: 0, open_interest_usd: 1e9, oi_zscore_30d: z }) }, quotes: { [SOL]: px } });
    };
    add(0, 0.15, 2.5, 150);
    add(30, 0.15, 2.5, 150);
    add(60, 0.15, 2.5, 150); // met + fired: short
    add(90, 0.12, 2.2, 140);
    add(120, 0.11, 2.1, 136); // −9.3%: take profit
    add(150, 0.01, 1.0, 137); // normalised: close (nothing open)
    // A day later it gets crowded again: cooldown elapsed, reentry after_close.
    add(1_500, 0.2, 3.0, 160);
    add(1_530, 0.2, 3.0, 160);
    add(1_560, 0.2, 3.0, 160);

    const r = await replay(crowdedFade, frames, { allocationUsd: 10_000, slippageBps: ZERO_SLIPPAGE });
    expect(r.fills.map((f) => [f.reason, f.side])).toEqual([
      ["entry", "sell"],
      ["take_profit", "buy"],
      ["entry", "sell"],
    ]);
    const [entry, tp] = r.fills;
    expect(entry!.price).toBe(150);
    expect(entry!.qty).toBeCloseTo(1_600 / 150, 6); // 8% of 10k × 2×
    expect(tp!.realizedPnlUsd).toBeCloseTo((1_600 / 150) * 14 - tp!.feeUsd, 6);
    expect(r.snapshot.positions).toHaveLength(1);
    expect(r.snapshot.positions[0]).toMatchObject({ side: "short", entryPrice: 160, leverage: 2 });
  });

});
