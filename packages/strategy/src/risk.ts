import type { RiskPolicy } from "./strategy.ts";
import type { Intent, OpenIntent } from "./evaluate.ts";

/**
 * Pre-trade risk checks. Runs on every intent *after* the evaluator and
 * *before* any venue adapter. Pure and fail-closed: if a check needs data
 * that is missing, the intent is rejected.
 *
 * Exits (close) and notifications are never blocked: you can always get out.
 */

/** On-chain facts about a Solana token, same field names as the token_onchain signal. */
export interface TokenFacts {
  liquidity_usd: number;
  top10_holders_pct: number;
  mint_authority_revoked: boolean;
  freeze_authority_revoked: boolean;
  age_minutes: number;
  dev_sold_pct: number;
  /** Quoted price impact for this order size, in bps (from the router quote). */
  price_impact_bps?: number;
  /** When known: market cap in USD, number of holders, and Jupiter's organic score (0–100, real trading vs. bots). */
  market_cap_usd?: number;
  holders?: number;
  organic_score?: number;
  /** When known (Solana Tracker): shares of the supply held by the dev, snipers, insiders and bundlers (0–100). */
  dev_pct?: number;
  snipers_pct?: number;
  insiders_pct?: number;
  bundlers_pct?: number;
  /** 0 (clean) to 10 (most risky). */
  risk_score?: number;
  rugged?: boolean;
  /** LP burned, 0–100. */
  lp_burn_pct?: number;
}

export interface RiskContext {
  risk: RiskPolicy;
  equityUsd: number;
  /** Current notional exposure of this deployment (size × leverage), USD. */
  exposureUsd: number;
  /** Today's realized + unrealized P&L, % of equity (negative = loss). */
  dailyPnlPct: number;
  /** Kill switch: when true, nothing opens. */
  halted?: boolean;
  /** USD prices of quote assets / instruments, to size-check `native` orders (e.g. { SOL: 180 }). */
  usdPrices?: Record<string, number>;
  /** Safety facts per mint, required for token buys. */
  tokenFacts?: Record<string, TokenFacts | undefined>;
}

export interface Rejection {
  intent: Intent;
  reasons: string[];
}

export interface RiskResult {
  approved: Intent[];
  rejected: Rejection[];
  /** Advisory token checks that failed (the order still goes ahead). */
  warnings: Rejection[];
}

export function checkIntents(intents: Intent[], ctx: RiskContext): RiskResult {
  const approved: Intent[] = [];
  const rejected: Rejection[] = [];
  const warnings: Rejection[] = [];
  let exposure = ctx.exposureUsd;

  for (const intent of intents) {
    if (intent.type === "close" || intent.type === "notify") {
      approved.push(intent);
      continue;
    }
    const reasons: string[] = [];
    const r = ctx.risk;

    if (ctx.halted) reasons.push("kill switch is active");
    if (ctx.dailyPnlPct <= -r.maxDailyLossPct)
      reasons.push(`daily loss ${ctx.dailyPnlPct.toFixed(1)}% hit the ${r.maxDailyLossPct}% limit`);

    const usd = sizeUsd(intent, ctx);
    if (usd == null) {
      reasons.push("cannot size-check: no USD price for a native-sized order");
    } else {
      // A size the user stated ("$50", "0.05 SOL") is what they asked for: percentage caps are for
      // sizes that scale with the account. The run's own budget and cash still bound it.
      const fixed = Boolean(intent.size.fixed);
      const maxPos = (ctx.equityUsd * r.maxPositionPct) / 100;
      if (!fixed && usd > maxPos + 1e-9) reasons.push(`size $${usd.toFixed(2)} exceeds max position $${maxPos.toFixed(2)} (${r.maxPositionPct}%)`);
      // The total cap is on margin, the money put in across open positions, not on leveraged size:
      // how much leverage is allowed is maxLeverage's job. Five 50× copies and a 20× short fit a
      // budget as long as their margin does.
      const maxIn = (ctx.equityUsd * r.maxTotalExposurePct) / 100;
      if (!fixed && exposure + usd > maxIn + 1e-9)
        reasons.push(`margin in use would be $${(exposure + usd).toFixed(2)}, above max $${maxIn.toFixed(2)} (${r.maxTotalExposurePct}% of the budget)`);
      if (intent.type === "open" && intent.leverage > r.maxLeverage) reasons.push(`leverage ${intent.leverage}× above max ${r.maxLeverage}×`);
      if (!reasons.length) exposure += usd;
    }

    if (intent.type === "open" && intent.instrument.kind === "token") {
      const gates = tokenGateReasons(intent, ctx);
      if (ctx.risk.token.enforce) reasons.push(...gates);
      else if (gates.length) warnings.push({ intent, reasons: gates });
    }

    if (reasons.length) rejected.push({ intent, reasons });
    else approved.push(intent);
  }
  return { approved, rejected, warnings };
}

function sizeUsd(intent: OpenIntent, ctx: RiskContext): number | null {
  if (intent.size.usd != null) return intent.size.usd;
  const native = intent.size.native!;
  const priceKey =
    intent.type === "open" && intent.instrument.kind === "token" ? intent.instrument.quote : intent.type === "open" ? intent.instrumentKey : null;
  const px = priceKey ? ctx.usdPrices?.[priceKey] : undefined;
  return px == null ? null : native * px;
}

export function tokenGateReasons(intent: OpenIntent, ctx: RiskContext): string[] {
  if (intent.instrument.kind !== "token") return [];
  const g = ctx.risk.token;
  const maxImpact = intent.order.maxPriceImpactBps ?? g.maxPriceImpactBps;
  // Only the limits the user set are checked.
  const any = g.minLiquidityUsd != null || g.maxTop10HoldersPct != null || g.requireMintAuthorityRevoked || g.requireFreezeAuthorityRevoked || g.minAgeMinutes != null || g.blockIfDevSoldPctAbove != null || maxImpact != null;
  if (!any) return [];
  const f = ctx.tokenFacts?.[intent.instrument.mint];
  if (!f) return ["no on-chain safety data for this token"];
  const out: string[] = [];
  if (g.minLiquidityUsd != null && f.liquidity_usd < g.minLiquidityUsd) out.push(`liquidity $${Math.round(f.liquidity_usd)} below $${g.minLiquidityUsd}`);
  // Tokenized stocks (xStocks) are issuer-controlled by design: the issuer keeps mint/freeze authority
  // and custodial wallets hold most supply. Rug gates don't apply; liquidity and impact gates still do.
  const issuerBacked = intent.instrument.assetClass === "equity";
  if (!issuerBacked && g.maxTop10HoldersPct != null && f.top10_holders_pct > g.maxTop10HoldersPct) out.push(`top-10 holders own ${f.top10_holders_pct.toFixed(1)}% (max ${g.maxTop10HoldersPct}%)`);
  if (!issuerBacked && g.requireMintAuthorityRevoked && !f.mint_authority_revoked) out.push("mint authority not revoked");
  if (!issuerBacked && g.requireFreezeAuthorityRevoked && !f.freeze_authority_revoked) out.push("freeze authority not revoked");
  if (g.minAgeMinutes != null && f.age_minutes < g.minAgeMinutes) out.push(`token is ${f.age_minutes} min old (min ${g.minAgeMinutes})`);
  if (!issuerBacked && g.blockIfDevSoldPctAbove != null && f.dev_sold_pct > g.blockIfDevSoldPctAbove) out.push(`dev sold ${f.dev_sold_pct}% (max ${g.blockIfDevSoldPctAbove}%)`);
  if (maxImpact == null) return out;
  if (f.price_impact_bps == null) out.push("no price-impact quote for this size");
  else if (f.price_impact_bps > maxImpact) out.push(`price impact ${f.price_impact_bps} bps above ${maxImpact} bps`);
  return out;
}
