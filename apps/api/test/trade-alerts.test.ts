import { describe, expect, it } from "vitest";
import { SITE_URL } from "../src/lib/brand.ts";
import type { EngineEvent } from "@jinx/engine";
import { alertPrefsOf, buyText, DEFAULT_PREFS, missText, problemText, sellText, statusText, TradeAlerts, type AlertPrefs } from "../src/lib/trade-alerts.ts";

const SOL = { kind: "perp", venue: "phoenix", symbol: "SOL", assetClass: "crypto" };
const YES = { kind: "outcome", venue: "jupiter", market: "POLY-1", outcome: "YES", question: "Fed cut in December?" };
let n = 0;
const ev = (type: EngineEvent["type"], message: string, data: unknown, deploymentId = "d1", ts = 1_000): EngineEvent => ({ id: `e${++n}`, deploymentId, ts, type, message, data } as EngineEvent);
const fill = (o: Record<string, unknown>) => ({ id: "f", deploymentId: "d1", positionId: "p", instrumentKey: "phx:perp:SOL", side: "buy", qty: 1, price: 100, feeUsd: 0.1, reason: "entry", ts: 1, ...o });

describe("trade alerts: the messages", () => {
  it("a new trade says what, how much, at what price and why", () => {
    expect(buyText(ev("fill", "", { fill: fill({}), instrument: SOL, leverage: 3, marginUsd: 100 }), "SOL broke $100")).toBe("Long SOL · $100 at 3×\nat $100\nWhy: SOL broke $100");
    expect(buyText(ev("fill", "", { fill: fill({ side: "sell" }), instrument: SOL, leverage: 1, marginUsd: 50 }), null)).toBe("Short SOL · $50.00\nat $100");
    expect(buyText(ev("fill", "", { fill: fill({ instrumentKey: "jup:outcome:POLY-1:YES", qty: 40, price: 0.25 }), instrument: YES, marginUsd: 10 }), null)).toMatch(/^Bought YES/);
  });

  it("a closed trade says why and what it made, in dollars and percent", () => {
    expect(sellText(ev("fill", "", { fill: fill({ side: "sell", reason: "take_profit", qty: 0.5, price: 120, realizedPnlUsd: 10 }), instrument: SOL, entryPrice: 100, closesAll: false }))).toBe(
      "Closed part of SOL · take profit\n+$10.00 (+20%) at $120",
    );
    expect(sellText(ev("fill", "", { fill: fill({ side: "sell", reason: "stop_loss", qty: 1, price: 90, realizedPnlUsd: -10 }), instrument: SOL, entryPrice: 100, closesAll: true }))).toBe(
      "Closed SOL · stop loss\n−$10.00 (−10%) at $90",
    );
    expect(sellText(ev("fill", "", { fill: fill({ side: "sell", reason: "resolved", qty: 40, price: 1, realizedPnlUsd: 30 }), instrument: YES, entryPrice: 0.25, closesAll: true }))).toMatch(/^Sold YES .* · the market resolved\n\+\$30\.00 \(\+300%\)/);
  });

  it("only real problems: a failed order and unreadable data, never a filter doing its job or one slow read", () => {
    expect(missText(ev("rejected", "Didn’t open SOL: not enough USDC on Phoenix", { intentKey: "k", reasons: ["…"] }))).toBe("Didn’t open SOL: not enough USDC on Phoenix");
    expect(missText(ev("rejected", "Skipped: outside trading hours", { intentKey: "k", filtered: true }))).toBeNull();
    expect(problemText(ev("warning", "Signal \"p\" failed: Jinx can't read posts on X right now. This rule waits until it can.", { signalId: "p" }))).toBe("Jinx can't read posts on X right now. This rule waits until it can.");
    expect(problemText(ev("warning", "Signal \"p\" failed: timed out after 10000 ms", { signalId: "p" }))).toBeNull();
    expect(statusText(ev("status", "Deployment paused", { from: "running", to: "paused" }))).toBe("Paused");
    expect(statusText(ev("status", "Deployment running", { from: "paused", to: "running" }))).toBe("Running again");
    expect(statusText(ev("status", "Started", { to: "running" }))).toBeNull();
  });
});

describe("trade alerts: who gets what", () => {
  function setup(prefs: Partial<AlertPrefs> = {}, mode = "live") {
    const sent: { user: string; text: string; link?: { url: string } }[] = [];
    let listener: (e: EngineEvent) => void = () => {};
    const engine = {
      subscribe: (l: (e: EngineEvent) => void) => ((listener = l), () => {}),
      getSnapshot: async (id: string) => ({ deployment: { id, mode, strategy: { name: "SOL breakout" } }, positions: [], unrealizedPnlUsd: 0 }),
      listDeployments: async () => [],
      getFills: async () => [],
    } as never;
    const ta = new TradeAlerts({
      engine,
      ownerOf: (id) => (id === "d1" ? "u1" : null),
      send: async (user, text, link) => (sent.push({ user, text, link }), true),
      prefsOf: () => ({ ...DEFAULT_PREFS, ...prefs }),
      now: () => 10_000,
    });
    return { ta, sent };
  }

  it("sends the owner their trade with the trigger behind it and a link to the run", async () => {
    const { ta, sent } = setup();
    await ta.onEvent(ev("trigger_fired", "SOL price crossed above $100", {}, "d1", 900));
    await ta.onEvent(ev("fill", "", { fill: fill({}), instrument: SOL, leverage: 2, marginUsd: 50 }));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.user).toBe("u1");
    expect(sent[0]!.text).toBe("SOL breakout\nLong SOL · $50.00 at 2×\nat $100\nWhy: SOL price crossed above $100");
    expect(sent[0]!.link?.url).toBe(`${SITE_URL}/run?id=d1`);
  });

  it("follows each person's choices, says Practice on pretend runs, and sends a repeated problem once an hour", async () => {
    const off = setup({ trades: false });
    await off.ta.onEvent(ev("fill", "", { fill: fill({}), instrument: SOL, marginUsd: 10 }));
    expect(off.sent).toHaveLength(0);
    const practice = setup({}, "paper");
    await practice.ta.onEvent(ev("fill", "", { fill: fill({}), instrument: SOL, marginUsd: 10 }));
    expect(practice.sent[0]!.text).toMatch(/^Practice · SOL breakout\n/);
    const noPractice = setup({ practice: false }, "paper");
    await noPractice.ta.onEvent(ev("fill", "", { fill: fill({}), instrument: SOL, marginUsd: 10 }));
    expect(noPractice.sent).toHaveLength(0);
    const p = setup();
    for (let i = 0; i < 3; i++) await p.ta.onEvent(ev("rejected", "Didn’t open SOL: not enough USDC on Phoenix", { intentKey: "k" }));
    expect(p.sent).toHaveLength(1);
    await p.ta.onEvent(ev("fill", "", { fill: fill({}), instrument: SOL, marginUsd: 10 }, "someone-else"));
    expect(p.sent).toHaveLength(1);
  });

  it("choices are kept per person, with defaults for what they haven't chosen", () => {
    const kv = new Map([["alertprefs:u1", JSON.stringify({ daily: true, trades: false })]]);
    expect(alertPrefsOf({ kvGet: (k) => kv.get(k) ?? null }, "u1")).toEqual({ ...DEFAULT_PREFS, daily: true, trades: false });
    expect(alertPrefsOf({ kvGet: () => null }, "u2")).toEqual(DEFAULT_PREFS);
  });

  it("the morning summary counts yesterday's trades and result", async () => {
    const sent: string[] = [];
    const now = Date.parse("2026-10-21T08:03:00Z");
    const ta = new TradeAlerts({
      engine: {
        subscribe: () => () => {},
        listDeployments: async () => [{ id: "d1", mode: "live", status: "running" }],
        getFills: async () => [
          { reason: "entry", ts: now - 3_600_000 },
          { reason: "take_profit", ts: now - 1_800_000, realizedPnlUsd: 12.4 },
          { reason: "entry", ts: now - 3 * 86_400_000 },
        ],
        getSnapshot: async () => ({ positions: [{}], unrealizedPnlUsd: 3.1 }),
      } as never,
      ownerOf: () => "u1",
      send: async (_u, text) => (sent.push(text), true),
      prefsOf: () => ({ ...DEFAULT_PREFS, daily: true }),
      linkedUsers: () => ["u1"],
      deploymentsOf: () => new Set(["d1"]),
    });
    await ta.daily(now);
    await ta.daily(now + 60_000);
    expect(sent).toEqual(["Your last 24 hours on Jinx\n1 opened · 1 closed · +$12.40 realized\n1 open position · +$3.10 on them now · 1 run running"]);
  });
});
