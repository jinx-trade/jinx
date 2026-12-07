import { z } from "zod";
import type { Strategy } from "@jinx/strategy";
import { ToolError, type Tool } from "./server.ts";

/** What the tools can reach: given per request, with the caller (if any) already resolved. */
export interface McpCtx {
  userId: string | null;
  site: string;
  searchMarkets: (product: string, query: string, limit: number) => Promise<{ label: string; name?: string; price?: number | null; change24hPct?: number | null; volume24hUsd?: number | null; liquidityUsd?: number | null; meta?: unknown }[]>;
  /** Draft from an idea (counts against the caller's daily AI drafts). */
  draft: (idea: string) => Promise<{ id: string; strategy: Strategy; rationale: string; warnings: string[]; ai: boolean }>;
  /** Plain-language rules of a strategy, one line each. */
  rules: (s: Strategy) => string[];
  runs: (userId: string) => Promise<RunView[]>;
  run: (userId: string, id: string) => Promise<(RunView & { positions: unknown[]; recentTrades: unknown[] }) | null>;
}

export interface RunView {
  id: string;
  name: string;
  mode: "live" | "practice" | "alerts";
  status: string;
  returnPct: number;
  openPositions: number;
  startedAt: string;
  url: string;
}

const PRODUCTS = ["perps", "predictions"] as const;
const fmt = (v: number | null | undefined, d = 2) => (v == null ? "—" : v.toLocaleString("en-US", { maximumFractionDigits: d }));
const pct = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;

const needUser = (ctx: McpCtx): string => {
  if (!ctx.userId) throw new ToolError(`This needs your Jinx account. Create a key at ${ctx.site}/settings (AI assistants) and add it to this connection as "Authorization: Bearer <key>".`);
  return ctx.userId;
};

export const TOOLS: Tool<McpCtx>[] = [
  {
    name: "search_markets",
    title: "Search markets",
    description:
      "Find markets Jinx can trade, both on Solana: perps on Phoenix (crypto, plus stocks, commodities and FX) and prediction markets on Jupiter. Returns live prices and 24 h numbers.",
    input: z.object({
      query: z.string().max(80).default("").describe("A symbol, name or pair, e.g. \"SOL\", \"NVDA\", \"Fed cut\". Empty for the most active."),
      product: z.enum(PRODUCTS).default("perps").describe("Which kind of market"),
      limit: z.number().int().min(1).max(15).default(8),
    }),
    readOnly: true,
    async call(a: { query: string; product: string; limit: number }, ctx) {
      const rows = await ctx.searchMarkets(a.product, a.query, a.limit);
      if (!rows.length) return { text: `No ${a.product} found for “${a.query}”.`, data: { markets: [] } };
      const text = rows.map((r) => `${r.label}${r.name && r.name !== r.label ? ` (${r.name})` : ""}${r.price != null ? ` · ${fmt(r.price, 6)}` : ""}${r.liquidityUsd != null ? ` · $${fmt(r.liquidityUsd, 0)} liquidity` : ""}${r.change24hPct != null ? ` (${pct(r.change24hPct)} 24h)` : ""}${r.volume24hUsd != null ? ` · $${fmt(r.volume24hUsd, 0)} volume` : ""}`).join("\n");
      return { text, data: { markets: rows } };
    },
  },
  {
    name: "draft_strategy",
    title: "Draft a trading strategy",
    description:
      "Turn a trade idea in plain words into a Jinx strategy: what it watches, when it acts, what it trades, how much and when it gets out. Examples: \"Long SOL 10x if it breaks $110, stop at -15%\", \"Buy YES on a Fed cut if the odds drop under 40%\", \"Short ETH when funding is very high\". Nothing runs: it returns the plan and a link where the user reads it and chooses to practise with pretend money, get alerts, or run it for real.",
    input: z.object({ idea: z.string().min(3).max(2000).describe("The trade idea, in the user's own words") }),
    readOnly: true,
    async call(a: { idea: string }, ctx) {
      const d = await ctx.draft(a.idea);
      const link = `${ctx.site}/d/${d.id}`;
      const rules = ctx.rules(d.strategy);
      const text = [
        `${d.strategy.name}`,
        d.rationale ? `\n${d.rationale}` : "",
        rules.length ? `\nRules:\n${rules.map((r) => `- ${r}`).join("\n")}` : "",
        d.warnings.length ? `\nWarnings:\n${d.warnings.map((w) => `- ${w}`).join("\n")}` : "",
        d.ai ? "" : "\n(Drafted from a template: Jinx’s AI was unavailable, so read the rules carefully.)",
        `\nOpen it in Jinx to read it and start it (practice, alerts or real money): ${link}`,
        "Nothing has been started.",
      ].join("\n");
      return { text, data: { id: d.id, url: link, name: d.strategy.name, rationale: d.rationale, rules, warnings: d.warnings, strategy: d.strategy } };
    },
  },
  {
    name: "list_my_runs",
    title: "My running strategies",
    description: "The user's strategies on Jinx (live, practice and alerts-only): status and return in percent. Needs the user's Jinx key.",
    input: z.object({}),
    readOnly: true,
    async call(_a: Record<string, never>, ctx) {
      const runs = await ctx.runs(needUser(ctx));
      if (!runs.length) return { text: `No runs yet. Draft one with draft_strategy, or start at ${ctx.site}/new.`, data: { runs: [] } };
      return { text: runs.map((r) => `${r.name} · ${r.mode} · ${r.status} · ${pct(r.returnPct)} · ${r.openPositions} open · ${r.url}`).join("\n"), data: { runs } };
    },
  },
  {
    name: "get_my_run",
    title: "One of my runs",
    description: "Details of one of the user's runs: status, return, open positions and recent trades. Needs the user's Jinx key.",
    input: z.object({ run_id: z.string().min(1).max(80).describe("The run's id, from list_my_runs") }),
    readOnly: true,
    async call(a: { run_id: string }, ctx) {
      const r = await ctx.run(needUser(ctx), a.run_id);
      if (!r) throw new ToolError("No run with that id on this account.");
      return { text: `${r.name} · ${r.mode} · ${r.status} · ${pct(r.returnPct)}\nOpen positions: ${r.openPositions}\n${r.url}`, data: r };
    },
  },
];

export const INSTRUCTIONS =
  "Jinx is an AI agent that trades perps and prediction markets on Solana: people describe a trade idea in plain words and Jinx runs it as rules, from their own wallet (perps on Phoenix, prediction markets on Jupiter). " +
  "Use search_markets to check what exists and its price, draft_strategy to turn an idea into a plan, and list_my_runs / get_my_run to see the user's runs. " +
  "Nothing trades from this connection: a draft opens in Jinx, where the user reads it and chooses practice (pretend money), alerts, or real money. Always give the user the link. Returns are percent; never promise profits.";
