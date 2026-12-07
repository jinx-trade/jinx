import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { Catalog } from "@jinx/venues";
import { examples } from "@jinx/strategy/examples";
import { normalizeSleeves, planAutopilot, sleeveThesis } from "../src/autopilot/plan.ts";
import { cleanChanges, MAX_REPLACEMENTS } from "../src/autopilot/review.ts";
import { AutopilotStore, type Autopilot } from "../src/autopilot/store.ts";

const catalog: Catalog = { async list() { return []; } };
const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input }) as unknown as Anthropic.Beta.BetaContentBlock;

/** Answers by request: the planner gets a portfolio, each draft gets a strategy. */
function fakeClient(sleeves: { name: string; weightPct: number; why: string; idea: string }[]) {
  const asked: string[] = [];
  const good = examples.find((s) => s.id === "crowded-fade")!;
  const client = {
    beta: {
      messages: {
        create: async (req: { tools: { name: string }[]; messages: { content: unknown }[] }) => {
          const tool = req.tools[0]!.name;
          asked.push(tool);
          if (tool === "propose_portfolio") return { stop_reason: "tool_use", content: [toolUse("p", "propose_portfolio", { summary: "A spread.", sleeves })] };
          const text = JSON.stringify(req.messages[0]!.content);
          return { stop_reason: "tool_use", content: [toolUse("s", "submit_strategy", { strategy: { ...good, name: text.includes("Gold") ? "Gold breakout" : good.name }, rationale: "ok" })] };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, asked };
}

const autopilot = (over: Partial<Autopilot> = {}): Autopilot => ({
  id: "a1", userId: "u1", goal: { amountUsd: 1000, risk: "balanced" }, mode: "paper", status: "running", summary: "", reviews: [], autoApply: true, createdAt: 0,
  sleeves: ["BTC trend", "Gold breakout", "ETH dips", "USDC yield"].map((name) => ({ name, weightPct: 25, allocationUsd: 250, why: "", thesis: "", strategy: examples[0]!, rationale: "", backtest: null, status: "running" as const, deploymentId: name })),
  ...over,
});

describe("normalizeSleeves", () => {
  it("makes whole weights that add up to 100, splits the money, and keeps names distinct", () => {
    const s = normalizeSleeves([
      { name: "BTC", weightPct: 33.3, why: "a", idea: "Long BTC on a 4h RSI dip under 30" },
      { name: "BTC", weightPct: 33.3, why: "b", idea: "Long gold on a breakout to a 20-day high" },
      { name: "Yield", weightPct: 33.4, why: "c", idea: "Lend all of it as USDC on Kamino" },
      { name: "junk", weightPct: 0, why: "", idea: "nothing" },
    ], 1000);
    expect(s.map((x) => x.weightPct).reduce((a, b) => a + b, 0)).toBe(100);
    expect(s.map((x) => x.name)).toEqual(["BTC", "BTC 2", "Yield"]);
    expect(s.map((x) => x.allocationUsd)).toEqual([330, 330, 340]);
  });

  it("tells each sleeve's draft its own money and the risk rules", () => {
    const t = sleeveThesis({ amountUsd: 1000, risk: "careful" }, { name: "BTC trend", idea: "Long BTC above the 50-day", allocationUsd: 300 });
    expect(t).toMatch(/"BTC trend" sleeve/);
    expect(t).toMatch(/\$300 of its own/);
    expect(t).toMatch(/Leverage 2× at most/);
  });
});

describe("planAutopilot", () => {
  it("plans, drafts each sleeve and backtests it", async () => {
    const { client, asked } = fakeClient([
      { name: "BTC trend", weightPct: 40, why: "core", idea: "Long BTC 3x on a 4h close above the 50 SMA, 10% stop" },
      { name: "Gold breakout", weightPct: 35, why: "hedge", idea: "Long Gold 2x on a new 20-day high, 6% stop" },
      { name: "USDC yield", weightPct: 25, why: "ballast", idea: "Lend all of this sleeve's USDC on Kamino" },
    ]);
    const steps: string[] = [];
    const plan = await planAutopilot({ amountUsd: 2000, risk: "balanced" }, { catalog, client, backtest: async () => ({ days: 30, returnPct: 1.5, maxDrawdownPct: 2, trades: 3, winRatePct: 66, quality: "full", note: "" }), onProgress: (p) => steps.push(p.type) });
    expect(asked.filter((t) => t === "propose_portfolio")).toHaveLength(1);
    expect(asked.filter((t) => t === "search_markets")).toHaveLength(3);
    expect(plan.summary).toBe("A spread.");
    expect(plan.sleeves.map((s) => [s.name, s.weightPct, s.allocationUsd])).toEqual([["BTC trend", 40, 800], ["Gold breakout", 35, 700], ["USDC yield", 25, 500]]);
    expect(plan.sleeves[1]!.strategy.name).toBe("Gold breakout");
    expect(plan.sleeves.every((s) => s.backtest?.trades === 3)).toBe(true);
    expect(steps).toEqual(expect.arrayContaining(["plan", "draft", "backtest", "done"]));
  });
});

describe("cleanChanges", () => {
  it("keeps only known sleeves, needs a thesis to replace, caps replacements and fills in the rest", () => {
    const a = autopilot();
    const ch = cleanChanges(a, [
      { sleeve: "btc trend", type: "replace", why: "never fired", thesis: "Long BTC on a 1h RSI dip under 30 instead" },
      { sleeve: "Gold breakout", type: "replace", why: "no thesis" },
      { sleeve: "ETH dips", type: "replace", why: "x", thesis: "Long ETH when funding turns negative" },
      { sleeve: "USDC yield", type: "replace", why: "over the cap", thesis: "Lend on Jupiter instead of Kamino" },
      { sleeve: "Nope", type: "pause", why: "unknown" },
    ]);
    expect(ch.find((c) => c.sleeve === "BTC trend")).toMatchObject({ type: "replace", thesis: expect.stringMatching(/1h RSI/) });
    expect(ch.find((c) => c.sleeve === "Gold breakout")!.type).toBe("keep");
    expect(ch.filter((c) => c.type === "replace")).toHaveLength(MAX_REPLACEMENTS);
    expect(ch.find((c) => c.sleeve === "USDC yield")!.type).toBe("keep");
    expect(ch).toHaveLength(4);
  });

  it("won't pause what's paused or resume what's running", () => {
    const a = autopilot();
    a.sleeves[0]!.status = "paused";
    const ch = cleanChanges(a, [{ sleeve: "BTC trend", type: "pause", why: "" }, { sleeve: "Gold breakout", type: "resume", why: "" }]);
    expect(ch.find((c) => c.sleeve === "BTC trend")!.type).toBe("keep");
    expect(ch.find((c) => c.sleeve === "Gold breakout")!.type).toBe("keep");
  });
});

describe("AutopilotStore", () => {
  it("stores, lists per user and finds due reviews", () => {
    const store = new AutopilotStore(join(mkdtempSync(join(tmpdir(), "ap-")), "a.db"));
    store.put(autopilot({ id: "x", nextReviewAt: 1000, createdAt: Date.now() }));
    store.put(autopilot({ id: "y", status: "draft", createdAt: Date.now() }));
    expect(store.get("x")!.sleeves).toHaveLength(4);
    expect(store.ofUser("u1").map((a) => a.id).sort()).toEqual(["x", "y"]);
    expect(store.due(2000).map((a) => a.id)).toEqual(["x"]);
    expect(store.due(500)).toEqual([]);
    expect(store.plansSince("u1", Date.now() - 60_000)).toBe(2);
  });
});
