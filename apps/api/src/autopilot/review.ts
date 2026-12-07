import Anthropic from "@anthropic-ai/sdk";
import { AiUnavailableError, GenerationError, MODEL, timeContext } from "../ai/generate.ts";
import { RISK_RULES } from "./plan.ts";
import type { Autopilot, Change, Review, SleeveBacktest } from "./store.ts";

/**
 * The weekly review: how each sleeve did since it started (and over the last month, backtested), what
 * its rules are waiting for, and what to change. It proposes; applying is separate (and for real money
 * always the owner's call).
 */

export interface SleeveReport {
  name: string;
  weightPct: number;
  status: string;
  idea: string;
  daysRunning: number;
  allocationUsd: number;
  equityUsd: number | null;
  returnPct: number | null;
  trades: number;
  openPositions: number;
  /** Rules whose conditions aren't met right now, and anything missing data. */
  waiting: string[];
  backtest30d: SleeveBacktest | null;
}

/** At most this many sleeves are swapped in one review, so a bad week never rebuilds the whole thing. */
export const MAX_REPLACEMENTS = 2;

const reviewTool: Anthropic.Beta.BetaTool = {
  name: "submit_review",
  description: "Submit the review: a summary and one decision per sleeve.",
  input_schema: {
    type: "object",
    properties: {
      summary: { type: "string", description: "Two to four plain sentences for the owner: how the portfolio did this week and what you're changing, if anything." },
      changes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            sleeve: { type: "string", description: "The sleeve's name, exactly." },
            type: { type: "string", enum: ["keep", "replace", "pause", "resume"] },
            why: { type: "string", description: "One sentence, with the numbers behind it." },
            thesis: { type: "string", description: "For replace only: the new strategy idea, complete, in the words a trader would type (market, entry with bar size, size as a percent of the sleeve's money, leverage, stop, target, re-entry)." },
          },
          required: ["sleeve", "type", "why"],
          additionalProperties: false,
        },
      },
    },
    required: ["summary", "changes"],
    additionalProperties: false,
  },
};

const SYSTEM = `You are reviewing a portfolio of trading strategies that Jinx runs for someone on autopilot. Once a week you look at each sleeve and decide: keep it, replace it with a better idea for the same job, pause it, or resume a paused one.

Judge each sleeve on what it was meant to do, not on one week of luck:
- Keep sleeves that work or haven't had a fair chance yet (few days running, conditions plausibly close).
- Replace a sleeve whose rules have almost never fired (nothing traded in its time and the backtest shows few trades), or that keeps losing in a way its idea doesn't explain. The replacement does the same job in the portfolio with an idea that trades more often or fits the market better.
- Pause a sleeve when its market is unsuitable right now; resume one when it fits again.
- Replace at most ${MAX_REPLACEMENTS} sleeves per review. Never touch more than half the portfolio at once.
- Stay inside the risk rules. Never promise returns.
Call submit_review once, with one entry for every sleeve.`;

export function reviewPrompt(a: Autopilot, reports: SleeveReport[]): string {
  return `${timeContext(new Date())}

Goal: $${a.goal.amountUsd.toLocaleString("en-US")}, ${RISK_RULES[a.goal.risk]}${a.goal.focus ? `\nWhat they said: ${a.goal.focus}` : ""}
Mode: ${a.mode === "live" ? "real money" : "practice"}

Sleeves:
${JSON.stringify(reports, null, 1)}

Earlier reviews: ${a.reviews.length ? a.reviews.slice(-3).map((r) => `${new Date(r.at).toISOString().slice(0, 10)}: ${r.summary}`).join(" | ") : "none, this is the first."}`;
}

/** The model's decisions, checked: known sleeves, a thesis for every replace, at most a few replaced. */
export function cleanChanges(a: Autopilot, raw: { sleeve?: string; type?: string; why?: string; thesis?: string }[]): Change[] {
  const live = new Map(a.sleeves.filter((s) => s.status !== "replaced" && s.status !== "failed").map((s) => [s.name.toLowerCase(), s]));
  const out: Change[] = [];
  let replaced = 0;
  for (const r of raw) {
    const s = live.get(String(r.sleeve ?? "").toLowerCase());
    if (!s || out.some((c) => c.sleeve === s.name)) continue;
    let type = (["keep", "replace", "pause", "resume"] as const).find((t) => t === r.type) ?? "keep";
    if (type === "replace" && (!r.thesis || r.thesis.trim().length < 12 || replaced >= MAX_REPLACEMENTS)) type = "keep";
    if (type === "pause" && s.status === "paused") type = "keep";
    if (type === "resume" && s.status !== "paused") type = "keep";
    if (type === "replace") replaced++;
    out.push({ sleeve: s.name, type, why: String(r.why ?? "").trim(), ...(type === "replace" ? { thesis: r.thesis!.trim() } : {}) });
  }
  // Every sleeve gets a line, even one the model skipped.
  for (const s of live.values()) if (!out.some((c) => c.sleeve === s.name)) out.push({ sleeve: s.name, type: "keep", why: "No change." });
  return out;
}

export async function reviewAutopilot(a: Autopilot, reports: SleeveReport[], deps: { client?: Anthropic } = {}): Promise<Review> {
  const client = deps.client ?? new Anthropic();
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: reviewPrompt(a, reports) }];
  try {
    for (let turn = 0; turn < 3; turn++) {
      const r = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 8_000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "medium" },
        system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
        tools: [reviewTool],
        messages,
      });
      const use = r.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use" && b.name === "submit_review");
      if (use) {
        const input = use.input as { summary?: string; changes?: { sleeve?: string; type?: string; why?: string; thesis?: string }[] };
        return { at: Date.now(), summary: String(input.summary ?? "").trim(), changes: cleanChanges(a, Array.isArray(input.changes) ? input.changes : []), applied: false };
      }
      messages.push({ role: "assistant", content: r.content }, { role: "user", content: "Call submit_review with your decisions." });
    }
    throw new GenerationError("The review didn’t come back with decisions.");
  } catch (e) {
    if (e instanceof GenerationError) throw e;
    if (e instanceof Anthropic.APIError || e instanceof Anthropic.APIConnectionError) throw new AiUnavailableError((e as Error).message.slice(0, 120));
    throw e;
  }
}
