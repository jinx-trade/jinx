import { validateStrategy, type StrategyInput } from "@jinx/strategy";
import { crowdedFade, fedPivot } from "@jinx/strategy/examples";
import type { Catalog, MarketListing } from "@jinx/venues";
import type { GenerateResult } from "./generate.ts";

/**
 * Deterministic thesis → strategy generator, used when Claude isn't configured
 * or is unavailable. It routes by keywords, resolves real instruments through
 * the catalog (Phoenix perps, Jupiter prediction markets) and always
 * returns a strategy that passes validation (worst case: alerts-only).
 */

const MAJORS = ["BTC", "ETH", "SOL", "HYPE", "DOGE", "XRP", "SUI", "AVAX", "LINK", "BNB"];
const STOCKS = ["NVDA", "TSLA", "AAPL", "MSFT", "AMZN", "META", "GOOGL", "AMD", "COIN", "HOOD", "MSTR", "PLTR", "NFLX"];

const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "strategy";
const sid = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "s_$1").slice(0, 30) || "x";

/** First standalone number that isn't a percentage, a leverage ("3x") or a SOL size. */
function firstNumber(text: string): number | undefined {
  const m = text.match(/(?<![\w$.,])(\d+(?:[.,]\d+)?)(?![\d.,])(?!\s*(?:%|x\b|sol\b))/i);
  return m ? Number(m[1]!.replace(",", ".")) : undefined;
}
/** "dips 10%", "drops 5 %", "down 8%" → 10, 5, 8 */
function dipPct(text: string): number | undefined {
  const m = text.match(/\b(?:dips?|drops?|falls?|down|dumps?)\s+(?:by\s+)?(\d+(?:[.,]\d+)?)\s*%/i);
  return m ? Number(m[1]!.replace(",", ".")) : undefined;
}
function cashtags(text: string): string[] {
  return [...text.matchAll(/\$([A-Za-z][A-Za-z0-9]{1,14})/g)].map((m) => m[1]!.toUpperCase());
}
function mentioned(text: string, list: string[]): string | undefined {
  const up = ` ${text.toUpperCase().replace(/[^A-Z0-9$]+/g, " ")} `;
  return list.find((s) => up.includes(` ${s} `) || up.includes(` $${s} `));
}

async function find(catalog: Catalog, product: Parameters<Catalog["list"]>[0], q: string, pick?: (r: MarketListing) => boolean) {
  try {
    const rows = await catalog.list(product, { search: q, limit: 10 });
    return (pick ? rows.find(pick) : undefined) ?? rows[0];
  } catch {
    return undefined;
  }
}

function keywordsOf(thesis: string): string[] {
  const words = thesis.split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}$#@]/gu, "")).filter((w) => w.length > 3);
  return words.length ? words.slice(0, 4) : [thesis.trim().slice(0, 40) || "market"];
}

function alertsOnly(thesis: string): StrategyInput {
  const tag = cashtags(thesis)[0];
  return {
    schemaVersion: 1,
    id: slug(`watch-${tag ?? thesis.split(/\s+/).slice(0, 4).join(" ")}`),
    name: tag ? `Watch $${tag}` : "Thesis watch",
    thesis,
    tags: ["alerts"],
    signals: [{ id: "chatter", kind: "social", params: tag ? { cashtags: [tag] } : { keywords: keywordsOf(thesis) } }],
    triggers: [
      {
        id: "chatter_spike",
        label: "Bullish chatter spike",
        when: { op: "and", args: [
          { op: "gt", left: { ref: "chatter.mentions_change_1h_pct" }, right: { value: 150 } },
          { op: "gt", left: { ref: "chatter.sentiment" }, right: { value: 0.3 } },
        ] },
        forMinutes: 10,
        cooldownMinutes: 240,
      },
    ],
    actions: [{ id: "alert", type: "notify", on: ["chatter_spike"], channel: "telegram", message: `Signal for your thesis: ${thesis.slice(0, 200)}` }],
  };
}

async function perpMomentum(thesis: string, symbol: string, catalog: Catalog): Promise<StrategyInput | null> {
  const row = await find(catalog, "perps", symbol, (r) => r.label.toUpperCase() === symbol || r.label.toUpperCase().endsWith(`:${symbol}`));
  if (!row || row.instrument.kind !== "perp") return null;
  const inst = row.instrument;
  const bearish = /\b(short|dump|crash|bear|fade|top|overvalued|down)\b/i.test(thesis);
  const earnings = /earnings|report|print|q[1-4]/i.test(thesis);
  const signals: StrategyInput["signals"] = [{ id: "px", kind: "price", label: row.label, params: { instrument: inst } }];
  if (earnings) signals.push({ id: "er", kind: "calendar", params: { event: "earnings", symbol } });
  const when = earnings
    ? { op: "between" as const, value: { ref: "er.hours_until" }, min: { value: 2 }, max: { value: 48 } }
    : bearish
      ? { op: "lt" as const, left: { ref: "px.change_24h_pct" }, right: { value: -3 } }
      : { op: "gt" as const, left: { ref: "px.change_24h_pct" }, right: { value: 3 } };
  const side = bearish ? "short" : "long";
  return {
    schemaVersion: 1,
    id: slug(`${symbol}-${earnings ? "earnings" : side}`),
    name: `${symbol} ${earnings ? "earnings drift" : side === "long" ? "momentum" : "breakdown"}`,
    thesis,
    tags: ["perps", earnings ? "earnings" : "momentum"],
    risk: { maxPositionPct: 100 },
    signals,
    triggers: [
      { id: "entry", when, forMinutes: earnings ? 0 : 15 },
      ...(earnings ? [{ id: "pre_print_exit", when: { op: "lt" as const, left: { ref: "er.hours_until" }, right: { value: 1 } } }] : []),
    ],
    actions: [
      {
        id: "open",
        type: "open",
        on: ["entry"],
        instrument: inst,
        side,
        // no amount in the thesis: the whole budget picked at start
        size: { unit: "pct_equity", value: 100 },
        leverage: 2,
        exits: { takeProfit: { pct: earnings ? 8 : 12 }, stopLoss: { pct: earnings ? 4 : 5 }, ...(earnings ? {} : { trailingStopPct: 6 }) },
      },
      ...(earnings ? [{ id: "flat", type: "close" as const, on: ["pre_print_exit"], target: "all" as const }] : []),
    ],
  };
}

async function withRealPrediction<T extends StrategyInput>(base: T, catalog: Catalog, query: string): Promise<{ s: T; notes: string[] }> {
  const row = await find(catalog, "predictions", query);
  const s = structuredClone(base) as T;
  if (row && row.instrument.kind === "outcome") {
    const inst = row.instrument;
    const re = (o: unknown): unknown =>
      Array.isArray(o) ? o.map(re) : o && typeof o === "object"
        ? (o as { kind?: string }).kind === "outcome" ? inst : Object.fromEntries(Object.entries(o).map(([k, v]) => [k, re(v)]))
        : o;
    return { s: re(s) as T, notes: [`Using prediction market “${row.name ?? row.label}”.`] };
  }
  return { s, notes: ["No live prediction market matched; the outcome legs use a placeholder market id."] };
}

/** "long 0.5 SOL now": an order, not a thesis. No exits or extra rules unless asked for. */
export function isPlainOrder(thesis: string): boolean {
  return /^\s*(buy|long|short|go long|go short|ape)\b/i.test(thesis) && !/\b(stop|take.?profit|tp|sl|target|trail|exit|sell|if|when|unless|until|after|dip|breakout|drops?|falls?|rises?)\b/i.test(thesis);
}

/** Keep the first open action, fire it once at the current price, and hold: no exits, no other rules. */
export function asPlainOrder(s: StrategyInput): StrategyInput {
  const open = (s.actions as { type: string; instrument?: unknown; exits?: unknown; on?: string[] }[]).find((a) => a.type === "open");
  if (!open) return s;
  const price = (s.signals as { id: string; kind: string; params?: { instrument?: unknown } }[]).find((x) => x.kind === "price" && JSON.stringify(x.params?.instrument) === JSON.stringify(open.instrument));
  const px = price ?? { id: "px", kind: "price", params: { instrument: open.instrument } };
  return {
    ...s,
    signals: [px] as StrategyInput["signals"],
    triggers: [{ id: "now", label: "Right away", when: { op: "gt", left: { ref: `${px.id}.price` }, right: { value: 0 } }, maxFires: 1 }] as StrategyInput["triggers"],
    actions: [{ ...open, on: ["now"], exits: {}, reentry: "never" }] as StrategyInput["actions"],
  };
}

export async function templateStrategy(thesis: string, catalog: Catalog): Promise<GenerateResult> {
  const t = thesis.toLowerCase();
  const notes: string[] = ["Generated by the template engine (configure ANTHROPIC_API_KEY for full AI generation)."];
  let s: StrategyInput | null = null;

  try {
    const stock = mentioned(thesis, STOCKS);
    const major = mentioned(thesis, MAJORS);

    if (/\bfed\b|fomc|rate cut|rates|powell|cpi|inflation/i.test(t)) {
      const r = await withRealPrediction(fedPivot as StrategyInput, catalog, "fed");
      notes.push(...r.notes);
      s = { ...r.s, thesis };
    } else if (/funding|crowded|overleveraged|fade the crowd|squeeze/i.test(t)) {
      const sym = major ?? "SOL";
      s = JSON.parse(JSON.stringify(crowdedFade).replaceAll('"SOL"', `"${sym}"`).replaceAll("sol_funding", `${sid(sym)}_funding`).replaceAll("short_sol", `short_${sid(sym)}`).replaceAll("exit_sol", `exit_${sid(sym)}`)) as StrategyInput;
      s = { ...s, id: slug(`${sym}-crowded-fade`), name: `${sym} Crowded Fade`, thesis };
    } else if (stock) {
      s = await perpMomentum(thesis, stock, catalog);
    } else if (major) {
      s = await perpMomentum(thesis, major, catalog);
    }
  } catch (e) {
    notes.push(`Template routing failed (${(e as Error).message}).`);
  }

  if (!s) s = alertsOnly(thesis);
  if (isPlainOrder(thesis)) s = asPlainOrder(s);
  const v = validateStrategy(s);
  if (v.ok) return { strategy: v.strategy, warnings: v.warnings, rationale: "", source: "template", notes };
  const fallback = validateStrategy(alertsOnly(thesis));
  if (!fallback.ok) throw new Error(`template fallback invalid: ${fallback.errors.map((e) => e.message).join("; ")}`);
  return {
    strategy: fallback.strategy,
    warnings: fallback.warnings,
    rationale: "",
    source: "template",
    notes: [...notes, `Template output failed validation (${v.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}); created an alerts-only watcher.`],
  };
}
