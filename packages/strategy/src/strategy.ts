import { z } from "zod";
import { Id, Signal } from "./signals.ts";
import { Expr } from "./expr.ts";
import { Action } from "./actions.ts";

/* ------------------------------------------------------------------ */
/* Risk policy                                                          */
/* ------------------------------------------------------------------ */

/**
 * Safety checks on Solana tokens. Advisory by default: a failed check is shown as a heads-up and the
 * buy goes ahead, because the user chose the token. `enforce: true` (the user asked for it) blocks.
 */
export const TokenGates = z.object({
  enforce: z.boolean().default(false),
  // No defaults: the user sets the limits they want on the tokens they buy, and only those are checked.
  minLiquidityUsd: z.number().nonnegative().optional(),
  maxTop10HoldersPct: z.number().min(0).max(100).optional(),
  requireMintAuthorityRevoked: z.boolean().optional(),
  requireFreezeAuthorityRevoked: z.boolean().optional(),
  maxPriceImpactBps: z.number().int().positive().optional(),
  minAgeMinutes: z.number().nonnegative().optional(),
  blockIfDevSoldPctAbove: z.number().min(0).max(100).optional(),
});
export type TokenGates = z.infer<typeof TokenGates>;

export const RiskPolicy = z.object({
  maxPositionPct: z.number().positive().max(100).default(10).describe("Max margin in one position, % of the budget. Leverage doesn't count: the whole budget at 20× is 100%, not 2,000% (maxLeverage limits leverage)"),
  maxTotalExposurePct: z
    .number()
    .positive()
    .max(100_000)
    .default(100)
    .describe("Max margin in all open positions together, % of the budget. Leverage doesn't count: five positions of 20% of the budget at 50× are 100%"),
  maxLeverage: z.number().min(1).max(1000).default(5),
  maxDailyLossPct: z.number().positive().max(100).default(10).describe("Opens are blocked for the day after this loss"),
  /** Off by default: stops are added when the user asks for them (or set this to require one everywhere). */
  requireStopLoss: z.boolean().default(false),
  defaultMaxSlippageBps: z.number().int().positive().default(100),
  /**
   * Prediction markets: only buy when the position could be sold straight back for at most this
   * much less (spread + book depth), so a thin market can't trap it.
   */
  maxExitLossPct: z.number().positive().max(100).default(10),
  token: TokenGates.prefault({}),
  /** New positions per day (UTC), at most; exits, ladders and buying more aren't counted. */
  maxOpensPerDay: z.number().int().positive().max(1000).optional(),
  /** Stop opening for the day once today's realized profit (UTC day) reaches this many USD. */
  dailyProfitTargetUsd: z.number().positive().optional(),
  /** Only open new positions inside these hours (exits run around the clock). */
  tradingHours: z
    .object({
      from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe("HH:MM"),
      to: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe("HH:MM; earlier than from = past midnight"),
      tz: z.string().default("UTC").describe("IANA time zone, e.g. Europe/Stockholm"),
      days: z.array(z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"])).min(1).max(7).optional(),
    })
    .optional(),
});
export type RiskPolicy = z.infer<typeof RiskPolicy>;

/** Whether `now` falls inside the trading hours (in their own time zone). */
export function inTradingHours(h: NonNullable<RiskPolicy["tradingHours"]>, now: number): boolean {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: h.tz, hour12: false, weekday: "short", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(now));
  } catch {
    return true; // an unknown zone never blocks trading
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const mins = (Number(get("hour")) % 24) * 60 + Number(get("minute"));
  const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const from = toMin(h.from), to = toMin(h.to);
  const day = get("weekday").toLowerCase().slice(0, 3) as "mon";
  // Past midnight ("22:00–02:00"): the early hours belong to the day the window started.
  if (from <= to) return (!h.days || h.days.includes(day)) && mins >= from && mins < to;
  if (mins >= from) return !h.days || h.days.includes(day);
  if (mins < to) {
    const order = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
    const prev = order[(order.indexOf(day) + 6) % 7] as "mon";
    return !h.days || h.days.includes(prev);
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Triggers                                                             */
/* ------------------------------------------------------------------ */

export const Trigger = z.object({
  id: Id,
  label: z.string().max(60).optional(),
  when: Expr,
  forMinutes: z.number().nonnegative().optional().describe("Condition must hold continuously this long before it counts as met"),
  cooldownMinutes: z.number().nonnegative().default(0).describe("Minimum time between fires"),
  maxFires: z.number().int().positive().optional().describe("Stop firing after this many times"),
});
export type Trigger = z.infer<typeof Trigger>;

/* ------------------------------------------------------------------ */
/* Strategy document                                                    */
/* ------------------------------------------------------------------ */

export const SCHEMA_VERSION = 1 as const;

/**
 * A strategy is a public, forkable document: signals → triggers → actions,
 * plus the risk policy its author proposes. It carries no wallet, balance or
 * personal sizing; that lives in a Deployment.
 */
export const Strategy = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/, "slug: lowercase letters, digits and dashes"),
  name: z.string().min(1).max(80),
  thesis: z.string().min(1).max(2_000).describe("The user's thesis in their own words"),
  signals: z.array(Signal).max(24).describe("At least one, unless the strategy only copies a leader"),
  triggers: z.array(Trigger).max(24).describe("At least one, unless the strategy only copies a leader"),
  actions: z.array(Action).min(1).max(32),
  risk: RiskPolicy.prefault({}),
  tags: z.array(z.string().min(1).max(24)).max(8).default([]),
  forkedFrom: z.string().optional(),
});
export type Strategy = z.infer<typeof Strategy>;
/** What authors and the LLM write; defaults are filled in on parse. */
export type StrategyInput = z.input<typeof Strategy>;

/* ------------------------------------------------------------------ */
/* Deployment                                                           */
/* ------------------------------------------------------------------ */

/** User-level caps. No defaults on purpose: an absent cap means "no extra restriction". */
export const RiskCaps = z.object({
  maxPositionPct: z.number().positive().max(100).optional(),
  maxTotalExposurePct: z.number().positive().max(100_000).optional(),
  maxLeverage: z.number().min(1).max(1000).optional(),
  maxDailyLossPct: z.number().positive().max(100).optional(),
  requireStopLoss: z.boolean().optional(),
  defaultMaxSlippageBps: z.number().int().positive().optional(),
  token: z
    .object({
      minLiquidityUsd: z.number().nonnegative().optional(),
      maxTop10HoldersPct: z.number().min(0).max(100).optional(),
      requireMintAuthorityRevoked: z.boolean().optional(),
      requireFreezeAuthorityRevoked: z.boolean().optional(),
      maxPriceImpactBps: z.number().int().positive().optional(),
      minAgeMinutes: z.number().nonnegative().optional(),
      blockIfDevSoldPctAbove: z.number().min(0).max(100).optional(),
    })
    .optional(),
});
export type RiskCaps = z.infer<typeof RiskCaps>;

/** A user running a strategy: their mode, capital and personal caps. */
export const Deployment = z.object({
  strategyId: z.string(),
  mode: z.enum(["paper", "live"]).default("paper"),
  allocationUsd: z.number().positive(),
  caps: RiskCaps.default({}).describe("User caps; the stricter of strategy and user wins"),
  approvedAt: z.iso.datetime().optional().describe("Required before live mode"),
});
export type Deployment = z.infer<typeof Deployment>;

/** Strategy risk tightened by the user's caps: the stricter value always wins. */
export function effectiveRisk(strategy: RiskPolicy, caps: RiskCaps = {}): RiskPolicy {
  const min = (a: number, b?: number) => (b == null ? a : Math.min(a, b));
  const max = (a: number, b?: number) => (b == null ? a : Math.max(a, b));
  const t = strategy.token;
  const u = caps.token;
  // Token limits may be unset on either side: the one that's set applies, the stricter if both are.
  const omin = (a?: number, b?: number) => (a == null ? b : b == null ? a : Math.min(a, b));
  const omax = (a?: number, b?: number) => (a == null ? b : b == null ? a : Math.max(a, b));
  return {
    maxPositionPct: min(strategy.maxPositionPct, caps.maxPositionPct),
    maxTotalExposurePct: min(strategy.maxTotalExposurePct, caps.maxTotalExposurePct),
    maxLeverage: min(strategy.maxLeverage, caps.maxLeverage),
    maxDailyLossPct: min(strategy.maxDailyLossPct, caps.maxDailyLossPct),
    requireStopLoss: strategy.requireStopLoss || !!caps.requireStopLoss,
    defaultMaxSlippageBps: min(strategy.defaultMaxSlippageBps, caps.defaultMaxSlippageBps),
    maxExitLossPct: strategy.maxExitLossPct ?? 10,
    ...(strategy.maxOpensPerDay != null ? { maxOpensPerDay: strategy.maxOpensPerDay } : {}),
    ...(strategy.dailyProfitTargetUsd != null ? { dailyProfitTargetUsd: strategy.dailyProfitTargetUsd } : {}),
    ...(strategy.tradingHours ? { tradingHours: strategy.tradingHours } : {}),
    token: {
      enforce: t.enforce || Boolean((u as { enforce?: boolean } | undefined)?.enforce),
      minLiquidityUsd: omax(t.minLiquidityUsd, u?.minLiquidityUsd),
      maxTop10HoldersPct: omin(t.maxTop10HoldersPct, u?.maxTop10HoldersPct),
      requireMintAuthorityRevoked: t.requireMintAuthorityRevoked || u?.requireMintAuthorityRevoked || undefined,
      requireFreezeAuthorityRevoked: t.requireFreezeAuthorityRevoked || u?.requireFreezeAuthorityRevoked || undefined,
      maxPriceImpactBps: omin(t.maxPriceImpactBps, u?.maxPriceImpactBps),
      minAgeMinutes: omax(t.minAgeMinutes, u?.minAgeMinutes),
      blockIfDevSoldPctAbove: omin(t.blockIfDevSoldPctAbove, u?.blockIfDevSoldPctAbove),
    },
  };
}
