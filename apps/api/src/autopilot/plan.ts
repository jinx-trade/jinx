import Anthropic from "@anthropic-ai/sdk";
import type { Catalog } from "@jinx/venues";
import { AiUnavailableError, GenerationError, generateStrategy, MODEL, timeContext } from "../ai/generate.ts";
import type { Goal, Risk, Sleeve, SleeveBacktest } from "./store.ts";

/**
 * A goal ("$1,000, balanced, crypto and gold") → a portfolio: 3–5 sleeves, each a strategy Jinx drafts
 * the usual way, each backtested over the last month. The planner only decides the mix and writes each
 * sleeve's idea in plain words; the drafting, the markets and the validation are the same as for any
 * strategy someone types in.
 */

export type PlanProgress = (step: { type: "plan" | "draft" | "backtest" | "done" | "warn"; message: string }) => void;
export type SleeveBacktester = (s: Sleeve) => Promise<SleeveBacktest | null>;

export const RISK_RULES: Record<Risk, string> = {
  careful:
    "Careful: capital preservation first. Leverage 2× at most. Every trading sleeve has a stop of 10% of the position or tighter. Only the biggest markets (BTC, ETH, SOL, gold, an index). No prediction markets.",
  balanced:
    "Balanced: steady growth with real limits. Leverage 5× at most. Every trading sleeve has a stop. No sleeve above 35%. Prediction markets at most 20% in total.",
  bold:
    "Bold: higher risk for higher return. Leverage 10× at most. Every trading sleeve still has a stop. No sleeve above 40%. Momentum sleeves on smaller perps and prediction markets allowed, together at most 30%.",
};

/** What Jinx can trade and watch, short enough for the planner. The drafting step knows the details. */
const CAPABILITIES = `Jinx runs strategies from plain-language ideas and can:
- Trade, on Solana from the person's own wallet: perps on Phoenix (crypto majors and alts, plus stocks, indices, commodities and FX: NVDA, TSLA, SPY, QQQ, gold, silver, oil, EURUSD, USDJPY, GBPUSD) and prediction markets on Jupiter. Nothing else: no tokens, spot, lending or yield.
- Watch: prices and price changes; chart indicators on any bar size (RSI, moving averages, MACD, Bollinger Bands, ATR, breakouts to new highs or lows, volume spikes); perp funding and open interest; liquidations; macro series (rates, the VIX, the dollar index, Fear & Greed); the calendar (Fed, CPI, US jobs, ECB, Bank of Japan, Bank of England, earnings); news; prediction-market odds.
- Exit: stops, take-profits, trailing stops and time limits, on every position.
Ideas built from prices, indicators, funding and the calendar can be backtested; news and posts on X can't.`;

const planTool: Anthropic.Beta.BetaTool = {
  name: "propose_portfolio",
  description: "Submit the portfolio: 3 to 5 sleeves whose weights add up to 100.",
  input_schema: {
    type: "object",
    properties: {
      summary: { type: "string", description: "Two or three plain sentences: what the portfolio does and how it fits the goal." },
      sleeves: {
        type: "array",
        minItems: 3,
        maxItems: 5,
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short and distinct, e.g. \"BTC trend\", \"Gold breakout\", \"Fed odds\"." },
            weightPct: { type: "number", description: "Share of the money, whole percent." },
            why: { type: "string", description: "One sentence: the job this sleeve does in the portfolio." },
            idea: {
              type: "string",
              description:
                "The strategy in the words a trader would type into Jinx, complete: the market, when to enter (concrete levels or indicator conditions, with the bar size), the size of each trade as a percent of this sleeve's money, the leverage, the stop and the take-profit or trailing stop, and whether it re-enters after a close. One or two sentences.",
            },
          },
          required: ["name", "weightPct", "why", "idea"],
          additionalProperties: false,
        },
      },
    },
    required: ["summary", "sleeves"],
    additionalProperties: false,
  },
};

const SYSTEM = `You are Jinx's portfolio planner. Someone gives you an amount, a risk level and maybe what they like or want to avoid. You design a small portfolio of strategies that Jinx will run for them from their own wallet, and review every week.

${CAPABILITIES}

How to build it:
- Each sleeve trades a different market (two sleeves on the same market would fight over one position).
- 3 to 5 sleeves that do different jobs, so they don't all win or lose together: e.g. a trend follower on a major, a mean-reversion or dip buyer, a macro or calendar-aware trade, something uncorrelated with crypto (gold, FX, an index), and, if the risk level allows it, a prediction market.
- Each sleeve must be able to trade within weeks, not wait for a once-a-year event: its entry should be something that happens regularly (an RSI dip on the 4h, a breakout to a 20-day high, a funding extreme), and it re-enters after a position closes.
- Prefer ideas that can be backtested (prices, indicators, funding, calendar). At most one sleeve may rely on news.
- Size each trade so the sleeve's money covers it, and keep every leverage and stop inside the risk rules. Every trading sleeve has a stop.
- Respect what the person said they want or don't want.
- Weights are whole percents and add up to 100. No sleeve under 10%.
- Never promise returns.

Call propose_portfolio once with the portfolio.`;

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/** The planner's sleeves, cleaned: 3–5, distinct names, whole weights that add up to 100 (largest remainder). */
export function normalizeSleeves(raw: { name: string; weightPct: number; why: string; idea: string }[], amountUsd: number) {
  const seen = new Set<string>();
  const rows = raw
    .filter((r) => r && typeof r.idea === "string" && r.idea.trim().length > 10 && Number(r.weightPct) > 0)
    .slice(0, 5)
    .map((r) => {
      let name = String(r.name || "Sleeve").trim().slice(0, 40);
      for (let i = 2; seen.has(name.toLowerCase()); i++) name = `${String(r.name).trim().slice(0, 36)} ${i}`;
      seen.add(name.toLowerCase());
      return { name, weight: Number(r.weightPct), why: String(r.why ?? "").trim(), idea: r.idea.trim() };
    });
  const total = rows.reduce((n, r) => n + r.weight, 0);
  const exact = rows.map((r) => (r.weight / total) * 100);
  const whole = exact.map(Math.floor);
  let left = 100 - whole.reduce((n, w) => n + w, 0);
  for (const i of exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0]).map(([, i]) => i)) {
    if (left <= 0) break;
    whole[i]!++;
    left--;
  }
  return rows.map((r, i) => ({ name: r.name, weightPct: whole[i]!, why: r.why, idea: r.idea, allocationUsd: Math.round((amountUsd * whole[i]!) / 100) }));
}

/** What the drafter is asked for one sleeve: the planner's idea, with the sleeve's own money and the risk rules. */
export function sleeveThesis(goal: Goal, s: { name: string; idea: string; allocationUsd: number }): string {
  return `${s.idea}\n\n(This is the "${s.name}" sleeve of a portfolio Jinx runs on autopilot. It has ${usd(s.allocationUsd)} of its own: size trades as a percent of the account. Risk rules: ${RISK_RULES[goal.risk]})`;
}

async function proposePortfolio(goal: Goal, client: Anthropic): Promise<{ summary: string; sleeves: { name: string; weightPct: number; why: string; idea: string }[] }> {
  const ask = `${timeContext(new Date())}\n\nAmount: ${usd(goal.amountUsd)}\nRisk level: ${RISK_RULES[goal.risk]}\n${goal.focus?.trim() ? `What they said: ${goal.focus.trim()}` : "They didn't say what they like: choose a sensible spread."}`;
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: ask }];
  for (let turn = 0; turn < 3; turn++) {
    const r = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8_000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium" },
      system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
      tools: [planTool],
      messages,
    });
    if (r.stop_reason === "refusal") throw new GenerationError("The planner declined this goal.");
    const use = r.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use" && b.name === "propose_portfolio");
    if (use) {
      const input = use.input as { summary?: string; sleeves?: { name: string; weightPct: number; why: string; idea: string }[] };
      if (Array.isArray(input.sleeves) && input.sleeves.length >= 2) return { summary: String(input.summary ?? ""), sleeves: input.sleeves };
      messages.push({ role: "assistant", content: r.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, is_error: true, content: "Give 3 to 5 sleeves." }] });
      continue;
    }
    messages.push({ role: "assistant", content: r.content }, { role: "user", content: "Call propose_portfolio with the portfolio." });
  }
  throw new GenerationError("The planner didn't come back with a portfolio.");
}

/** Run `fn` over `xs`, at most `n` at a time, keeping order. */
async function pool<T, R>(xs: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => {
    while (next < xs.length) {
      const i = next++;
      out[i] = await fn(xs[i]!, i);
    }
  }));
  return out;
}

export async function planAutopilot(
  goal: Goal,
  deps: { catalog: Catalog; client?: Anthropic; backtest?: SleeveBacktester; onProgress?: PlanProgress }
): Promise<{ summary: string; sleeves: Sleeve[] }> {
  const progress = deps.onProgress ?? (() => {});
  const client = deps.client ?? new Anthropic();
  progress({ type: "plan", message: `Designing a ${goal.risk} portfolio for ${usd(goal.amountUsd)}` });
  let proposal;
  try {
    proposal = await proposePortfolio(goal, client);
  } catch (e) {
    if (e instanceof GenerationError) throw e;
    if (e instanceof Anthropic.APIError || e instanceof Anthropic.APIConnectionError) throw new AiUnavailableError((e as Error).message.slice(0, 120));
    throw e;
  }
  const planned = normalizeSleeves(proposal.sleeves, goal.amountUsd);
  progress({ type: "plan", message: `${planned.length} strategies: ${planned.map((s) => `${s.name} ${s.weightPct}%`).join(", ")}` });

  // Each sleeve drafted like any idea someone types in: real markets, validated rules.
  const drafted = await pool(planned, 3, async (p) => {
    progress({ type: "draft", message: `Drafting “${p.name}”` });
    try {
      const thesis = sleeveThesis(goal, p);
      const r = await generateStrategy(thesis, { catalog: deps.catalog, client: deps.client });
      return { ...p, thesis: p.idea, strategy: { ...r.strategy, name: r.strategy.name || p.name }, rationale: r.rationale } as const;
    } catch (e) {
      if (e instanceof AiUnavailableError) throw e;
      progress({ type: "warn", message: `Couldn’t draft “${p.name}”: ${(e as Error).message}` });
      return null;
    }
  });
  const ok = drafted.filter((x): x is NonNullable<typeof x> => x != null);
  if (ok.length < 2) throw new GenerationError("Couldn’t draft enough of the portfolio. Try again, or change the goal.");
  // A sleeve that couldn't be drafted gives its share to the others.
  const kept = normalizeSleeves(ok.map((s) => ({ name: s.name, weightPct: s.weightPct, why: s.why, idea: s.idea })), goal.amountUsd);

  const sleeves: Sleeve[] = ok.map((s, i) => ({ name: s.name, weightPct: kept[i]!.weightPct, allocationUsd: kept[i]!.allocationUsd, why: s.why, thesis: s.thesis, strategy: s.strategy, rationale: s.rationale, backtest: null }));
  if (deps.backtest) {
    await pool(sleeves, 3, async (s) => {
      progress({ type: "backtest", message: `Backtesting “${s.name}” over the last 30 days` });
      s.backtest = await deps.backtest!(s).catch(() => null);
    });
  }
  progress({ type: "done", message: "Portfolio ready" });
  return { summary: proposal.summary, sleeves };
}
