import type { DeploymentRecord, Engine, EngineEvent, Fill } from "@jinx/engine";
import { instrumentLabel, type Instrument } from "@jinx/strategy";
import type { Accounts, Profile } from "./accounts.ts";

/**
 * Jinx's social side, all opt-in: a person who claims a username gets a public profile with what
 * they chose to show (their live results in dollars and percent, the strategies they published
 * under their name, their trades), can be searched, ranked on the trader leaderboard and followed.
 * Nobody without a profile is ever shown. The e-mail and wallets are never part of it.
 */

/** Names nobody can take, and well-known traders' names, which only the matching X account can. */
const RESERVED = new Set(["jinx", "admin", "support", "help", "team", "official", "mod", "staff", "root", "api", "app", "settings", "wallets", "strategies", "leaderboard", "u", "me", "null", "undefined"]);
const KNOWN = new Set(["blknoiz06", "ansem", "pentosh1", "hsakatrades", "muststopmurad", "cented7", "orangie", "cryptokaleo", "kookcapitalllc", "cobie", "gcrclassic", "loomdart", "inversebrah", "slingoor", "frankdegods", "theunipcs", "notthreadguy", "elonmusk"]);

/** Why a username can't be used, or null when it can. `xHandle`: the X account linked to this user. */
export function usernameProblem(name: string, xHandle: string | null): string | null {
  const n = name.toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(n)) return "Use 3 to 20 letters, numbers or _.";
  if (RESERVED.has(n)) return "That username is reserved.";
  if (KNOWN.has(n) && n !== xHandle?.toLowerCase()) return "That name belongs to a known X account: connect that X account to claim it.";
  return null;
}

export interface TraderStats {
  days: number;
  /** Realized in the window plus what open positions show now, USD. */
  pnlUsd: number;
  /** pnl over the money put into trades in the window, percent. */
  returnPct: number | null;
  investedUsd: number;
  trades: number;
  closed: number;
  won: number;
  volumeUsd: number;
  lastTradeAt: number | null;
}

export interface TradeItem {
  at: number;
  kind: "buy" | "sell";
  name: string;
  side: "long" | "short" | null;
  usd: number | null;
  pnlUsd: number | null;
  reason: string;
  strategyName: string;
  /** The published strategy it came from, to run the same. */
  sourceId: string | null;
}

const MIN_INVESTED_FOR_BOARD = 50;

/** What a token or market is called: "$WIF", "ETH", a short mint. */
export function marketName(i: Instrument | undefined, key: string): string {
  if (!i) return key.split(":").pop()!.slice(0, 6);
  if (i.kind === "perp" || i.kind === "synth") return i.symbol;
  const label = instrumentLabel(i);
  return i.kind === "token" && /^[A-Za-z0-9]{1,12}$/.test(label) ? `$${label.toUpperCase()}` : label;
}

export interface SocialDeps {
  accounts: Accounts;
  engine: Pick<Engine, "listDeployments" | "getSnapshot" | "getFills" | "getEvents">;
  /** The published library entry a run came from (id), if any. */
  sourceOf: (d: DeploymentRecord) => string | null;
  now?: () => number;
}

export class Social {
  private readonly d: SocialDeps;
  private readonly cache = new Map<string, { at: number; value: unknown }>();
  constructor(d: SocialDeps) {
    this.d = d;
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  private async cached<T>(key: string, ms: number, f: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < ms) return hit.value as T;
    const value = await f();
    this.cache.set(key, { at: this.now(), value });
    if (this.cache.size > 2_000) this.cache.clear();
    return value;
  }

  /** A user's live runs (real money, not alerts). */
  private async liveRuns(userId: string): Promise<DeploymentRecord[]> {
    const mine = this.d.accounts.deploymentsOf(userId);
    return (await this.d.engine.listDeployments()).filter((r) => mine.has(r.id) && r.mode === "live" && !r.alertsOnly);
  }

  async stats(userId: string, days: number): Promise<TraderStats> {
    return this.cached(`stats:${userId}:${days}`, 60_000, async () => {
      const since = this.now() - days * 86_400_000;
      let pnl = 0, invested = 0, volume = 0, trades = 0, last: number | null = null;
      const byPos = new Map<string, number>();
      for (const r of await this.liveRuns(userId)) {
        const [fills, events, snap] = await Promise.all([this.d.engine.getFills(r.id).catch(() => [] as Fill[]), this.d.engine.getEvents(r.id, { sinceTs: since, limit: 500 }).catch(() => [] as EngineEvent[]), this.d.engine.getSnapshot(r.id)]);
        const margin = new Map<string, number>();
        for (const e of events) {
          const f = (e.data as { fill?: Fill; marginUsd?: number } | undefined)?.fill;
          if (e.type === "fill" && f?.reason === "entry") margin.set(f.id, (e.data as { marginUsd?: number }).marginUsd ?? f.qty * f.price);
        }
        for (const f of fills) {
          if (f.ts < since) continue;
          volume += f.qty * f.price;
          last = Math.max(last ?? 0, f.ts);
          if (f.reason === "entry") {
            trades++;
            invested += margin.get(f.id) ?? f.qty * f.price;
          } else if (f.realizedPnlUsd != null) {
            pnl += f.realizedPnlUsd;
            byPos.set(f.positionId, (byPos.get(f.positionId) ?? 0) + f.realizedPnlUsd);
          }
        }
        // What's still open counts as it stands now.
        for (const p of snap?.positions ?? []) if (p.openedAt >= since || fills.some((f) => f.positionId === p.id && f.ts >= since)) pnl += p.unrealizedPnlUsd;
      }
      return {
        days,
        pnlUsd: pnl,
        returnPct: invested > 0 ? (pnl / invested) * 100 : null,
        investedUsd: invested,
        trades,
        closed: byPos.size,
        won: [...byPos.values()].filter((v) => v > 0).length,
        volumeUsd: volume,
        lastTradeAt: last,
      };
    });
  }

  /** A user's recent live trades, newest first, from the run's own fill events. */
  async trades(userId: string, days = 7, limit = 30): Promise<TradeItem[]> {
    return this.cached(`trades:${userId}:${days}:${limit}`, 30_000, async () => {
      const since = this.now() - days * 86_400_000;
      const out: TradeItem[] = [];
      for (const r of await this.liveRuns(userId)) {
        const events = await this.d.engine.getEvents(r.id, { sinceTs: since, limit: 300 }).catch(() => [] as EngineEvent[]);
        const sourceId = this.d.sourceOf(r);
        for (const e of events) {
          if (e.type !== "fill") continue;
          const data = e.data as { fill?: Fill; instrument?: Instrument; marginUsd?: number } | undefined;
          const f = data?.fill;
          if (!f) continue;
          const perp = data?.instrument && data.instrument.kind !== "token" && data.instrument.kind !== "spot";
          out.push({
            at: f.ts,
            kind: f.reason === "entry" ? "buy" : "sell",
            name: marketName(data?.instrument, f.instrumentKey),
            side: perp ? (f.reason === "entry" ? (f.side === "buy" ? "long" : "short") : f.side === "sell" ? "long" : "short") : null,
            usd: f.reason === "entry" ? (data?.marginUsd ?? f.qty * f.price) : f.qty * f.price,
            pnlUsd: f.reason === "entry" ? null : (f.realizedPnlUsd ?? null),
            reason: f.reason.replace(/_/g, " "),
            strategyName: r.strategy.name,
            sourceId,
          });
        }
      }
      return out.sort((a, b) => b.at - a.at).slice(0, limit);
    });
  }

  /** The profile as the public sees it: dollars left out when its owner hid them. */
  async view(p: Profile, viewerId: string | null, extra: { strategies: unknown[] }) {
    const counts = this.d.accounts.followCounts(p.userId);
    const results = p.showResults
      ? {
          d7: hideDollars(await this.stats(p.userId, 7), p.showDollars),
          d30: hideDollars(await this.stats(p.userId, 30), p.showDollars),
          trades: (await this.trades(p.userId)).map((t) => (p.showDollars ? t : { ...t, usd: null, pnlUsd: t.pnlUsd == null ? null : Math.sign(t.pnlUsd) })),
        }
      : null;
    return {
      username: p.username,
      display: p.display,
      bio: p.bio,
      xHandle: p.xHandle,
      verified: !!p.xHandle,
      avatar: avatarOf(p),
      since: p.createdAt,
      followers: counts.followers,
      following: counts.following,
      isMe: viewerId === p.userId,
      isFollowing: viewerId ? this.d.accounts.isFollowing(viewerId, p.userId) : false,
      showDollars: p.showDollars,
      results,
      strategies: extra.strategies,
    };
  }

  /** Profiles that show their results, ranked by what they made (or by return) over `days`. */
  async board(days: 7 | 30, sort: "pnl" | "return") {
    return this.cached(`board:${days}:${sort}`, 60_000, async () => {
      const rows = [];
      for (const p of this.d.accounts.allProfiles()) {
        if (!p.showResults) continue;
        const s = await this.stats(p.userId, days);
        // A real stake only: a $1 run can't top the board.
        if (s.investedUsd < MIN_INVESTED_FOR_BOARD || !s.trades) continue;
        rows.push({ username: p.username, display: p.display, xHandle: p.xHandle, verified: !!p.xHandle, avatar: avatarOf(p), followers: this.d.accounts.followCounts(p.userId).followers, showDollars: p.showDollars, stats: hideDollars(s, p.showDollars), rankPnl: s.pnlUsd, rankReturn: s.returnPct ?? -Infinity });
      }
      rows.sort((a, b) => (sort === "pnl" ? b.rankPnl - a.rankPnl : b.rankReturn - a.rankReturn));
      return rows.map(({ rankPnl: _p, rankReturn: _r, ...r }, i) => ({ rank: i + 1, ...r }));
    });
  }

  /** What the people you follow did lately: their trades (if they show results) and new strategies. */
  async feed(viewerId: string, published: (userId: string) => { id: string; name: string; summary: string | null; publishedAt: number }[]) {
    const items: ({ type: "trade"; at: number; who: ReturnType<typeof who>; trade: TradeItem } | { type: "strategy"; at: number; who: ReturnType<typeof who>; strategy: { id: string; name: string; summary: string | null } })[] = [];
    for (const id of this.d.accounts.followingOf(viewerId)) {
      const p = this.d.accounts.profileOf(id);
      if (!p) continue;
      if (p.showResults) for (const t of await this.trades(id, 7, 20)) items.push({ type: "trade", at: t.at, who: who(p), trade: p.showDollars ? t : { ...t, usd: null, pnlUsd: t.pnlUsd == null ? null : Math.sign(t.pnlUsd) } });
      for (const s of published(id)) if (this.now() - s.publishedAt < 30 * 86_400_000) items.push({ type: "strategy", at: s.publishedAt, who: who(p), strategy: { id: s.id, name: s.name, summary: s.summary } });
    }
    return items.sort((a, b) => b.at - a.at).slice(0, 60);
  }
}

export const avatarOf = (p: Pick<Profile, "xHandle">) => (p.xHandle ? `https://unavatar.io/x/${encodeURIComponent(p.xHandle)}` : null);
const who = (p: Profile) => ({ username: p.username, display: p.display, avatar: avatarOf(p), verified: !!p.xHandle });

function hideDollars(s: TraderStats, show: boolean): TraderStats | (Omit<TraderStats, "pnlUsd" | "investedUsd" | "volumeUsd"> & { pnlUsd: null; investedUsd: null; volumeUsd: null }) {
  return show ? s : { ...s, pnlUsd: null, investedUsd: null, volumeUsd: null };
}
