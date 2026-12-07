import { z } from "zod";
import { Id } from "./signals.ts";
import { SolanaMint } from "./instruments.ts";
import { Instrument, TradableInstrument } from "./instruments.ts";

/**
 * Actions: what happens when a trigger fires. Every action names the
 * trigger(s) it listens to in `on`, which is also how graph edges are derived.
 */

/** How big a position is. `native` is in the instrument's quote asset (e.g. SOL for Solana tokens) or contracts. */
export const Size = z.discriminatedUnion("unit", [
  z.object({ unit: z.literal("pct_equity"), value: z.number().positive().max(100) }),
  z.object({ unit: z.literal("usd"), value: z.number().positive() }),
  z.object({ unit: z.literal("native"), value: z.number().positive() }),
  // Copies of Solana tokens only: a share of the token's whole supply, bought at its market cap at
  // the time ("buy 0.1% of the supply" = 0.1% of the market cap in dollars).
  z.object({ unit: z.literal("supply_pct"), value: z.number().positive().max(10) }),
]);
export type Size = z.infer<typeof Size>;

/**
 * A take-profit / stop-loss level.
 * - `pct`: move from entry in the position's favour (TP) or against it (SL), always positive.
 * - `price`: absolute price.
 * - `prob`: absolute probability, for outcome shares (0–1).
 */
export const Level = z.union([
  /** Price move from entry, in percent. */
  z.object({ pct: z.number().positive().max(1000) }),
  /**
   * Gain or loss on the position, as a percent of the money put in (margin). With leverage L a
   * 1% price move is L% of the position, so { positionPct: 20 } at 20× is a 1% price move.
   * Without leverage it is the same as { pct }.
   */
  z.object({ positionPct: z.number().positive().max(1000) }),
  z.object({ price: z.number().positive() }),
  z.object({ prob: z.number().gt(0).lt(1) }),
  /**
   * Solana tokens: the token's market cap in USD ("sell at $1M market cap"). Turned into a price
   * when the position opens, from the token's market cap and the price it was bought at.
   */
  z.object({ mcap: z.number().positive() }),
]);
export type Level = z.infer<typeof Level>;

/** Whether exits use market-cap levels (Solana tokens only). */
export const exitsUseMcap = (e: { takeProfit?: Level; stopLoss?: Level; takeProfits?: { at: Level }[]; buyMore?: { at: Level }[] } | undefined) =>
  !!e && [e.takeProfit, e.stopLoss, ...(e.takeProfits ?? []).map((t) => t.at), ...(e.buyMore ?? []).map((t) => t.at)].some((l) => l != null && "mcap" in l);

/** One rung of a take-profit ladder: at this level, sell this share of the position as it was opened. */
export const TakeProfitStep = z.object({
  at: Level,
  sell: z.number().gt(0).max(1).describe("Share of the position as opened (0–1): 0.5 = half of what was bought"),
});
export type TakeProfitStep = z.infer<typeof TakeProfitStep>;

export const Exits = z.object({
  takeProfit: Level.optional(),
  stopLoss: Level.optional(),
  trailingStopPct: z.number().positive().max(100).optional(),
  timeExitHours: z.number().positive().optional(),
  closeBeforeEndMinutes: z
    .number()
    .positive()
    .max(43_200)
    .optional()
    .describe("Prediction markets: sell this many minutes before the market stops trading, instead of holding to the result"),
  takeProfits: z
    .array(TakeProfitStep)
    .min(1)
    .max(8)
    .optional()
    .describe("Take-profit ladder, lowest first: sell part of the position at each level (\"half at 2x, the rest at 5x\"); the last rung may sell what's left"),
  breakevenAfterTp: z.boolean().optional().describe("After the first rung of takeProfits sells, the stop moves to the entry price"),
  sellIf: z
    .object({
      liquidityBelowUsd: z.number().positive().optional(),
      liquidityDropPct: z.number().gt(0).max(100).optional().describe("Liquidity fell this % since the buy"),
      top10AbovePct: z.number().gt(0).max(100).optional().describe("The 10 largest holders own more than this % together"),
      holdersBelow: z.number().int().positive().optional(),
      holdersDropPct: z.number().gt(0).max(100).optional().describe("Holders fell this % since the buy"),
      organicBelow: z.number().gt(0).max(100).optional().describe("Jupiter's organic score (0–100) fell under this"),
      riskAbove: z.number().min(0).max(10).optional().describe("Solana Tracker's risk score rose over this"),
      devSellsPct: z.number().gt(0).max(100).optional().describe("The dev sold this % of what they held at the buy"),
      insidersSellPct: z.number().gt(0).max(100).optional().describe("Insiders sold this % of what they held at the buy"),
      rugged: z.boolean().optional().describe("Sell if it's flagged as rugged"),
    })
    .optional()
    .describe("Solana tokens: sell everything when the token's health turns, checked while the position is open"),
  buyMore: z
    .array(
      z.object({
        at: Level.describe("How far against the position before adding: { pct } / { positionPct } down from the first buy, or a { price } / { mcap } to buy at"),
        add: z.number().gt(0).max(10).describe("How much to add, as a multiple of the first buy: 1 = the same amount again"),
      }),
    )
    .min(1)
    .max(5)
    .optional()
    .describe("Scale in on dips (DCA): add to the position at each level, nearest first; the entry becomes the average"),
  trailingFromPct: z.number().positive().max(10_000).optional().describe("The trailing stop only starts once the price is this % above entry (below, for shorts)"),
});
export type Exits = z.infer<typeof Exits>;

export const OrderSpec = z.object({
  type: z.enum(["market", "limit"]).default("market"),
  limitPrice: z.number().positive().optional(),
  maxSlippageBps: z.number().int().positive().max(5_000).optional().describe("Defaults to the risk policy"),
  maxPriceImpactBps: z.number().int().positive().max(5_000).optional(),
});
export type OrderSpec = z.infer<typeof OrderSpec>;

const base = {
  id: Id,
  label: z.string().max(60).optional(),
  on: z.array(Id).min(1).describe("Trigger ids; the action runs when any of them fires"),
};

/** Open a position in a perp or a prediction market outcome. */
export const OpenAction = z.object({
  ...base,
  type: z.literal("open"),
  instrument: TradableInstrument,
  side: z.enum(["long", "short"]).describe("Spot, tokens and outcomes are long-only (buy)"),
  size: Size.describe("Perps: the margin put in, not the position. The position is size × leverage: $100 at 20× is a $2,000 position"),
  leverage: z.number().min(1).max(1000).default(1).describe("Perps only; each Phoenix market has its own maximum"),
  order: OrderSpec.prefault({}),
  exits: Exits.prefault({}),
  reentry: z
    .enum(["never", "after_close"])
    .default("never")
    .describe("never: fire at most once; after_close: may reopen once the previous position is closed"),
}).refine((a) => a.leverage <= 50 || a.instrument.kind === "synth", { message: "leverage is at most 50×", path: ["leverage"] });
export type OpenAction = z.infer<typeof OpenAction>;

/** Close positions opened by this strategy: one instrument, or everything. */
export const CloseAction = z.object({
  ...base,
  type: z.literal("close"),
  target: z.union([z.literal("all"), z.object({ instrument: Instrument })]),
  fraction: z.number().gt(0).max(1).default(1),
});
export type CloseAction = z.infer<typeof CloseAction>;

/** Alert only: no trade. Powers alerts-only strategies. */
export const NotifyAction = z.object({
  ...base,
  type: z.literal("notify"),
  channel: z.enum(["push", "telegram", "email"]).default("push"),
  message: z.string().min(1).max(280),
});
export type NotifyAction = z.infer<typeof NotifyAction>;

/**
 * A token screener (Solana Tracker's token search): which Solana tokens qualify. Every token that
 * matches is bought once (newest first, up to maxOpen at a time). Percentages are of the supply.
 */
export const ScreenerFilters = z.object({
  launchpad: z.string().min(2).max(40).optional().describe('Where it launched: "pumpfun", "boop", "bonk", "moonshot", "believe", "bags"…'),
  minCurvePct: z.number().min(0).max(100).optional().describe("Bonding-curve progress, percent (tokens still on the curve)"),
  maxCurvePct: z.number().min(0).max(100).optional(),
  graduated: z.boolean().optional().describe("true: only tokens that have graduated to a DEX pool"),
  minMarketCapUsd: z.number().nonnegative().optional(),
  maxMarketCapUsd: z.number().positive().optional(),
  minLiquidityUsd: z.number().nonnegative().optional(),
  maxLiquidityUsd: z.number().positive().optional(),
  minHolders: z.number().int().nonnegative().optional(),
  maxTop10Pct: z.number().min(0).max(100).optional(),
  maxDevPct: z.number().min(0).max(100).optional(),
  maxInsidersPct: z.number().min(0).max(100).optional(),
  maxSnipersPct: z.number().min(0).max(100).optional(),
  maxBundlersPct: z.number().min(0).max(100).optional(),
  maxRiskScore: z.number().min(0).max(10).optional(),
  minVolume5mUsd: z.number().nonnegative().optional(),
  minVolume1hUsd: z.number().nonnegative().optional(),
  minBuys: z.number().int().nonnegative().optional(),
  minAgeMinutes: z.number().nonnegative().optional(),
  maxAgeMinutes: z.number().positive().optional(),
  lpBurned: z.boolean().optional(),
  hasSocials: z.boolean().optional(),
  sortBy: z.enum(["newest", "volume_5m", "holders", "market_cap", "curve"]).default("newest").describe("Which matches go first when more match than can be bought"),
});
export type ScreenerFilters = z.infer<typeof ScreenerFilters>;

/**
 * Whose trades to copy: a Solana wallet (any token it buys), a Hyperliquid account (any perp it
 * opens), an X account (any Solana token it calls in a post: by contract address or cashtag), or
 * new listings themselves (every new Hyperliquid perp, or every pump.fun token that graduates).
 */
export const CopyLeader = z.discriminatedUnion("venue", [
  z.object({ venue: z.literal("solana"), wallet: SolanaMint }),
  z.object({ venue: z.literal("hyperliquid"), trader: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "a Hyperliquid address (0x…)") }),
  z.object({
    venue: z.literal("x"),
    account: z.string().regex(/^@?[A-Za-z0-9_]{1,15}$/, "an X handle").transform((h) => h.replace(/^@/, "")),
    mode: z
      .enum(["calls", "views"])
      .default("calls")
      .describe("calls: buy the Solana tokens they call. views (\"back @x\"): read every post for a bullish or bearish view on a coin, stock, index or commodity and go long or short that market on Hyperliquid"),
  }),
  z.object({
    venue: z.literal("pumpfun"),
    caller: z
      .string()
      .min(2)
      .max(60)
      .transform((c) => c.trim().replace(/^@/, "").replace(/^https?:\/\/(www\.)?pump\.fun\/profile\//, "").replace(/\/.*$/, ""))
      .describe("A pump.fun caller: their pump.fun username (\"slingoor\") or wallet address. Every callout they post in the pump.fun app is bought"),
  }),
  z.object({
    venue: z.literal("toptraders"),
    list: z.enum(["kols", "traders"]).default("kols").describe("kols: the labelled KOLs; traders: every wallet (bots left out)"),
    days: z.union([z.literal(1), z.literal(7), z.literal(30)]).default(7).describe("Ranked by realized profit over the last 1, 7 or 30 days"),
    count: z.number().int().min(1).max(10).default(5).describe("How many of the top wallets to copy"),
    maxTradesPerDay: z.number().int().positive().optional().describe("Leave out wallets trading more than this a day (bots); no limit unless the user sets one"),
  }),
  z.object({
    venue: z.literal("screener"),
    filters: ScreenerFilters.describe("Every Solana token matching these is bought once"),
  }),
  z.object({
    venue: z.literal("listings"),
    source: z
      .enum(["hyperliquid", "pumpfun"])
      .describe("hyperliquid: every new perp Hyperliquid lists (long, or short with inverse). pumpfun: every pump.fun token that graduates to PumpSwap (bought as a Solana token)"),
  }),
]);
export type CopyLeader = z.infer<typeof CopyLeader>;

/**
 * What kind of project a token is. A small model reads its name, description, website and socials
 * once per token; "meme" is a token whose only story is a joke, a mascot, a person or a community.
 */
export const TOKEN_CATEGORIES = ["meme", "ai", "defi", "infrastructure", "depin", "gaming", "rwa", "social", "other"] as const;
export const TokenCategory = z.enum(TOKEN_CATEGORIES);
export type TokenCategory = z.infer<typeof TokenCategory>;
/** What "tech projects" means: every kind with a product behind it. */
export const TECH_CATEGORIES: TokenCategory[] = ["ai", "defi", "infrastructure", "depin", "gaming", "rwa", "social"];
const CATEGORY_LABEL: Record<TokenCategory, string> = { meme: "meme", ai: "AI", defi: "DeFi", infrastructure: "infrastructure", depin: "DePIN", gaming: "gaming", rwa: "real-world-asset", social: "social", other: "other" };
export const categoryLabel = (c: string) => CATEGORY_LABEL[c as TokenCategory] ?? c;

/**
 * Conditions a Solana token must meet to be bought by a copy (a wallet's buys, an X account's calls,
 * pump.fun graduates). Checked once, when the token comes up; one it can't read is skipped.
 */
export const TokenFilters = z.object({
  minMarketCapUsd: z.number().nonnegative().optional(),
  maxMarketCapUsd: z.number().positive().optional(),
  minHolders: z.number().int().nonnegative().optional(),
  maxTop10HoldersPct: z.number().min(0).max(100).optional().describe("Most the 10 largest holders may own together, percent"),
  minAgeMinutes: z.number().nonnegative().optional(),
  maxAgeMinutes: z.number().positive().optional().describe("Youngest tokens only, e.g. 60 = created in the last hour"),
  minOrganicScore: z.number().min(0).max(100).optional().describe("Jupiter's organic score: how much of the trading is real people (0–100); 50+ filters out most bot-driven tokens"),
  maxDevPct: z.number().min(0).max(100).optional().describe("Most of the supply the dev may still hold, percent"),
  maxSnipersPct: z.number().min(0).max(100).optional(),
  maxInsidersPct: z.number().min(0).max(100).optional(),
  maxBundlersPct: z.number().min(0).max(100).optional(),
  maxRiskScore: z.number().min(0).max(10).optional().describe("Solana Tracker's risk score, 0 (clean) to 10"),
  minLpBurnPct: z.number().min(0).max(100).optional().describe("Share of the liquidity burned, e.g. 100"),
  requireMintRevoked: z.boolean().optional().describe("Only tokens whose mint authority is revoked (no one can print more)"),
  requireFreezeRevoked: z.boolean().optional().describe("Only tokens whose freeze authority is revoked (no one can freeze your tokens)"),
  notRugged: z.boolean().optional().describe("Skip tokens flagged as rugged"),
  categories: z.array(TokenCategory).min(1).optional().describe("Only tokens of these kinds, e.g. the tech kinds for \"only tech projects\""),
  excludeCategories: z.array(TokenCategory).min(1).optional().describe("Never tokens of these kinds, e.g. [\"meme\"]"),
});
export type TokenFilters = z.infer<typeof TokenFilters>;

/** Why a token fails the filters ("market cap $12k is under $50k"), or null when it passes. */
export function tokenFilterMiss(
  f: TokenFilters | undefined,
  t: { market_cap_usd?: number; holders?: number; top10_holders_pct: number; age_minutes: number; organic_score?: number; dev_pct?: number; snipers_pct?: number; insiders_pct?: number; bundlers_pct?: number; risk_score?: number; rugged?: boolean; lp_burn_pct?: number; mint_authority_revoked?: boolean; freeze_authority_revoked?: boolean; category?: string | null } | null,
): string | null {
  if (!f) return null;
  const usd = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `$${Math.round(n / 1e3)}k` : `$${Math.round(n)}`);
  if (!t) return "its token data couldn't be read";
  const needs = (v: number | undefined, what: string) => (v == null ? `its ${what} isn't known` : null);
  if (f.minMarketCapUsd != null || f.maxMarketCapUsd != null) {
    const miss = needs(t.market_cap_usd, "market cap");
    if (miss) return miss;
    if (f.minMarketCapUsd != null && t.market_cap_usd! < f.minMarketCapUsd) return `market cap ${usd(t.market_cap_usd!)} is under ${usd(f.minMarketCapUsd)}`;
    if (f.maxMarketCapUsd != null && t.market_cap_usd! > f.maxMarketCapUsd) return `market cap ${usd(t.market_cap_usd!)} is over ${usd(f.maxMarketCapUsd)}`;
  }
  if (f.minHolders != null) {
    const miss = needs(t.holders, "holder count");
    if (miss) return miss;
    if (t.holders! < f.minHolders) return `${t.holders} holders, under ${f.minHolders}`;
  }
  if (f.maxTop10HoldersPct != null && t.top10_holders_pct > f.maxTop10HoldersPct) return `the top 10 holders own ${Math.round(t.top10_holders_pct)}%, over ${f.maxTop10HoldersPct}%`;
  if (f.minAgeMinutes != null && t.age_minutes < f.minAgeMinutes) return `it's ${Math.round(t.age_minutes)} minutes old, under ${f.minAgeMinutes}`;
  if (f.maxAgeMinutes != null && t.age_minutes > f.maxAgeMinutes) return `it's ${Math.round(t.age_minutes)} minutes old, over ${f.maxAgeMinutes}`;
  if (f.minOrganicScore != null) {
    const miss = needs(t.organic_score, "organic score");
    if (miss) return miss;
    if (t.organic_score! < f.minOrganicScore) return `organic score ${Math.round(t.organic_score!)} is under ${f.minOrganicScore}`;
  }
  // Who holds it (Solana Tracker): unknown means skip, never a guess.
  for (const [cap, v, who] of [[f.maxDevPct, t.dev_pct, "the dev holds"], [f.maxSnipersPct, t.snipers_pct, "snipers hold"], [f.maxInsidersPct, t.insiders_pct, "insiders hold"], [f.maxBundlersPct, t.bundlers_pct, "bundlers hold"]] as const) {
    if (cap == null) continue;
    if (v == null) return `who holds it isn't known`;
    if (v > cap) return `${who} ${+v.toFixed(1)}%, over ${cap}%`;
  }
  if (f.maxRiskScore != null) {
    const miss = needs(t.risk_score, "risk score");
    if (miss) return miss;
    if (t.risk_score! > f.maxRiskScore) return `its risk score is ${t.risk_score}/10, over ${f.maxRiskScore}`;
  }
  if (f.minLpBurnPct != null) {
    const miss = needs(t.lp_burn_pct, "LP burn");
    if (miss) return miss;
    if (t.lp_burn_pct! < f.minLpBurnPct) return `only ${Math.round(t.lp_burn_pct!)}% of its liquidity is burned`;
  }
  if (f.requireMintRevoked && t.mint_authority_revoked !== true) return "its mint authority is still on";
  if (f.requireFreezeRevoked && t.freeze_authority_revoked !== true) return "its freeze authority is still on";
  if (f.notRugged && t.rugged === true) return "it's flagged as rugged";
  if (f.categories?.length || f.excludeCategories?.length) {
    if (!t.category) return "what kind of project it is isn't known";
    const list = (cs: string[]) => cs.map(categoryLabel).join(", ");
    if (f.categories?.length && !f.categories.includes(t.category as TokenCategory)) return `it's a ${categoryLabel(t.category)} token, not ${list(f.categories)}`;
    if (f.excludeCategories?.includes(t.category as TokenCategory)) return `it's a ${categoryLabel(t.category)} token`;
  }
  return null;
}

/**
 * Copy trading: every new trade the leader makes is copied with this action's own size. An X account
 * in "views" mode is backed instead: each new post with a clear view on a market opens a long
 * (bullish) or short (bearish) on Hyperliquid, and a later post the other way turns it around. Solana:
 * each token the wallet buys is bought (after the usual token checks and a liquidity floor), and
 * sold when the wallet sells it. Hyperliquid: each perp position the account opens is opened the
 * same way (long or short), or the opposite way with `inverse`, and closed when it closes. Positions the leader already held when the
 * strategy started are not copied. With `on`, copying only happens while one of those triggers holds.
 */
export const CopyAction = z.object({
  id: Id,
  label: z.string().max(60).optional(),
  type: z.literal("copy"),
  on: z.array(Id).default([]).describe("Optional: copy only while one of these triggers is true"),
  leader: CopyLeader,
  size: Size.describe("Per copied trade: SOL (native) or USD for Solana and X calls, USD for Hyperliquid. On perps it's the margin, and the position is size × leverage"),
  leverage: z.number().min(1).max(50).optional().describe("Hyperliquid: fixed leverage; omit to use the leader's (capped by risk.maxLeverage)"),
  only: z.array(z.string().min(1)).max(50).optional().describe("Only these coins (Hyperliquid, e.g. BTC) or token mints (Solana)"),
  minLiquidityUsd: z.number().nonnegative().optional().describe("Solana tokens: skip ones with less liquidity than this (no limit unless the user sets one)"),
  mirrorExits: z.boolean().default(true).describe("Close the copy when the leader closes or sells"),
  inverse: z.boolean().default(false).describe("Hyperliquid: do the opposite (short what the leader longs, long what it shorts), closing when it closes"),
  leaderSide: z.enum(["long", "short"]).optional().describe("Hyperliquid: only follow the leader's longs, or only its shorts (\"if they long BTC, short it\" → long + inverse)"),
  maxOpen: z.number().int().min(1).max(50).default(5).describe("Most copied positions open at once"),
  filters: TokenFilters.optional().describe("Solana tokens only: buy only those that pass every one of these, checked when the token comes up"),
  entry: z
    .enum(["now", "leader_entry"])
    .default("now")
    .describe(
      "now: buy as soon as the leader's trade or call comes up. leader_entry: wait until the price is back at the leader's entry or under it (pump.fun callouts: the market cap when they called it; wallets and X calls: the price when their buy or post was seen), then buy"
    ),
  entryWaitMinutes: z.number().int().min(1).max(10_080).default(1440).describe("leader_entry: how long to wait for the price to come back before giving up (default a day)"),
  confirm: z.boolean().default(false).describe("Ask the owner before each buy (run page or Telegram): it goes ahead only on their yes"),
  confirmMinutes: z.number().int().min(1).max(60).default(5).describe("How long a buy waits for the owner's answer before it's skipped"),
  order: OrderSpec.prefault({}),
  exits: Exits.prefault({}),
});
export type CopyAction = z.infer<typeof CopyAction>;

export const Action = z.discriminatedUnion("type", [OpenAction, CloseAction, NotifyAction, CopyAction]);
export type Action = z.infer<typeof Action>;
