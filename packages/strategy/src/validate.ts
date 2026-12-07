import type { z } from "zod";
import { Strategy, type StrategyInput } from "./strategy.ts";
import { fieldType, SIGNAL_KINDS, type SignalKind } from "./signals.ts";
import { exprRefs } from "./expr.ts";
import { instrumentKey, isLongOnly, type Instrument } from "./instruments.ts";
import { exitsUseMcap, type Level } from "./actions.ts";

export interface Issue {
  severity: "error" | "warning";
  path: string;
  message: string;
}

export type ValidationResult =
  | { ok: true; strategy: Strategy; warnings: Issue[] }
  | { ok: false; errors: Issue[]; warnings: Issue[] };

const pathOf = (p: PropertyKey[]) =>
  p.reduce<string>((s, k) => (typeof k === "number" ? `${s}[${k}]` : s ? `${s}.${String(k)}` : String(k)), "");

/**
 * Parse + semantic checks. Use this on anything an LLM or a user produced.
 * Errors block saving/deploying; warnings are shown to the author.
 */
export function validateStrategy(input: unknown): ValidationResult {
  const parsed = Strategy.safeParse(input);
  if (!parsed.success) {
    return { ok: false, errors: zodIssues(parsed.error), warnings: [] };
  }
  const s = fitRiskToActions(parsed.data);
  const issues = semanticIssues(s);
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  return errors.length ? { ok: false, errors, warnings } : { ok: true, strategy: s, warnings };
}

/**
 * The exposure cap never blocks what the strategy itself asks for: "5% of the account at 20×" is
 * 100% exposure, so the cap (default 50%) rises to fit its largest single order (up to 5,000%: the whole budget at 50×). It still binds
 * when several orders add up. (Leverage and position size are checked below as errors instead.)
 */
export function fitRiskToActions(s: Strategy): Strategy {
  let exp = s.risk.maxTotalExposurePct;
  // The cap is on margin, so it only has to fit the largest single order's share of the budget.
  for (const a of s.actions) {
    if (a.type !== "open" || a.size.unit !== "pct_equity") continue;
    exp = Math.max(exp, a.size.value);
  }
  exp = Math.min(100_000, exp);
  return exp === s.risk.maxTotalExposurePct ? s : { ...s, risk: { ...s.risk, maxTotalExposurePct: exp } };
}

/** Throwing variant for trusted fixtures and tests. */
export function defineStrategy(input: StrategyInput): Strategy {
  const r = validateStrategy(input);
  if (!r.ok) throw new Error(`Invalid strategy:\n${r.errors.map((e) => `  ${e.path}: ${e.message}`).join("\n")}`);
  return r.strategy;
}

function zodIssues(err: z.ZodError): Issue[] {
  return err.issues.map((i) => ({ severity: "error", path: pathOf(i.path), message: i.message }));
}

export function semanticIssues(s: Strategy): Issue[] {
  const out: Issue[] = [];
  const err = (path: string, message: string) => out.push({ severity: "error", path, message });
  const warn = (path: string, message: string) => out.push({ severity: "warning", path, message });

  // ---- unique ids across the whole graph (they are graph node ids) ----
  const seen = new Map<string, string>();
  const claim = (id: string, path: string) => {
    const prev = seen.get(id);
    if (prev) err(path, `duplicate id "${id}" (already used at ${prev})`);
    else seen.set(id, path);
  };
  s.signals.forEach((x, i) => claim(x.id, `signals[${i}].id`));
  s.triggers.forEach((x, i) => claim(x.id, `triggers[${i}].id`));
  s.actions.forEach((x, i) => claim(x.id, `actions[${i}].id`));

  const signals = new Map(s.signals.map((x) => [x.id, x]));
  const triggerIds = new Set(s.triggers.map((t) => t.id));
  const usedSignals = new Set<string>();
  const usedTriggers = new Set<string>();

  // ---- trigger refs resolve to real signal fields of the right type ----
  s.triggers.forEach((t, ti) => {
    for (const { ref, as } of exprRefs(t.when)) {
      const [sid, field] = ref.split(".") as [string, string];
      const sig = signals.get(sid);
      const path = `triggers[${ti}].when`;
      if (!sig) {
        err(path, `"${ref}": no signal with id "${sid}"`);
        continue;
      }
      usedSignals.add(sid);
      const ft = fieldType(sig.kind as SignalKind, field);
      if (!ft) {
        const known = Object.keys(SIGNAL_KINDS[sig.kind as SignalKind].fields).join(", ");
        err(path, `"${ref}": ${sig.kind} signals have no field "${field}" (fields: ${known})`);
      } else if (ft !== as) {
        err(path, `"${ref}" is a ${ft} field but is used as a ${as}`);
      }
    }
  });

  // ---- actions ----
  const opened = new Set<string>();
  for (const a of s.actions) {
    if (a.type === "open") opened.add(instrumentKey(a.instrument));
  }
  s.actions.forEach((a, ai) => {
    const p = `actions[${ai}]`;
    a.on.forEach((tid, k) => {
      if (!triggerIds.has(tid)) err(`${p}.on[${k}]`, `no trigger with id "${tid}"`);
      usedTriggers.add(tid);
    });

    // Take-profit ladders: rungs go up, and together they sell at most the whole position.
    const ex = "exits" in a ? (a.exits as import("./actions.ts").Exits | undefined) : undefined;
    if (ex?.takeProfits?.length) {
      const steps = ex.takeProfits;
      const total = steps.reduce((n, st) => n + st.sell, 0);
      if (total > 1.0001) err(`${p}.exits.takeProfits`, `the rungs sell ${Math.round(total * 100)}% of the position together; at most 100%`);
      const kinds = new Set(steps.map((st) => Object.keys(st.at)[0]));
      if (kinds.size > 1) err(`${p}.exits.takeProfits`, "every rung uses the same kind of level (all % moves, or all prices)");
      const val = (l: (typeof steps)[number]["at"]) => ("pct" in l ? l.pct : "positionPct" in l ? l.positionPct : "price" in l ? l.price : "mcap" in l ? l.mcap : l.prob);
      for (let k = 1; k < steps.length; k++) if (val(steps[k]!.at) <= val(steps[k - 1]!.at)) err(`${p}.exits.takeProfits[${k}]`, "rungs go from the lowest level to the highest");
      if (ex.takeProfit) warn(`${p}.exits.takeProfit`, "a single take-profit closes everything: with a ladder, leave takeProfit out");
      if (a.type === "open" && a.instrument.kind === "synth") err(`${p}.exits.takeProfits`, "Papertrade positions close whole, so a ladder can't sell part of one");
    }
    // Buying more on dips: same kind of level for every rung, each further from the entry than the last.
    if (ex?.buyMore?.length) {
      const steps = ex.buyMore;
      const kinds = new Set(steps.map((st) => Object.keys(st.at)[0]));
      if (kinds.size > 1) err(`${p}.exits.buyMore`, "every buy-more rung uses the same kind of level");
      const rel = steps.every((st) => "pct" in st.at || "positionPct" in st.at);
      const v = (l: Level) => ("pct" in l ? l.pct : "positionPct" in l ? l.positionPct : "price" in l ? l.price : "mcap" in l ? l.mcap : l.prob);
      for (let k = 1; k < steps.length; k++) {
        const a0 = v(steps[k - 1]!.at), a1 = v(steps[k]!.at);
        if (rel ? a1 <= a0 : a1 === a0) err(`${p}.exits.buyMore[${k}]`, "each buy-more rung sits further from the entry than the one before");
      }
      if (a.type === "open" && a.instrument.kind === "synth") err(`${p}.exits.buyMore`, "Papertrade positions can't be added to");
      if (steps.reduce((n, st) => n + st.add, 0) > 10) err(`${p}.exits.buyMore`, "the rungs together add at most 10× the first buy");
    }
    if (ex?.breakevenAfterTp && !ex.takeProfits?.length) warn(`${p}.exits.breakevenAfterTp`, "break-even moves the stop after the first ladder rung: add takeProfits");
    // Market-cap levels and token-health exits need a Solana token: that's what they're measured on.
    if (ex?.sellIf && Object.keys(ex.sellIf).length) {
      const tokenish =
        (a.type === "open" && a.instrument.kind === "token") ||
        (a.type === "copy" && (a.leader.venue === "solana" || a.leader.venue === "pumpfun" || a.leader.venue === "screener" || a.leader.venue === "toptraders" || (a.leader.venue === "x" && a.leader.mode !== "views") || (a.leader.venue === "listings" && a.leader.source === "pumpfun")));
      if (!tokenish) err(`${p}.exits.sellIf`, "token-health exits work on Solana tokens only");
    }
    if (exitsUseMcap(ex)) {
      const tokenish =
        (a.type === "open" && a.instrument.kind === "token") ||
        (a.type === "copy" && (a.leader.venue === "solana" || a.leader.venue === "pumpfun" || a.leader.venue === "screener" || a.leader.venue === "toptraders" || (a.leader.venue === "x" && a.leader.mode !== "views") || (a.leader.venue === "listings" && a.leader.source === "pumpfun")));
      if (!tokenish) err(`${p}.exits`, "market-cap levels ({ mcap }) work on Solana tokens only");
      if (ex?.stopLoss && "mcap" in ex.stopLoss && ex.takeProfit && "mcap" in ex.takeProfit && ex.stopLoss.mcap >= ex.takeProfit.mcap) err(`${p}.exits`, "the stop's market cap must be under the take-profit's");
    }
    if (ex?.trailingFromPct != null && ex.trailingStopPct == null) err(`${p}.exits.trailingFromPct`, "trailingFromPct arms a trailing stop: set trailingStopPct too");

    if (a.type === "open") {
      const inst = a.instrument;
      if (isLongOnly(inst) && a.side === "short") err(`${p}.side`, `${inst.kind} instruments can only be bought (long)`);
      if (inst.kind !== "perp" && inst.kind !== "synth" && a.leverage > 1) err(`${p}.leverage`, `leverage only applies to perps`);
      if (inst.kind === "synth") {
        // Papertrade busts ~0.048% before zero equity, and a close takes a second or two to land:
        // in a fast move the price can travel ~0.1% in that time (0.1% × leverage of the position).
        const L = a.leverage;
        const bustPct = Math.max(0, 100 * (1 - L * 0.00048));
        const lagPct = 0.1 * L;
        const sl = a.exits.stopLoss;
        const stopPos = sl ? ("positionPct" in sl ? sl.positionPct : "pct" in sl ? sl.pct * L : null) : null;
        const move = `${(100 / L).toFixed(L >= 1000 ? 2 : 1)}%`;
        if (L >= 500)
          warn(`${p}.leverage`, `at ${L}× a ${move} move busts it, faster than any stop can close it: count on losing the whole margin, not on the stop`);
        else if (L >= 100) warn(`${p}.leverage`, `at ${L}× a ${move} move against the position busts it on Papertrade, and the whole margin is lost`);
        if (L < 500 && stopPos != null && stopPos + lagPct >= bustPct)
          warn(`${p}.exits.stopLoss`, `this stop sits too close to the bust price: in a fast move the close can land after the bust. Use a tighter stop or less leverage`);
      }
      if (a.leverage > s.risk.maxLeverage) err(`${p}.leverage`, `leverage ${a.leverage}× exceeds the strategy max of ${s.risk.maxLeverage}×`);
      if (a.size.unit === "pct_equity" && a.size.value > s.risk.maxPositionPct)
        err(`${p}.size`, `${a.size.value}% exceeds maxPositionPct (${s.risk.maxPositionPct}%)`);
      if (a.order.type === "limit" && a.order.limitPrice == null) err(`${p}.order.limitPrice`, "limit orders need a limitPrice");

      // Bounded-loss positions (buying outcome shares) may skip the stop; everything else needs one.
      const boundedLoss = inst.kind === "outcome";
      if (s.risk.requireStopLoss && !a.exits.stopLoss && !boundedLoss)
        err(`${p}.exits.stopLoss`, "a stop-loss is required on every position (risk.requireStopLoss)");
      checkLevel(inst, a.exits.takeProfit, `${p}.exits.takeProfit`, err);
      checkLevel(inst, a.exits.stopLoss, `${p}.exits.stopLoss`, err);
      if (a.leverage > 1 && a.exits.stopLoss && "positionPct" in a.exits.stopLoss && a.exits.stopLoss.positionPct >= 90)
        warn(`${p}.exits.stopLoss`, `a ${a.exits.stopLoss.positionPct}% stop on a ${a.leverage}× position sits at or past liquidation, so it may never fire`);
      if (a.leverage > 1 && a.exits.stopLoss && "pct" in a.exits.stopLoss && a.exits.stopLoss.pct * a.leverage >= 90)
        warn(`${p}.exits.stopLoss`, `a ${a.exits.stopLoss.pct}% price stop at ${a.leverage}× sits at or past liquidation, so it may never fire`);
      if (inst.kind === "token" && a.exits.stopLoss)
        warn(`${p}.exits.stopLoss`, "AMM tokens have no native stop orders; the agent sells at market when hit and may fill worse in thin liquidity");
      if (inst.kind === "token" && !a.order.maxPriceImpactBps)
        warn(`${p}.order`, `no maxPriceImpactBps; the policy default (${s.risk.token.maxPriceImpactBps} bps) will be used`);
    }

    if (a.type === "open" && a.size.unit === "supply_pct") err(`${p}.size`, "a share of the supply only works for copies of Solana tokens; give the amount in SOL, USD or as a share of the budget");

    if (a.type === "copy") {
      const l = a.leader;
      const tokens = l.venue === "solana" || l.venue === "toptraders" || l.venue === "pumpfun" || l.venue === "screener" || (l.venue === "x" && l.mode === "calls") || (l.venue === "listings" && l.source === "pumpfun");
      if (a.size.unit === "supply_pct" && !tokens) err(`${p}.size`, "a share of the supply only works for Solana tokens; give the amount in USD or as a share of the budget");
      const hasEntry = l.venue === "solana" || l.venue === "toptraders" || l.venue === "pumpfun" || (l.venue === "x" && l.mode === "calls");
      if (a.entry === "leader_entry" && !hasEntry) err(`${p}.entry`, "waiting for the leader's entry works for Solana wallets, top traders, X calls and pump.fun callouts, which have one");
      if (a.leverage != null && a.leverage > s.risk.maxLeverage) err(`${p}.leverage`, `leverage ${a.leverage}× exceeds the strategy max of ${s.risk.maxLeverage}×`);
      if (a.leader.venue === "solana" && a.leverage != null && a.leverage > 1) err(`${p}.leverage`, "leverage only applies to Hyperliquid copies");
      if (a.leader.venue === "x" && a.leader.mode === "views") {
        if (!a.exits.stopLoss && !a.exits.timeExitHours && !a.exits.takeProfit && !a.exits.trailingStopPct)
          warn(`${p}.exits`, "no exits set: each position stays open until the strategy's own rules or you close it");
      } else if (a.leader.venue === "x") {
        if (a.leverage != null && a.leverage > 1) err(`${p}.leverage`, "calls from X are bought as Solana tokens, without leverage");
        if (a.inverse || a.leaderSide) err(`${p}.inverse`, "calls from X can be copied, not faded: a Solana token can't be shorted");
        if (!a.exits.stopLoss && !a.exits.timeExitHours && !a.exits.takeProfit && !a.exits.trailingStopPct)
          warn(`${p}.exits`, "no exits set: each position stays open until the strategy's own rules or you close it");
      }
      if (a.leader.venue === "listings") {
        const pump = a.leader.source === "pumpfun";
        if (pump && a.leverage != null && a.leverage > 1) err(`${p}.leverage`, "graduated pump.fun tokens are bought as Solana tokens, without leverage");
        if (pump && (a.inverse || a.leaderSide)) err(`${p}.inverse`, "a Solana token can't be shorted");
        if (a.leaderSide) err(`${p}.leaderSide`, "new listings have no side to follow: use inverse to short them");
        if (!a.exits.stopLoss && !a.exits.timeExitHours && !a.exits.takeProfit && !a.exits.trailingStopPct)
          warn(`${p}.exits`, "no exits set: each position stays open until the strategy's own rules or you close it");
      }
      if (a.leader.venue === "screener") {
        const f = a.leader.filters;
        if (a.leverage != null && a.leverage > 1) err(`${p}.leverage`, "screened tokens are bought as Solana tokens, without leverage");
        if (a.inverse || a.leaderSide) err(`${p}.inverse`, "a Solana token can't be shorted");
        if (f.minCurvePct != null && f.maxCurvePct != null && f.minCurvePct > f.maxCurvePct) err(`${p}.leader.filters`, "the lowest curve % must be under the highest");
        if (f.minMarketCapUsd != null && f.maxMarketCapUsd != null && f.minMarketCapUsd >= f.maxMarketCapUsd) err(`${p}.leader.filters`, "the lowest market cap must be under the highest");
        if (f.graduated && (f.minCurvePct != null || f.maxCurvePct != null)) err(`${p}.leader.filters`, "graduated tokens have left the curve: drop the curve % or graduated");
        if (Object.keys(f).filter((k) => k !== "sortBy").length < 2) warn(`${p}.leader.filters`, "a screener this open matches a flood of tokens: add a few filters");
        if (!a.exits.stopLoss && !a.exits.timeExitHours && !a.exits.takeProfit && !a.exits.trailingStopPct && !a.exits.takeProfits?.length)
          warn(`${p}.exits`, "no exits set: each position stays open until the strategy's own rules or you close it");
      }
      if (a.leader.venue === "pumpfun") {
        if (a.leverage != null && a.leverage > 1) err(`${p}.leverage`, "pump.fun callouts are bought as Solana tokens, without leverage");
        if (a.inverse || a.leaderSide) err(`${p}.inverse`, "a Solana token can't be shorted");
        if (!a.exits.stopLoss && !a.exits.timeExitHours && !a.exits.takeProfit && !a.exits.trailingStopPct)
          warn(`${p}.exits`, "no exits set: each position stays open until the strategy's own rules or you close it");
      }
      const solanaTokens = a.leader.venue === "screener" || a.leader.venue === "toptraders" || a.leader.venue === "pumpfun" || a.leader.venue === "solana" || (a.leader.venue === "x" && a.leader.mode !== "views") || (a.leader.venue === "listings" && a.leader.source === "pumpfun");
      if (a.filters && !solanaTokens) err(`${p}.filters`, "token filters apply to Solana tokens only (wallet copies, calls from X, pump.fun graduates)");
      if (a.filters?.minMarketCapUsd != null && a.filters.maxMarketCapUsd != null && a.filters.minMarketCapUsd >= a.filters.maxMarketCapUsd) err(`${p}.filters`, "the lowest market cap must be under the highest");
      if (a.filters?.minAgeMinutes != null && a.filters.maxAgeMinutes != null && a.filters.minAgeMinutes >= a.filters.maxAgeMinutes) err(`${p}.filters`, "the youngest age must be under the oldest");
      if (a.leader.venue === "toptraders") {
        if (a.leverage != null && a.leverage > 1) err(`${p}.leverage`, "copied token buys are Solana tokens, without leverage");
        if (a.inverse || a.leaderSide) err(`${p}.inverse`, "a Solana token can't be shorted");
      }
      if (a.leader.venue === "solana" && a.leaderSide) err(`${p}.leaderSide`, "following only longs or shorts works for Hyperliquid traders only");
      if (a.leader.venue === "solana" && a.inverse) err(`${p}.inverse`, "doing the opposite works for Hyperliquid traders only: a Solana token can't be shorted");
    }

    if (a.type === "close" && a.target !== "all") {
      if (!opened.has(instrumentKey(a.target.instrument)))
        warn(`${p}.target`, "closes an instrument this strategy never opens");
    }
  });

  // Only a pure copy strategy may run without signals and triggers.
  const onlyCopies = s.actions.every((a) => a.type === "copy");
  if (!onlyCopies && !s.signals.length) err("signals", "add at least one signal");
  if (!onlyCopies && !s.triggers.length) err("triggers", "add at least one trigger");

  // ---- graph hygiene ----
  s.signals.forEach((x, i) => !usedSignals.has(x.id) && warn(`signals[${i}]`, `signal "${x.id}" is not used by any trigger`));
  s.triggers.forEach((x, i) => !usedTriggers.has(x.id) && warn(`triggers[${i}]`, `trigger "${x.id}" does not drive any action`));
  if (!s.actions.some((a) => a.type === "close") && s.actions.some((a) => a.type === "open"))
    warn("actions", "no close action: positions only exit via their own TP/SL/time exits");
  s.signals.forEach((x, i) => {
    if (x.kind === "calendar" && x.params.event === "custom" && !x.params.at) err(`signals[${i}].params.at`, "custom calendar events need `at`");
  });

  return out;
}

function checkLevel(inst: Instrument, level: Level | undefined, path: string, err: (p: string, m: string) => void) {
  if (!level) return;
  if ("prob" in level && inst.kind !== "outcome") err(path, "prob levels only apply to prediction outcomes");
}

/**
 * What Jinx trades: perps on Phoenix and prediction markets on Jupiter, both on Solana. Anything else
 * in a strategy (instruments and copy actions from older strategies, the retired trader signal) is out of scope
 * for new drafts and runs that trade; it can still run as alerts.
 */
export function scopeProblems(s: Pick<Strategy, "actions"> & { signals?: Strategy["signals"] }): string[] {
  const out: string[] = [];
  const what = (i: Instrument): string | null =>
    i.kind === "perp" ? (i.venue === "phoenix" ? null : "perps outside Phoenix")
    : i.kind === "outcome" ? (i.venue === "jupiter" ? null : i.venue === "polymarket" ? "Polymarket markets (they are watch-only)" : "prediction markets outside Jupiter")
    : i.kind === "token" ? "Solana tokens"
    : i.kind === "spot" ? "spot pairs"
    : "synthetic markets";
  s.actions.forEach((a, n) => {
    const inst = a.type === "open" ? a.instrument : a.type === "close" && a.target !== "all" ? a.target.instrument : null;
    const bad = inst && what(inst);
    if (bad) out.push(`actions[${n}]: Jinx trades perps on Phoenix and prediction markets on Jupiter, not ${bad}`);
    if (a.type === "copy") out.push(`actions[${n}]: Jinx doesn't copy other people's trades; write the rules for your own Phoenix perp or prediction market instead`);
  });
  s.signals?.forEach((sig, n) => {
    if (sig.kind === "trader") out.push(`signals[${n}]: the trader signal is retired and has no data any more`);
  });
  return out;
}
