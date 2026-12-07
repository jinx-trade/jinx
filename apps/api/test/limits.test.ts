import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Accounts } from "../src/lib/accounts.ts";
import { AccountLimitsService } from "../src/lib/limits.ts";

const NOW = Date.UTC(2026, 9, 19, 15, 0, 0);
const MIN = 60_000;
type Run = { id: string; owner: string; mode: "live" | "paper"; status: string; equity: number; realized: number; unrealized: number; fills: { positionId: string; reason: string; realizedPnlUsd?: number; ts: number }[] };

function setup(runs: Run[]) {
  const accounts = new Accounts(join(mkdtempSync(join(tmpdir(), "jinx-lim-")), "a.db"));
  const killed: string[] = [];
  const engine = {
    listDeployments: async () => runs.map((r) => ({ id: r.id, mode: r.mode, status: r.status })),
    getSnapshot: async (id: string) => {
      const r = runs.find((x) => x.id === id)!;
      return { equityUsd: r.equity, realizedPnlUsd: r.realized, unrealizedPnlUsd: r.unrealized };
    },
    getFills: async (id: string) => runs.find((x) => x.id === id)!.fills,
    kill: async (id: string) => {
      killed.push(id);
      runs.find((x) => x.id === id)!.status = "killed";
    },
  };
  let now = NOW;
  const svc = new AccountLimitsService({ accounts, engine: engine as never, ownerOf: (id) => runs.find((r) => r.id === id)?.owner, now: () => now });
  return { svc, killed, runs, tick: (ms: number) => (now += ms) };
}
const close = (positionId: string, pnl: number, ts: number) => ({ positionId, reason: "take_profit", realizedPnlUsd: pnl, ts });

describe("account limits", () => {
  it("does nothing until the person sets limits", async () => {
    const { svc } = setup([{ id: "a", owner: "u", mode: "live", status: "running", equity: 500, realized: -400, unrealized: -100, fills: [close("p", -400, NOW - MIN)] }]);
    expect(await svc.guard({ deploymentId: "a", usd: 10_000, leverage: 1000 })).toBeNull();
    expect((await svc.usage("u")).limits).toBeNull();
  });

  it("checks each trade's size and leverage", async () => {
    const { svc } = setup([{ id: "a", owner: "u", mode: "live", status: "running", equity: 1000, realized: 0, unrealized: 0, fills: [] }]);
    await svc.set("u", { maxTradeUsd: 200, maxLeverage: 20 });
    expect(await svc.guard({ deploymentId: "a", usd: 150, leverage: 10 })).toBeNull();
    expect(await svc.guard({ deploymentId: "a", usd: 250, leverage: 10 })).toMatch(/\$250, over your account's limit of \$200/);
    expect(await svc.guard({ deploymentId: "a", usd: 50, leverage: 100 })).toMatch(/100× is over your account's 20×/);
  });

  it("stops new trades once today's losses reach the limit, across every live run, and not on yesterday's", async () => {
    const yesterday = NOW - 20 * 60 * MIN;
    const runs: Run[] = [
      { id: "a", owner: "u", mode: "live", status: "running", equity: 600, realized: -250, unrealized: -60, fills: [close("p1", -150, NOW - 30 * MIN), close("p0", -100, yesterday)] },
      { id: "b", owner: "u", mode: "live", status: "running", equity: 400, realized: 0, unrealized: 0, fills: [] },
      { id: "c", owner: "someone", mode: "live", status: "running", equity: 400, realized: -900, unrealized: 0, fills: [close("x", -900, NOW - MIN)] },
      { id: "d", owner: "u", mode: "paper", status: "running", equity: 400, realized: -900, unrealized: 0, fills: [close("y", -900, NOW - MIN)] },
    ];
    const { svc } = setup(runs);
    await svc.set("u", { dailyLossUsd: 250 });
    let u = await svc.usage("u");
    expect(u.todayPnlUsd).toBe(-210); // −150 closed today, −60 open; yesterday's −100, other people's and practice don't count
    expect(u.breached).toBeNull();
    await svc.set("u", { dailyLossUsd: 200 });
    expect(await svc.guard({ deploymentId: "b", usd: 10, leverage: 1 })).toMatch(/daily loss limit \(\$200\) is reached/);
    // As a share: $210 of the $1,210 there was at the start of the day is 17%.
    await svc.set("u", { dailyLossPct: 20 });
    expect((await svc.usage("u")).breached).toBeNull();
    await svc.set("u", { dailyLossPct: 15 });
    expect((await svc.usage("u")).breached).toMatch(/daily loss limit \(15%\)/);
  });

  it("counts total losses from when the limit was set", async () => {
    const runs: Run[] = [{ id: "a", owner: "u", mode: "live", status: "running", equity: 1000, realized: -300, unrealized: 0, fills: [] }];
    const { svc, tick } = setup(runs);
    await svc.set("u", { totalLossUsd: 100 });
    expect((await svc.usage("u")).breached).toBeNull(); // the −300 from before doesn't count
    runs[0]!.realized = -420;
    tick(20_000);
    expect((await svc.usage("u")).sinceSetPnlUsd).toBe(-120);
    expect((await svc.usage("u")).breached).toMatch(/total loss limit \(\$100\)/);
  });

  it("pauses after a losing streak, until the pause is over", async () => {
    const runs: Run[] = [{ id: "a", owner: "u", mode: "live", status: "running", equity: 1000, realized: 0, unrealized: 0, fills: [close("w", 20, NOW - 50 * MIN), close("l1", -5, NOW - 30 * MIN), close("l2", -5, NOW - 20 * MIN), close("l3", -5, NOW - 10 * MIN)] }];
    const { svc, tick } = setup(runs);
    await svc.set("u", { streak: { losses: 3, pauseMinutes: 60 } });
    const u = await svc.usage("u");
    expect(u.losingStreak).toBe(3);
    expect(u.breached).toMatch(/3 losing trades in a row/);
    tick(55 * MIN);
    expect((await svc.usage("u")).breached).toBeNull();
  });

  it("with close, shuts every live run once when a loss limit is reached; the stop button does it any time", async () => {
    const runs: Run[] = [
      { id: "a", owner: "u", mode: "live", status: "running", equity: 500, realized: -300, unrealized: 0, fills: [close("p", -300, NOW - MIN)] },
      { id: "b", owner: "u", mode: "live", status: "paused", equity: 500, realized: 0, unrealized: 0, fills: [] },
      { id: "c", owner: "u", mode: "live", status: "stopped", equity: 0, realized: 0, unrealized: 0, fills: [] },
      { id: "d", owner: "other", mode: "live", status: "running", equity: 500, realized: 0, unrealized: 0, fills: [] },
    ];
    const { svc, killed } = setup(runs);
    await svc.set("u", { dailyLossUsd: 200, onBreach: "close" });
    await svc.sweep();
    expect(killed.sort()).toEqual(["a", "b"]);
    await svc.sweep();
    expect(killed).toHaveLength(2); // once a day
    runs[0]!.status = "running";
    expect(await svc.stopAll("u")).toBe(1);
  });
});
