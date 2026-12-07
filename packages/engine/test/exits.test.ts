import { describe, expect, it } from "vitest";
import type { Level } from "@jinx/strategy";
import { exitReason, levelMovePct } from "../src/positions.ts";
import type { Position } from "../src/types.ts";
import { BTC, HOUR, MIN, setup, simpleStrategy, YES } from "./fakes.ts";
import { defineStrategy } from "@jinx/strategy";

const pos = (side: "long" | "short", leverage: number, mark: number, exits: { stopLoss?: Level; takeProfit?: Level }): Position =>
  ({ side, leverage, entryPrice: 100, markPrice: mark, peakPrice: mark, openedAt: 0, exits }) as unknown as Position;

describe("position-based exits (percent of the money put in)", () => {
  it("a 20% stop at 20× fires at a 1% price move against the position, not before", () => {
    const sl = { stopLoss: { positionPct: 20 } };
    expect(exitReason(pos("long", 20, 99.1, sl), 1)).toBeNull();
    expect(exitReason(pos("long", 20, 99, sl), 1)).toBe("stop_loss");
    expect(exitReason(pos("short", 20, 100.9, sl), 1)).toBeNull();
    expect(exitReason(pos("short", 20, 101, sl), 1)).toBe("stop_loss");
  });

  it("a take-profit on the position scales the same way", () => {
    const tp = { takeProfit: { positionPct: 50 } };
    expect(exitReason(pos("long", 10, 104.9, tp), 1)).toBeNull();
    expect(exitReason(pos("long", 10, 105, tp), 1)).toBe("take_profit");
  });

  it("without leverage it is the same as a price move; price levels are untouched by leverage", () => {
    expect(levelMovePct({ positionPct: 20 }, 1)).toBe(20);
    expect(levelMovePct({ pct: 20 }, 20)).toBe(20);
    expect(levelMovePct({ price: 90 }, 20)).toBeNull();
    expect(exitReason(pos("long", 1, 80, { stopLoss: { positionPct: 20 } }), 1)).toBe("stop_loss");
    expect(exitReason(pos("long", 20, 99, { stopLoss: { pct: 20 } }), 1)).toBeNull();
  });
});

describe("a run with nothing left to do", () => {
  it("stops by itself once its one trade has closed", async () => {
    const t = setup();
    t.market.set(BTC, 100);
    t.signals.set("go", { value: 1 });
    const d = await t.engine.createDeployment({ strategy: simpleStrategy({ instrument: BTC, side: "long", size: { unit: "usd", value: 100 }, leverage: 1, exits: { stopLoss: { pct: 10 } } }), allocationUsd: 1_000 });
    await t.engine.tick(d.id);
    expect((await t.engine.getSnapshot(d.id))!.positions).toHaveLength(1);
    t.clock.t += MIN; t.market.set(BTC, 85); await t.engine.tick(d.id); // the stop
    const snap = (await t.engine.getSnapshot(d.id))!;
    expect(snap.positions).toHaveLength(0);
    expect(snap.deployment.status).toBe("stopped");
    expect((await t.engine.getEvents(d.id)).some((e) => /Finished: its trades are closed/.test(e.message))).toBe(true);
  });

  it("keeps running while a rule can open again", async () => {
    const t = setup();
    t.market.set(BTC, 100);
    t.signals.set("go", { value: 1 });
    const d = await t.engine.createDeployment({ strategy: simpleStrategy({ instrument: BTC, side: "long", size: { unit: "usd", value: 100 }, leverage: 1, reentry: "after_close", exits: { stopLoss: { pct: 10 } } }), allocationUsd: 1_000 });
    await t.engine.tick(d.id);
    t.clock.t += MIN; t.market.set(BTC, 85); await t.engine.tick(d.id);
    expect((await t.engine.getSnapshot(d.id))!.deployment.status).toBe("running");
  });

  it("keeps running before it has traded at all", async () => {
    const t = setup();
    t.market.set(BTC, 100);
    t.signals.set("go", { value: 0 });
    const d = await t.engine.createDeployment({ strategy: simpleStrategy({ instrument: BTC, side: "long", size: { unit: "usd", value: 100 } }), allocationUsd: 1_000 });
    await t.engine.tick(d.id);
    expect((await t.engine.getSnapshot(d.id))!.deployment.status).toBe("running");
  });

  /** "Back United if Como score first": one game, one bet, maybe never. */
  const comeback = (params: Record<string, unknown>, when?: unknown) =>
    defineStrategy({
      schemaVersion: 1,
      id: "comeback",
      name: "Back United if Como score first",
      thesis: "test",
      signals: [
        { id: "m", kind: "match", params: { league: "ucl", team: "Manchester United", ...params } },
        { id: "go", kind: "macro", params: { series: "GO" } },
      ],
      triggers: [{ id: "first", when: (when ?? { op: "is", ref: "m.opponent_scored_first", value: true }) as never, maxFires: 1 }],
      actions: [{ id: "back_united", type: "open", on: ["first"], instrument: YES, side: "long", size: { unit: "usd", value: 100 } } as never],
    });
  const game = (minutesToKickoff: number, finished: boolean) => ({ minutes_to_kickoff: minutesToKickoff, finished, live: !finished && minutesToKickoff < 0, opponent_scored_first: false });

  it("stops when its match is over and what it waited for never happened", async () => {
    const t = setup();
    t.market.set(YES, 0.3);
    t.signals.set("m", game(-60, false));
    const d = await t.engine.createDeployment({ strategy: comeback({ opponent: "Como" }), allocationUsd: 1_000 });
    await t.engine.tick(d.id);
    expect((await t.engine.getSnapshot(d.id))!.deployment.status).toBe("running");
    // Full time, but not long enough after kick-off for a rule on the result to have had its turn.
    t.clock.t += HOUR; t.signals.set("m", game(-120, true)); await t.engine.tick(d.id);
    expect((await t.engine.getSnapshot(d.id))!.deployment.status).toBe("running");
    t.clock.t += HOUR; t.signals.set("m", game(-200, true)); await t.engine.tick(d.id);
    expect((await t.engine.getSnapshot(d.id))!.deployment.status).toBe("stopped");
    expect((await t.engine.getEvents(d.id)).some((e) => /match is over and what it waited for didn’t happen/.test(e.message))).toBe(true);
  });

  it("stops days after a pinned date even without a reading", async () => {
    const t = setup();
    t.market.set(YES, 0.3);
    const d = await t.engine.createDeployment({ strategy: comeback({ date: "2026-10-08" }), allocationUsd: 1_000 });
    await t.engine.tick(d.id);
    expect((await t.engine.getSnapshot(d.id))!.deployment.status).toBe("stopped");
  });

  it("keeps running on a team's next game, or when another condition could still open", async () => {
    const t = setup();
    t.market.set(YES, 0.3);
    t.signals.set("m", game(-200, true));
    const next = await t.engine.createDeployment({ strategy: comeback({}), allocationUsd: 1_000 });
    await t.engine.tick(next.id);
    expect((await t.engine.getSnapshot(next.id))!.deployment.status).toBe("running");
    const either = await t.engine.createDeployment({
      strategy: comeback({ opponent: "Como" }, { op: "or", args: [{ op: "is", ref: "m.opponent_scored_first", value: true }, { op: "gt", left: { ref: "go.value" }, right: { value: 5 } }] }),
      allocationUsd: 1_000,
    });
    await t.engine.tick(either.id);
    expect((await t.engine.getSnapshot(either.id))!.deployment.status).toBe("running");
  });

  it("keeps running while its bet is open, even after the match", async () => {
    const t = setup();
    t.market.set(YES, 0.3);
    t.signals.set("m", { ...game(-40, false), opponent_scored_first: true });
    const d = await t.engine.createDeployment({ strategy: comeback({ opponent: "Como" }), allocationUsd: 1_000 });
    await t.engine.tick(d.id);
    expect((await t.engine.getSnapshot(d.id))!.positions).toHaveLength(1);
    t.clock.t += 3 * HOUR; t.signals.set("m", { ...game(-220, true), opponent_scored_first: true }); await t.engine.tick(d.id);
    expect((await t.engine.getSnapshot(d.id))!.deployment.status).toBe("running");
  });
});
