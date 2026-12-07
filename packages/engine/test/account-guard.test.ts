import { describe, expect, it } from "vitest";
import { PaperExecutor, type Executor } from "../src/executor.ts";
import { BTC, FakeMarket, MIN, setup, simpleStrategy, ZERO_SLIPPAGE } from "./fakes.ts";

/** A "live" engine for tests: real-money mode, filled on paper. */
function liveSetup(guard: (o: { deploymentId: string; usd: number | null; leverage: number }) => Promise<string | null>) {
  const market = new FakeMarket();
  const paper = new PaperExecutor({ marketData: market, slippageBps: ZERO_SLIPPAGE });
  const executor: Executor = { mode: "live" as never, execute: (o, now) => paper.execute(o, now) } as Executor;
  const t = setup({ marketData: market, executor, accountGuard: guard });
  return { ...t, market };
}

describe("account limits in the engine", () => {
  it("holds a live open while the owner's account says no, and lets it through once it says yes", async () => {
    const asked: { usd: number | null; leverage: number }[] = [];
    let hold: string | null = "your account's daily loss limit ($200) is reached; new trades wait until tomorrow (UTC)";
    const t = liveSetup(async (o) => (asked.push({ usd: o.usd, leverage: o.leverage }), hold));
    t.market.set(BTC, 100);
    t.signals.set("go", { value: 1 });
    const d = await t.engine.createDeployment({ strategy: simpleStrategy({ instrument: BTC, side: "long", size: { unit: "usd", value: 100 }, leverage: 5 }), allocationUsd: 1_000, mode: "live" });
    await t.engine.tick(d.id);
    expect(await t.engine.getFills(d.id)).toHaveLength(0);
    expect(asked[0]).toEqual({ usd: 100, leverage: 5 });
    expect((await t.engine.getEvents(d.id)).some((e) => e.type === "rejected" && /daily loss limit \(\$200\)/.test(e.message))).toBe(true);
    // The rule stayed live: once the limit allows it, the same rule buys.
    hold = null;
    t.clock.t += MIN;
    await t.engine.tick(d.id);
    expect(await t.engine.getFills(d.id)).toHaveLength(1);
  });

  it("never asks for practice runs", async () => {
    let asked = 0;
    const t = setup({ accountGuard: async () => (asked++, "no") });
    t.market.set(BTC, 100);
    t.signals.set("go", { value: 1 });
    const d = await t.engine.createDeployment({ strategy: simpleStrategy({ instrument: BTC, side: "long", size: { unit: "usd", value: 100 } }), allocationUsd: 1_000 });
    await t.engine.tick(d.id);
    expect(asked).toBe(0);
    expect(await t.engine.getFills(d.id)).toHaveLength(1);
  });
});
