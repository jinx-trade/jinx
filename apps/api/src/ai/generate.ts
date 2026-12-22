import Anthropic from "@anthropic-ai/sdk";
import { scopeProblems, validateStrategy, type Issue, type Strategy } from "@jinx/strategy";
import type { Catalog, Product } from "@jinx/venues";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { templateStrategy } from "./template.ts";
import { refineByRules } from "./refine.ts";

export const MODEL = "claude-opus-5-5";
const MAX_TURNS = 10;
// What a draft may trade: Phoenix perps and Jupiter prediction markets, both on Solana.
const PRODUCTS: Product[] = ["perps", "predictions"];

export interface GenerateResult {
  strategy: Strategy;
  warnings: Issue[];
  rationale: string;
  source: "claude" | "template";
  notes: string[];
}

export type Progress = (step: { type: "search" | "submit" | "invalid" | "thinking" | "fallback"; message: string }) => void;

/** A picture the idea comes with: a chart someone marked up, or a screenshot of a trade call. */
export interface IdeaImage {
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  /** Base64, without the data: prefix. */
  data: string;
}

/** How to read a picture, sent with it (not in the cached system prompt, which stays the same for every draft). */
const IMAGE_GUIDE = `The user attached a picture. It is one of:
- A price chart, often marked up. Find the market from the ticker or title (then confirm it with search_markets) and the bar size from the timeframe label. Read prices from the axis and from any price labels on the right edge: a label printed next to a drawn line is that line's exact price, so prefer it over estimating from position. Drawn horizontal lines, boxes and zones are levels; a line under the price is usually support (an entry or a stop), above it resistance (a target or a breakout entry). Arrows and text on the chart say what the person intends. Indicators shown under the chart (RSI, MACD, moving averages) can become indicator conditions.
- A screenshot of a trade idea: a post, a message or a call with an entry, targets and a stop. Use exactly those numbers.
Turn what you see into rules with the real levels: a price signal (or an indicator signal at the chart's bar size) with conditions at those prices, a stop at the invalidation level, take-profits at the targets. Use what the user wrote too; where it disagrees with the picture, the words win.
In the rationale, list the levels you read and where each came from (e.g. "Read from the chart: support 3,850 (label), target 4,120 (label), stop under 3,790 (estimated from the axis)"), so they can check them. If you can't read a level with confidence, say so and choose the more cautious value. Never guess a market you can't identify: if the picture doesn't show it and the user didn't say, ask for it in the rationale and use the most likely one only if it is clearly shown.`;

export class GenerationError extends Error {}

/**
 * Claude can't be reached (out of credits, key rejected, outage) and the idea couldn't be read
 * without it. The person is told plainly and nothing is drafted.
 */
export class AiUnavailableError extends GenerationError {
  readonly reason: string;
  /** `unread`: what the sentence reader said when it couldn't draft the idea either. */
  constructor(reason: string, unread?: string) {
    super(unread ? `Jinx's AI can't draft right now, so only plain sentences work. ${unread}` : "Jinx's AI can't draft right now. Nothing was created. Try again in a few minutes.");
    this.reason = reason;
  }
}

/** Whether Claude answered last time, so the operator hears about an outage once and when it's over. */
let outage: { reason: string; since: number } | null = null;
let onOutage: ((e: { down: boolean; reason: string; since: number }) => void) | null = null;
export const aiStatus = () => (outage ? { ok: false as const, ...outage } : { ok: true as const });
export function onAiOutage(fn: typeof onOutage) {
  onOutage = fn;
}
function markDown(reason: string) {
  if (outage) return;
  outage = { reason, since: Date.now() };
  onOutage?.({ down: true, ...outage });
}
function markUp() {
  if (!outage) return;
  const was = outage;
  outage = null;
  onOutage?.({ down: false, ...was });
}

const tools: Anthropic.Beta.BetaTool[] = [
  {
    name: "search_markets",
    description:
      "Search the markets Jinx trades, both on Solana: Phoenix perps and Jupiter prediction markets. Returns real instruments (exact perp symbols, prediction market ids and outcomes) plus price, volume and liquidity. Use it before referencing any instrument.",
    input_schema: {
      type: "object",
      properties: {
        product: { type: "string", enum: [...PRODUCTS], description: "perps (Phoenix perps on Solana: crypto, stocks, commodities, FX) | predictions (Jupiter prediction markets on Solana, tradable; Polymarket, watch-only odds)" },
        query: { type: "string", description: "Symbol, name or keywords, e.g. SOL, NVDA, gold, fed cut, ETH" },
        limit: { type: "integer", description: "Max results (default 8)" },
      },
      required: ["product", "query"],
      additionalProperties: false,
    },
  },
  {
    name: "submit_strategy",
    description:
      "Submit the final strategy document. It is validated against the schema; on errors you get the exact problems back and should resubmit a corrected version.",
    input_schema: {
      type: "object",
      properties: {
        strategy: { type: "object", description: "The complete strategy document (schemaVersion 1)." },
        rationale: { type: "string", description: "2–4 sentences: how the graph expresses the thesis, and what would invalidate it." },
      },
      required: ["strategy", "rationale"],
    },
  },
];

export function hasCredentials(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE);
}

async function runSearch(catalog: Catalog, input: { product?: string; query?: string; limit?: number }) {
  const product = PRODUCTS.includes(input.product as Product) ? (input.product as Product) : "perps";
  const rows = await catalog.list(product, { search: input.query ?? "", limit: Math.min(input.limit ?? 8, 15) });
  return rows.map((r) => ({
    label: r.label,
    name: r.name,
    instrument: r.instrument,
    price: r.price,
    change24hPct: r.change24hPct,
    volume24hUsd: r.volume24hUsd,
    liquidityUsd: r.liquidityUsd,
    meta: r.meta,
  }));
}

/**
 * Thesis → validated strategy. Uses Claude with two tools (market search and
 * a validating submit) so instruments are real and the output always passes
 * the schema. Without credentials a strict sentence reader (template.ts) drafts what it can
 * read in full and refuses the rest; it also steps in when the API is unavailable.
 */
export async function generateStrategy(
  thesis: string,
  deps: { catalog: Catalog; client?: Anthropic; onProgress?: Progress; images?: IdeaImage[] },
  edit?: { base: Strategy; instruction: string }
): Promise<GenerateResult> {
  const progress = deps.onProgress ?? (() => {});
  if (!deps.client && !hasCredentials()) {
    if (edit) {
      progress({ type: "fallback", message: "Applying the change without Claude" });
      return refineByRules(edit.base, edit.instruction);
    }
    if (deps.images?.length) throw new AiUnavailableError("no Anthropic credentials (a picture needs the AI to read it)");
    progress({ type: "fallback", message: "Reading it without AI" });
    return templateStrategy(thesis, deps.catalog);
  }
  const images = edit ? [] : (deps.images ?? []);
  const said = thesis.trim() ? `Thesis: ${thesis}` : "Thesis: (none written: the picture is the idea)";

  const client = deps.client ?? new Anthropic();
  // The date goes in the message, not the cached system prompt, so "for Q4" or "until Friday" can be turned into a time.
  const today = timeContext(new Date());
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    {
      role: "user",
      content: edit
        ? `${today}\n\nHere is the user's current strategy:\n${JSON.stringify(edit.base)}\n\nThey want this change: ${edit.instruction}\n\nChange only what the request needs and keep everything else (ids, thesis, sizes, risk) as it is. Look up markets only if the change needs a new instrument, then submit the full updated strategy. In the rationale, say in one or two plain sentences what you changed.`
        : images.length
          ? [
              ...images.map((im): Anthropic.Beta.BetaImageBlockParam => ({ type: "image", source: { type: "base64", media_type: im.mediaType, data: im.data } })),
              { type: "text", text: `${today}\n\n${IMAGE_GUIDE}\n\n${said}\n\nResearch the markets you need, then submit the strategy.` },
            ]
          : `${today}\n\n${said}\n\nResearch the markets you need, then submit the strategy.`,
    },
  ];

  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      progress({ type: "thinking", message: turn === 0 ? (edit ? "Reading your change" : images.length ? "Reading the picture" : "Reading the thesis") : "Refining the graph" });
      const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16_000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "high" },
        system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
        tools,
        messages,
      });

      if (response.stop_reason === "refusal") {
        throw new GenerationError(`The model declined this thesis${response.stop_details?.explanation ? `: ${response.stop_details.explanation}` : "."}`);
      }
      // Append-only: keep the assistant content exactly as returned (thinking blocks included).
      messages.push({ role: "assistant", content: response.content });

      const toolUses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (!toolUses.length) {
        if (response.stop_reason === "max_tokens") throw new GenerationError("The model ran out of output tokens.");
        messages.push({ role: "user", content: "Please call submit_strategy with the complete strategy." });
        continue;
      }

      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      let accepted: GenerateResult | null = null;
      for (const use of toolUses) {
        const input = (use.input ?? {}) as Record<string, unknown>;
        if (use.name === "search_markets") {
          progress({ type: "search", message: `Searching ${String(input.product)} for “${String(input.query)}”` });
          try {
            const rows = await runSearch(deps.catalog, input as { product?: string; query?: string; limit?: number });
            results.push({ type: "tool_result", tool_use_id: use.id, content: JSON.stringify(rows) });
          } catch (e) {
            results.push({ type: "tool_result", tool_use_id: use.id, is_error: true, content: `Search failed: ${(e as Error).message}` });
          }
        } else if (use.name === "submit_strategy") {
          progress({ type: "submit", message: "Validating the strategy graph" });
          const v0 = validateStrategy({ ...(input.strategy as object), thesis: (input.strategy as { thesis?: string })?.thesis || edit?.base.thesis || thesis || "A trade read from a chart" });
          // Jinx trades perps and prediction markets only: anything else goes back for a fix.
          const scope = v0.ok ? scopeProblems(v0.strategy) : [];
          const v = v0.ok && scope.length ? { ok: false as const, errors: scope.map((message) => ({ path: "actions", message })) } : v0;
          if (v.ok) {
            accepted = {
              strategy: v.strategy,
              warnings: v.warnings,
              rationale: typeof input.rationale === "string" ? input.rationale : "",
              source: "claude",
              notes: [],
            };
            results.push({ type: "tool_result", tool_use_id: use.id, content: "Accepted." });
          } else {
            progress({ type: "invalid", message: `${v.errors.length} validation issue(s), asking for a fix` });
            results.push({
              type: "tool_result",
              tool_use_id: use.id,
              is_error: true,
              content: `Validation failed. Fix these and resubmit:\n${v.errors.map((e) => `- ${e.path}: ${e.message}`).join("\n")}`,
            });
          }
        } else {
          results.push({ type: "tool_result", tool_use_id: use.id, is_error: true, content: `Unknown tool ${use.name}` });
        }
      }
      if (accepted) {
        markUp();
        return accepted;
      }
      messages.push({ role: "user", content: results });
    }
    throw new GenerationError("Could not produce a valid strategy within the turn limit.");
  } catch (e) {
    if (e instanceof GenerationError) throw e;
    // Any Claude-side problem (credentials, billing, rate limits, outages): tell the operator once. A new
    // idea in words still goes to the sentence reader, which drafts only what it reads in full and says so.
    if (e instanceof Anthropic.APIError || e instanceof Anthropic.APIConnectionError) {
      const status = (e as { status?: number }).status;
      const reason = /credit balance/i.test(e.message) ? "out of Anthropic credits" : status === 401 || status === 403 ? "Anthropic key rejected" : status === 429 ? "rate limited" : `API error ${status ?? "connection"}`;
      console.error(`[ai] Claude unavailable (${reason}): ${e.message.slice(0, 300)}`);
      markDown(reason);
      if (edit || images.length) throw new AiUnavailableError(reason);
      progress({ type: "fallback", message: "Reading it without AI" });
      return await templateStrategy(thesis, deps.catalog).catch((x) => {
        throw x instanceof GenerationError ? new AiUnavailableError(reason, x.message) : x;
      });
    }
    throw e;
  }
}

/** Now, and the hours to the usual horizons, so the model never has to do date arithmetic. */
export function timeContext(now: Date): string {
  const hoursTo = (d: Date) => Math.max(1, Math.round((d.getTime() - now.getTime()) / 3_600_000));
  const y = now.getUTCFullYear(), m = now.getUTCMonth();
  const end = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0, 23, 59)); // last day of `month`
  const qEnd = end(y, Math.floor(m / 3) * 3 + 2);
  const nextQEnd = end(y, Math.floor(m / 3) * 3 + 5);
  const friday = new Date(Date.UTC(y, m, now.getUTCDate() + ((5 - now.getUTCDay() + 7) % 7 || 7), 23, 59));
  return [
    `Now: ${now.toISOString().slice(0, 16)} UTC.`,
    `Hours from now until: the end of this week (Friday) ${hoursTo(friday)}, the end of this month ${hoursTo(end(y, m))}, the end of this quarter (${qEnd.toISOString().slice(0, 10)}) ${hoursTo(qEnd)}, the end of next quarter (${nextQEnd.toISOString().slice(0, 10)}) ${hoursTo(nextQEnd)}, the end of the year ${hoursTo(end(y, 11))}.`,
  ].join(" ");
}

