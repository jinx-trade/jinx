import type { Engine } from "@jinx/engine";
import type { Strategy } from "@jinx/strategy";
import type { Accounts } from "./accounts.ts";
import { fingerprint, type LibraryEntry, type StrategyLibrary } from "./library.ts";

/**
 * How published strategies are used: runs started from each (or rebuilt to do exactly the same), the
 * people running them, and what they made. Results are only ever shown pooled, from at least
 * MIN_POOL runs that traded, as the median return on what went in and the share that's up, so no one
 * person's run can be read off. Computed from the engine every minute at most.
 */

export const MIN_POOL = 3;
const DAY = 86_400_000;

export interface Pooled {
  /** Runs that put money in. */
  runs: number;
  /** Median return on what went in, percent; null under MIN_POOL runs. */
  median: number | null;
  /** Share of those runs that are up, 0–1; null under MIN_POOL runs. */
  inProfit: number | null;
}

export interface StrategyStats {
  /** Every run started from it, practice and live. */
  runs: number;
  people: number;
  /** Running or paused right now. */
  running: number;
  runs7d: number;
  lastRunAt: number | null;
  live: Pooled;
  practice: Pooled;
  /**
   * The creator's own runs with real money that they shared on the leaderboard: their best return on
   * what went in. Shown until there are enough runs to pool (the creator chose to make these public).
   */
  creator: { returnPct: number; runs: number } | null;
}

const empty = (): StrategyStats => ({ runs: 0, people: 0, running: 0, runs7d: 0, lastRunAt: null, live: { runs: 0, median: null, inProfit: null }, practice: { runs: 0, median: null, inProfit: null }, creator: null });

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const pool = (xs: number[]): Pooled => (xs.length >= MIN_POOL ? { runs: xs.length, median: median(xs), inProfit: xs.filter((x) => x > 0).length / xs.length } : { runs: xs.length, median: null, inProfit: null });

/** The published strategy a run came from: recorded when it started, or (older runs) the same id and rules. */
export function runSource(accounts: Accounts | undefined, library: StrategyLibrary, run: { id: string; createdAt: number; strategy: Strategy }, cache = new Map<string, LibraryEntry | null>()): string | null {
  const recorded = accounts?.kvGet(`run_source:${run.id}`);
  if (recorded) return recorded;
  const id = run.strategy.id;
  if (!cache.has(id)) cache.set(id, library.get(id));
  const e = cache.get(id);
  if (!e || e.createdAt > run.createdAt) return null;
  try {
    return fingerprint(run.strategy) === e.fingerprint ? e.id : null;
  } catch {
    return null;
  }
}

export class StrategyStatsService {
  private readonly o: { engine: Engine; library: StrategyLibrary; accounts?: Accounts; now?: () => number };
  private cached: { at: number; stats: Promise<Map<string, StrategyStats>> } | null = null;

  constructor(o: { engine: Engine; library: StrategyLibrary; accounts?: Accounts; now?: () => number }) {
    this.o = o;
  }

  /** Stats by library id (fresh for a minute). */
  all(): Promise<Map<string, StrategyStats>> {
    const now = this.o.now?.() ?? Date.now();
    if (this.cached && now - this.cached.at < 60_000) return this.cached.stats;
    const stats = this.compute(now);
    this.cached = { at: now, stats };
    stats.catch(() => (this.cached = null));
    return stats;
  }

  /** Forget the cache (a run was just started or a strategy published). */
  touch() {
    this.cached = null;
  }

  private async compute(now: number): Promise<Map<string, StrategyStats>> {
    const { engine, library, accounts } = this.o;
    const out = new Map<string, StrategyStats>();
    const people = new Map<string, Set<string>>();
    const returns = new Map<string, { live: number[]; practice: number[] }>();
    const entries = new Map<string, LibraryEntry | null>();
    for (const d of await engine.listDeployments()) {
      if (d.alertsOnly) continue;
      const src = runSource(accounts, library, d, entries);
      if (!src) continue;
      const s = out.get(src) ?? empty();
      out.set(src, s);
      s.runs++;
      if (d.status === "running" || d.status === "paused") s.running++;
      if (now - d.createdAt < 7 * DAY) s.runs7d++;
      s.lastRunAt = Math.max(s.lastRunAt ?? 0, d.createdAt);
      const owner = accounts?.deploymentOwner(d.id);
      if (owner) (people.get(src) ?? people.set(src, new Set()).get(src)!).add(owner);
      const snap = await engine.getSnapshot(d.id).catch(() => null);
      const invested = snap?.investedUsd ?? null;
      if (!snap || !invested || !(invested > 0)) continue;
      const r = returns.get(src) ?? { live: [], practice: [] };
      returns.set(src, r);
      const ret = ((snap.realizedPnlUsd + snap.unrealizedPnlUsd) / invested) * 100;
      (d.mode === "live" ? r.live : r.practice).push(ret);
      // The creator's own shared live run: public by their choice, so it can stand for the strategy.
      if (d.mode === "live" && owner && owner === accounts?.strategyOwner(src) && accounts?.isShared(d.id)) {
        const c = s.creator ?? { returnPct: ret, runs: 0 };
        s.creator = { returnPct: Math.max(c.returnPct, ret), runs: c.runs + 1 };
      }
    }
    for (const [id, s] of out) {
      s.people = people.get(id)?.size ?? 0;
      const r = returns.get(id);
      s.live = pool(r?.live ?? []);
      s.practice = pool(r?.practice ?? []);
    }
    return out;
  }
}

/** Saved before publishing existed, by someone, run at least once, and readable: these stay public. */
export function keepPublished(e: LibraryEntry, owner: string | null, stats: StrategyStats | undefined): boolean {
  if (/^(thesis watch|watch \$)/i.test(e.strategy.name)) return false;
  if (e.strategy.thesis.length > 400) return false;
  return Boolean(owner) && (stats?.runs ?? 0) >= 1;
}
