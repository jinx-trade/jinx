import { describe, expect, it } from "vitest";
import type { OutcomeInstrument } from "@jinx/strategy";
import type { ExecutionResult, OrderRequest } from "../src/index.ts";
import { MIN, setup, simpleStrategy } from "./fakes.ts";

const JUP: OutcomeInstrument = { kind: "outcome", venue: "jupiter", market: "POLY-1", outcome: "YES" };

async function opened(exits: Record<string, unknown> = {}, closesAt?: number, over: Parameters<typeof setup>[0] = {}) {
  const t = setup(over);
  t.market.set(JUP, { price: 0.5, ...(closesAt ? { closesAt } : {}) });
  t.signals.set("go", { value: 1 });
  const d = await t.engine.createDeployment({ strategy: simpleStrategy({ instrument: JUP, side: "long", size: { unit: "usd", value: 100 }, exits }), allocationUsd: 1_000 });
  await t.engine.tick(d.id);
  expect((await t.engine.getSnapshot(d.id))!.positions).toHaveLength(1);
  return { ...t, d };
}

describe("prediction outcomes", () => {
  it("a resolved win is paid out at $1 a contract with no fee (paper)", async () => {
    const t = await opened();
    t.clock.t += MIN;
    t.market.set(JUP, { price: 1, settled: true });
    await t.engine.tick(t.d.id);
    const fills = await t.engine.getFills(t.d.id);
    expect(fills).toHaveLength(2);
    expect(fills[1]).toMatchObject({ reason: "resolved", price: 1, feeUsd: 0 });
    expect(fills[1]!.realizedPnlUsd).toBeCloseTo(fills[0]!.qty * (1 - fills[0]!.price), 6);
    expect((await t.engine.getSnapshot(t.d.id))!.positions).toHaveLength(0);
  });

  it("a resolved loss is booked at $0, even though the price is 0", async () => {
    const t = await opened({ stopLoss: { prob: 0.2 } });
    t.clock.t += MIN;
    t.market.set(JUP, { price: 0, settled: true });
    await t.engine.tick(t.d.id);
    const fills = await t.engine.getFills(t.d.id);
    expect(fills[1]).toMatchObject({ reason: "resolved", price: 0 });
  });

  it("sells before the market stops trading when the strategy says so", async () => {
    const t = await opened({ closeBeforeEndMinutes: 60 }, undefined);
    const closesAt = t.clock.t + 3 * 60 * MIN;
    t.market.set(JUP, { price: 0.55, closesAt });
    t.clock.t += MIN;
    await t.engine.tick(t.d.id);
    expect(await t.engine.getFills(t.d.id)).toHaveLength(1);
    t.clock.t = closesAt - 59 * MIN;
    await t.engine.tick(t.d.id);
    const fills = await t.engine.getFills(t.d.id);
    expect(fills).toHaveLength(2);
    expect(fills[1]!.reason).toBe("time_exit");
  });

  it("doesn't buy into a market that has resolved or is about to close", async () => {
    const t = setup();
    t.signals.set("go", { value: 1 });
    t.market.set(JUP, { price: 1, settled: true });
    const d = await t.engine.createDeployment({ strategy: simpleStrategy({ instrument: JUP, side: "long", size: { unit: "usd", value: 100 } }), allocationUsd: 1_000 });
    await t.engine.tick(d.id);
    expect(await t.engine.getFills(d.id)).toHaveLength(0);
    const t2 = setup();
    t2.signals.set("go", { value: 1 });
    t2.market.set(JUP, { price: 0.4, closesAt: t2.clock.t + 30 * MIN });
    const d2 = await t2.engine.createDeployment({ strategy: simpleStrategy({ instrument: JUP, side: "long", size: { unit: "usd", value: 100 }, exits: { closeBeforeEndMinutes: 60 } }), allocationUsd: 1_000 });
    await t2.engine.tick(d2.id);
    expect(await t2.engine.getFills(d2.id)).toHaveLength(0);
  });

  it("live: a resolved market goes to the executor as a close (it claims), not booked by the engine", async () => {
    const calls: OrderRequest[] = [];
    const executor = {
      mode: "live" as const,
      async execute(req: OrderRequest): Promise<ExecutionResult> {
        calls.push(req);
        if (req.phase === "open") return { status: "filled", qty: 200, price: 0.5, markPrice: 0.5, feeUsd: 0.5, builderFeeUsd: 0, slippageBps: 0, venueId: "POS1" };
        return { status: "filled", qty: req.qty!, price: 1, markPrice: 1, feeUsd: 0, builderFeeUsd: 0, slippageBps: 0 };
      },
    };
    const t = await opened({}, undefined, { executor });
    t.clock.t += MIN;
    t.market.set(JUP, { price: 1, settled: true });
    await t.engine.tick(t.d.id);
    expect(calls.map((c) => c.phase)).toEqual(["open", "close"]);
    expect(calls[1]!.position?.venueId).toBe("POS1");
    expect((await t.engine.getFills(t.d.id))[1]).toMatchObject({ reason: "resolved", price: 1 });
  });
});
