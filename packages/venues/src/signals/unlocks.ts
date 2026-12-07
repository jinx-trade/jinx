import type { Http } from "../http.ts";
import type { SignalProvider } from "../types.ts";
import { defineProvider, type Fields } from "./common.ts";

/**
 * Token unlocks from DefiLlama's open emissions dataset (no key): each project's vesting schedule,
 * with its scheduled cliff unlocks. Fields are about cliffs (a block of tokens on one day), the ones
 * that move prices; steady linear vesting isn't an event.
 */

export const EMISSIONS_URL = "https://defillama-datasets.llama.fi/emissions";

/** Coin tickers → DefiLlama emission projects, checked by hand 2026-10-20. */
export const UNLOCK_PROJECTS: Record<string, string> = {
  ARB: "arbitrum-foundation",
  OP: "optimism-foundation",
  SUI: "sui-foundation",
  APT: "aptos",
  STRK: "starknet-bridge",
  ZK: "zksync-era",
  WLD: "worldcoin",
  ENA: "ethena",
  EIGEN: "eigencloud",
  PYTH: "pyth",
  TIA: "celestia",
  ZRO: "layerzero",
  HYPE: "hyperliquid",
  PUMP: "pump",
  SEI: "sei",
  BERA: "berachain",
  MON: "monad",
  JUP: "jupiter",
  KAITO: "kaito",
  ME: "magic-eden",
  ONDO: "ondo-finance",
  AVAX: "avalanche",
  DYDX: "dydx",
  IMX: "immutablex",
  JTO: "jito",
  PENGU: "pudgy-penguins",
  XPL: "plasma",
  LIT: "lighter",
  MOVE: "movement",
};

export interface Emissions {
  documentedData?: { data?: { label: string; data: { timestamp: number; unlocked: number }[] }[] };
  metadata?: { events?: { timestamp: number; noOfTokens?: number[]; unlockType?: string; category?: string }[] };
  supplyMetrics?: { maxSupply?: number };
}

const HOUR = 3_600_000;
const r2 = (x: number) => Math.round(x * 100) / 100;

/**
 * The next and the last cliff unlock: hours until / since, tokens, and as a percent of what's
 * unlocked now (so "an unlock over 2% of the supply" means 2% more tokens on the market), plus how
 * much of the max supply is unlocked.
 */
export function unlockFields(e: Emissions, now: number): Fields | null {
  const series = e.documentedData?.data ?? [];
  if (!series.length) return null;
  const t = now / 1000;
  let circulating = 0;
  for (const s of series) {
    let v = 0;
    for (const p of s.data) if (p.timestamp <= t) v = p.unlocked;
    circulating += v;
  }
  // Cliffs on the same moment (team and investors together) are one unlock.
  const cliffs = new Map<number, number>();
  for (const ev of e.metadata?.events ?? []) {
    if (ev.unlockType !== "cliff") continue;
    const n = (ev.noOfTokens ?? []).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
    if (n > 0) cliffs.set(ev.timestamp, (cliffs.get(ev.timestamp) ?? 0) + n);
  }
  const times = [...cliffs.keys()].sort((a, b) => a - b);
  const next = times.find((x) => x > t);
  const last = [...times].reverse().find((x) => x <= t);
  const pct = (n: number) => (circulating > 0 ? r2((n / circulating) * 100) : null);
  return {
    hours_until: next != null ? r2((next * 1000 - now) / HOUR) : null,
    unlock_tokens: next != null ? cliffs.get(next)! : null,
    unlock_pct: next != null ? pct(cliffs.get(next)!) : null,
    hours_since: last != null ? r2((now - last * 1000) / HOUR) : null,
    last_unlock_pct: last != null ? pct(cliffs.get(last)!) : null,
    unlocked_pct: e.supplyMetrics?.maxSupply ? r2((circulating / e.supplyMetrics.maxSupply) * 100) : null,
  };
}

/** The DefiLlama project for a coin ("ARB") or a project slug given as is. */
export function unlockProject(coin: string, project?: string): string | null {
  if (project) return project.trim().toLowerCase();
  return UNLOCK_PROJECTS[coin.trim().toUpperCase().replace(/^\$/, "")] ?? null;
}

export function unlockProvider(http: Http, base = EMISSIONS_URL, onError?: (k: string, e: unknown) => void): SignalProvider {
  return defineProvider(
    ["unlock"],
    "live",
    async (s, now) => {
      const slug = unlockProject(s.params.coin, s.params.project);
      if (!slug) return null;
      // Schedules change rarely: a few hours' cache keeps this to a few calls a day per project.
      const e = await http.json<Emissions>(`${base}/${encodeURIComponent(slug)}`, { ttlMs: 6 * HOUR, timeoutMs: 30_000 });
      return unlockFields(e, now);
    },
    onError,
  );
}
