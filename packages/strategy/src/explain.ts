import type { Strategy, Trigger } from "./strategy.ts";
import { clauses, evalExpr, evalOperand, type Expr, type ExprContext, type Lookup, type Operand, type Tri } from "./expr.ts";
import type { TriggerResult } from "./evaluate.ts";

/**
 * "Why hasn't it traded?": each rule's conditions checked one by one against the latest values, and
 * whatever holds a rule back once they're all true (a timer, a cooldown, a rule that has to re-arm,
 * a position it already holds). Pure: the run page feeds it the snapshot.
 */

export interface ClauseCheck {
  /** Position among `clauses(trigger.when).lines`. */
  index: number;
  op: Expr["op"];
  /** True, false, or null when a value it needs is missing. */
  ok: Tri;
  /** The value being compared (its left side), when it is one number or flag. */
  now: number | boolean | null;
  /** The line it's compared to (the right side), for comparisons and crossings. */
  target?: number | null;
  /** For `between`. */
  range?: [number | null, number | null];
  /** A crossing whose value is already past its line: it has to come back across before it can cross again. */
  past?: boolean;
  /** The first signal field the clause reads ("btc.rsi_14"), to name its unit. */
  ref?: string;
}

export type RuleWait =
  | { kind: "conditions"; open: number }
  | { kind: "no_data"; refs: string[] }
  | { kind: "timer"; heldMin: number; needMin: number }
  | { kind: "cooldown"; until: number }
  | { kind: "rearm" }
  | { kind: "done"; fires: number }
  | { kind: "holding" }
  | { kind: "bought_once" }
  | { kind: "ready" };

export interface RuleExplanation {
  id: string;
  wait: RuleWait;
  checks: ClauseCheck[];
}

const firstRef = (o: Operand): string | undefined => ("ref" in o ? o.ref : "args" in o ? firstRef(o.args[0]) ?? firstRef(o.args[1]) : "arg" in o ? firstRef(o.arg) : undefined);

/** Each top-level condition of `e`, checked against `lookup`. */
export function checkClauses(e: Expr, lookup: Lookup): ClauseCheck[] {
  const parts = e.op === "and" || e.op === "or" ? e.args : [e];
  return parts.map((c, index) => {
    const ctx: ExprContext = { lookup, prev: {}, next: {}, unknown: new Set() };
    const num = (o: Operand) => evalOperand(o, ctx);
    switch (c.op) {
      case "crosses_above":
      case "crosses_below": {
        const l = num(c.left), r = num(c.right);
        const known = l != null && r != null;
        // A cross needs two ticks, so here it only says which side the value is on.
        const past = known ? (c.op === "crosses_above" ? l > r : l < r) : undefined;
        return { index, op: c.op, ok: known ? false : null, now: l, target: r, ...(past ? { past } : {}), ref: firstRef(c.left) };
      }
      case "between":
        return { index, op: c.op, ok: evalExpr(c, ctx), now: num(c.value), range: [num(c.min), num(c.max)], ref: firstRef(c.value) };
      case "is": {
        const v = lookup(c.ref);
        return { index, op: c.op, ok: evalExpr(c, ctx), now: typeof v === "boolean" ? v : null, ref: c.ref };
      }
      case "gt":
      case "gte":
      case "lt":
      case "lte":
      case "eq":
      case "neq":
        return { index, op: c.op, ok: evalExpr(c, ctx), now: num(c.left), target: num(c.right), ref: firstRef(c.left) };
      default:
        return { index, op: c.op, ok: evalExpr(c, ctx), now: null };
    }
  });
}

/**
 * What one rule is waiting for. `holding`: action ids that hold an open position now; `actionFires`:
 * how often each action has acted (for actions that only ever buy once).
 */
export function explainRule(
  s: Strategy,
  t: Trigger,
  r: TriggerResult | undefined,
  lookup: Lookup,
  now: number,
  o: { holding?: ReadonlySet<string>; actionFires?: Readonly<Record<string, number>> } = {}
): RuleExplanation {
  const checks = checkClauses(t.when, lookup);
  const base = { id: t.id, checks };
  if (!r || r.value === null) {
    const refs = r?.unknown.length ? r.unknown : checks.filter((c) => c.ok === null && c.ref).map((c) => c.ref!);
    return { ...base, wait: { kind: "no_data", refs } };
  }
  if (r.value === false) {
    const logic = clauses(t.when).logic;
    const open = checks.filter((c) => c.ok !== true).length;
    return { ...base, wait: { kind: "conditions", open: logic === "OR" ? Math.min(open, 1) : open } };
  }
  // The condition is true right now.
  if (!r.met && t.forMinutes) return { ...base, wait: { kind: "timer", heldMin: r.since != null ? (now - r.since) / 60_000 : 0, needMin: t.forMinutes } };
  if (r.held === "max_fires") return { ...base, wait: { kind: "done", fires: r.fires ?? t.maxFires ?? 0 } };
  if (r.held === "cooldown" && r.lastFiredAt != null) return { ...base, wait: { kind: "cooldown", until: r.lastFiredAt + t.cooldownMinutes * 60_000 } };
  if (r.held === "already_fired") {
    // A buy that can't happen again until its position closes says so, rather than "re-arm".
    const buys = s.actions.filter((a) => a.type === "open" && a.on.includes(t.id));
    if (buys.length && buys.every((a) => "reentry" in a && a.reentry === "never" && (o.actionFires?.[a.id] ?? 0) > 0)) return { ...base, wait: { kind: "bought_once" } };
    if (buys.length && buys.every((a) => o.holding?.has(a.id))) return { ...base, wait: { kind: "holding" } };
    return { ...base, wait: { kind: "rearm" } };
  }
  return { ...base, wait: { kind: "ready" } };
}
