"use client";
import { useSyncExternalStore } from "react";
import { API_URL } from "@/lib/api";

/**
 * Live market rows for the landing page, from the Jinx API (Phoenix perps, Jupiter predictions).
 * One shared poll for every section; nothing is invented when the API can't be reached: callers
 * get `null` and show names without numbers.
 */
export interface PerpRow {
  symbol: string;
  name: string;
  price: number;
  change: number | null;
  fundingHourly: number | null;
  maxLeverage: number | null;
}
export interface OddsRow {
  key: string;
  question: string;
  outcome: string | null;
  yes: number;
  category: string | null;
  closes: string | null;
  /** The event's picture from Jupiter, if it has one. */
  image: string | null;
}
export interface LiveState {
  perps: PerpRow[] | null;
  predictions: OddsRow[] | null;
  /** All prediction rows as listed, for the hero to find a market by name. */
  rawPredictions: OddsRow[] | null;
  at: number | null;
  failed: boolean;
}

type Raw = {
  rows: {
    label: string;
    name?: string;
    price: number | null;
    change24hPct?: number | null;
    fundingHourlyPct?: number | null;
    maxLeverage?: number | null;
    instrumentKey: string;
    meta?: Record<string, string | number | boolean | null>;
  }[];
};

const SKIP_PERPS = new Set(["HYPE"]);

let state: LiveState = { perps: null, predictions: null, rawPredictions: null, at: null, failed: false };
const subs = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let inflight = false;

function set(next: Partial<LiveState>) {
  state = { ...state, ...next };
  subs.forEach((f) => f());
}

async function get(path: string): Promise<Raw> {
  const r = await fetch(`${API_URL}${path}`, { cache: "no-store" });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

function toOdds(r: Raw["rows"][number]): OddsRow | null {
  if (r.price == null) return null;
  const parts = r.label.split(" · ");
  const question = r.name ?? parts[0] ?? r.label;
  const mid = parts.length >= 3 ? parts.slice(1, -1).join(" · ") : null;
  const named = mid && !/^yes$/i.test(mid) ? mid : null;
  // Date outcomes ("December 31, 2027") read as deadlines.
  const outcome = named && /^[A-Z][a-z]+ \d{1,2}(, \d{4})?$/.test(named) ? `By ${named}` : named;
  return {
    key: r.instrumentKey,
    question,
    outcome,
    yes: r.price,
    category: typeof r.meta?.category === "string" ? r.meta.category : null,
    closes: typeof r.meta?.closeTime === "string" ? r.meta.closeTime : null,
    image: typeof r.meta?.image === "string" && /^https:\/\//.test(r.meta.image) ? r.meta.image : null,
  };
}

async function load() {
  if (inflight) return;
  inflight = true;
  try {
    const [p, q] = await Promise.all([get("/markets/perps?limit=12"), get("/markets/predictions?limit=80")]);
    // The landing shows a short curated list; HYPE is left out so the page never reads as a Hyperliquid product.
    const perps = p.rows
      .filter((r) => r.price != null && !SKIP_PERPS.has(r.label))
      .map((r) => ({
        symbol: r.label,
        name: r.name ?? r.label,
        price: r.price as number,
        change: r.change24hPct ?? null,
        fundingHourly: r.fundingHourlyPct ?? null,
        maxLeverage: r.maxLeverage ?? null,
      }))
      .slice(0, 6);
    const raw = q.rows.map(toOdds).filter((x): x is OddsRow => !!x);
    // One outcome per question: the one the market is least sure about.
    const byQ = new Map<string, OddsRow>();
    for (const o of raw) {
      if (o.yes < 0.04 || o.yes > 0.96) continue;
      const cur = byQ.get(o.question);
      if (!cur || Math.abs(o.yes - 0.5) < Math.abs(cur.yes - 0.5)) byQ.set(o.question, o);
    }
    set({ perps, predictions: [...byQ.values()], rawPredictions: raw, at: Date.now(), failed: false });
  } catch {
    set({ failed: true });
  } finally {
    inflight = false;
  }
}

function subscribe(f: () => void) {
  subs.add(f);
  if (!timer) {
    load();
    timer = setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, 15_000);
  }
  return () => {
    subs.delete(f);
    if (!subs.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

const server: LiveState = { perps: null, predictions: null, rawPredictions: null, at: null, failed: false };

export function useLive(): LiveState {
  return useSyncExternalStore(subscribe, () => state, () => server);
}

/* ---------- formatting ---------- */
export const fmtUsd = (v: number) => {
  const d = v >= 1000 ? 0 : v >= 100 ? 2 : v >= 1 ? 2 : 4;
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
};
export const fmtPct = (v: number, d = 2) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(d)}%`;
export const fmtCents = (p: number) => `${(p * 100).toFixed(p < 0.1 ? 1 : 0)}¢`;
