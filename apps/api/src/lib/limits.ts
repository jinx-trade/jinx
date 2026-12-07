import { z } from "zod";
import type { Engine } from "@jinx/engine";
import type { Accounts } from "./accounts.ts";

/**
 * Account limits: one set of guard rails over everything a person runs with real money, on every
 * venue. Off until they set them. The engine asks before every live open; a limit that's been reached stops new trades, and with `onBreach: "close"` Jinx also
 * closes everything and stops the runs.
 *
 *  dailyLossUsd / dailyLossPct  losses today (UTC): closed trades plus what open positions are
 *                               down now, against the money in the live strategies.
 *  totalLossUsd / totalLossPct  losses since the limit was set.
 *  maxTradeUsd                  the most one trade may put in.
 *  maxLeverage                  the highest leverage any trade may use.
 *  streak                       after this many losing trades in a row, wait this long.
 */
export const AccountLimits = z.object({
  dailyLossUsd: z.number().positive().nullable().default(null),
  dailyLossPct: z.number().positive().max(100).nullable().default(null),
  totalLossUsd: z.number().positive().nullable().default(null),
  totalLossPct: z.number().positive().max(100).nullable().default(null),
  maxTradeUsd: z.number().positive().nullable().default(null),
  maxLeverage: z.number().min(1).max(1000).nullable().default(null),
  streak: z.object({ losses: z.number().int().min(2).max(20), pauseMinutes: z.number().int().min(5).max(7 * 24 * 60) }).nullable().default(null),
  onBreach: z.enum(["block", "close"]).default("block"),
});
export type AccountLimits = z.infer<typeof AccountLimits>;

interface Stored extends AccountLimits {
  setAt: number;
  /** Total P&L of the live runs, and the money in them, when the limits were set: the base for "total". */
  basePnlUsd: number;
  baseMoneyUsd: number;
  /** The last day "close" already shut everything down (once a day). */
  closedDay?: string;
}

export interface LimitsUsage {
  limits: (AccountLimits & { setAt: number }) | null;
  /** Today (UTC): closed trades plus open positions now. Negative is a loss. */
  todayPnlUsd: number;
  /** Since the limits were set. */
  sinceSetPnlUsd: number;
  /** In the live strategies now. */
  moneyUsd: number;
  losingStreak: number;
  pausedUntil: number | null;
  /** Why new trades are stopped right now, or null. */
  breached: string | null;
}

const DAY = (t: number) => new Date(t).toISOString().slice(0, 10);
const dayStart = (t: number) => Date.parse(`${DAY(t)}T00:00:00Z`);
const usd = (v: number) => `$${Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: v % 1 === 0 ? 0 : 2 })}`;
const live = (s: string) => s === "running" || s === "paused";
type Measured = { todayPnlUsd: number; totalPnlUsd: number; moneyUsd: number; losingStreak: number; lastLossAt: number | null };

export class AccountLimitsService {
  private readonly cache = new Map<string, { at: number; v: Measured }>();
  private readonly o: { accounts: Accounts; engine: Engine; ownerOf: (deploymentId: string) => string | null | undefined; now?: () => number; log?: (m: string) => void };

  constructor(o: { accounts: Accounts; engine: Engine; ownerOf: (deploymentId: string) => string | null | undefined; now?: () => number; log?: (m: string) => void }) {
    this.o = o;
  }

  private now() {
    return this.o.now?.() ?? Date.now();
  }

  private stored(userId: string): Stored | null {
    const raw = this.o.accounts.kvGet(`limits:${userId}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Stored;
    } catch {
      return null;
    }
  }

  /** Measure the person's live runs: today's P&L, total P&L, the money in them, the losing streak. */
  private async measure(userId: string): Promise<Measured> {
    const hit = this.cache.get(userId);
    const now = this.now();
    if (hit && now - hit.at < 10_000) return hit.v;
    const from = dayStart(now);
    let today = 0, total = 0, money = 0;
    const closes: { ts: number; pnl: number }[] = [];
    for (const d of await this.o.engine.listDeployments()) {
      if (d.mode !== "live" || this.o.ownerOf(d.id) !== userId) continue;
      const [snap, fills] = await Promise.all([this.o.engine.getSnapshot(d.id).catch(() => null), this.o.engine.getFills(d.id).catch(() => [])]);
      if (!snap) continue;
      total += snap.realizedPnlUsd + snap.unrealizedPnlUsd;
      if (live(d.status)) {
        money += snap.equityUsd;
        today += snap.unrealizedPnlUsd;
      }
      // A trade's result is what its closing fills realised (fees taken), booked when it closed.
      const byPos = new Map<string, { ts: number; pnl: number }>();
      for (const f of fills) {
        if (f.reason === "entry" || f.realizedPnlUsd == null) continue;
        if (f.ts >= from) today += f.realizedPnlUsd;
        const p = byPos.get(f.positionId) ?? { ts: 0, pnl: 0 };
        byPos.set(f.positionId, { ts: Math.max(p.ts, f.ts), pnl: p.pnl + f.realizedPnlUsd });
      }
      closes.push(...byPos.values());
    }
    closes.sort((a, b) => b.ts - a.ts);
    let losingStreak = 0;
    for (const c of closes) {
      if (c.pnl < 0) losingStreak++;
      else break;
    }
    const v: Measured = { todayPnlUsd: today, totalPnlUsd: total, moneyUsd: money, losingStreak, lastLossAt: losingStreak ? closes[0]!.ts : null };
    this.cache.set(userId, { at: now, v });
    return v;
  }

  /** The limits and where the person stands against them. */
  async usage(userId: string): Promise<LimitsUsage> {
    const s = this.stored(userId);
    const m = await this.measure(userId);
    const sinceSet = s ? m.totalPnlUsd - s.basePnlUsd : 0;
    const pausedUntil = s?.streak && m.losingStreak >= s.streak.losses && m.lastLossAt != null ? m.lastLossAt + s.streak.pauseMinutes * 60_000 : null;
    const { setAt: _, basePnlUsd: _b, baseMoneyUsd: _m, closedDay: _c, ...limits } = s ?? ({} as Stored);
    return {
      limits: s ? { ...(limits as AccountLimits), setAt: s.setAt } : null,
      todayPnlUsd: m.todayPnlUsd,
      sinceSetPnlUsd: sinceSet,
      moneyUsd: m.moneyUsd,
      losingStreak: m.losingStreak,
      pausedUntil: pausedUntil != null && pausedUntil > this.now() ? pausedUntil : null,
      breached: s ? this.breach(s, m, sinceSet, pausedUntil) : null,
    };
  }

  /** The first limit that's been reached, in the person's words, or null. */
  private breach(s: Stored, m: Measured, sinceSet: number, pausedUntil: number | null): string | null {
    const lossToday = -m.todayPnlUsd;
    // A share of the money in the live strategies as the day started (today's result put back).
    const dayBase = Math.max(0, m.moneyUsd - m.todayPnlUsd);
    if (s.dailyLossUsd != null && lossToday >= s.dailyLossUsd) return `your account's daily loss limit (${usd(s.dailyLossUsd)}) is reached; new trades wait until tomorrow (UTC)`;
    if (s.dailyLossPct != null && dayBase > 0 && (lossToday / dayBase) * 100 >= s.dailyLossPct) return `your account's daily loss limit (${s.dailyLossPct}%) is reached; new trades wait until tomorrow (UTC)`;
    const lossTotal = -sinceSet;
    if (s.totalLossUsd != null && lossTotal >= s.totalLossUsd) return `your account's total loss limit (${usd(s.totalLossUsd)}) is reached; raise or remove it in Settings to trade again`;
    if (s.totalLossPct != null && s.baseMoneyUsd > 0 && (lossTotal / s.baseMoneyUsd) * 100 >= s.totalLossPct) return `your account's total loss limit (${s.totalLossPct}%) is reached; raise or remove it in Settings to trade again`;
    if (pausedUntil != null && pausedUntil > this.now())
      return `${m.losingStreak} losing trades in a row: new trades wait until ${new Date(pausedUntil).toISOString().slice(11, 16)} UTC (your account's pause after a losing streak)`;
    return null;
  }

  async set(userId: string, input: unknown): Promise<LimitsUsage> {
    const limits = AccountLimits.parse(input);
    const m = await this.measure(userId);
    const prev = this.stored(userId);
    // Changing the total limits keeps counting from when they were first set; new ones start now.
    const keepBase = prev && (prev.totalLossUsd != null || prev.totalLossPct != null) && (limits.totalLossUsd != null || limits.totalLossPct != null);
    const s: Stored = {
      ...limits,
      setAt: this.now(),
      basePnlUsd: keepBase ? prev.basePnlUsd : m.totalPnlUsd,
      baseMoneyUsd: keepBase ? prev.baseMoneyUsd : m.moneyUsd,
      ...(prev?.closedDay ? { closedDay: prev.closedDay } : {}),
    };
    this.o.accounts.kvSet(`limits:${userId}`, JSON.stringify(s));
    this.cache.delete(userId);
    return this.usage(userId);
  }

  clear(userId: string) {
    this.o.accounts.kvSet(`limits:${userId}`, "");
    this.cache.delete(userId);
  }

  /**
   * Asked by the engine before a live open: a reason to hold it, or null. Size and leverage are
   * checked per trade; the loss limits for the whole account.
   */
  async guard(o: { deploymentId: string; usd: number | null; leverage: number }): Promise<string | null> {
    const userId = this.o.ownerOf(o.deploymentId);
    if (!userId) return null;
    const s = this.stored(userId);
    if (!s) return null;
    if (s.maxTradeUsd != null && o.usd != null && o.usd > s.maxTradeUsd + 1e-9) return `it puts in ${usd(o.usd)}, over your account's limit of ${usd(s.maxTradeUsd)} a trade`;
    if (s.maxLeverage != null && o.leverage > s.maxLeverage) return `${o.leverage}× is over your account's ${s.maxLeverage}× leverage limit`;
    const u = await this.usage(userId);
    if (u.breached && s.onBreach === "close") void this.closeAllOnce(userId, s, u.breached);
    return u.breached;
  }

  /** "Close" limits: shut everything once a day when a loss limit is reached, even with no new trade. */
  async sweep() {
    for (const d of await this.o.engine.listDeployments()) {
      if (d.mode !== "live" || !live(d.status)) continue;
      const userId = this.o.ownerOf(d.id);
      if (!userId) continue;
      const s = this.stored(userId);
      if (s?.onBreach !== "close") continue;
      const u = await this.usage(userId);
      if (u.breached && !/losing trades in a row/.test(u.breached)) await this.closeAllOnce(userId, s, u.breached);
    }
  }

  private async closeAllOnce(userId: string, s: Stored, why: string) {
    const today = DAY(this.now());
    if (s.closedDay === today) return;
    this.o.accounts.kvSet(`limits:${userId}`, JSON.stringify({ ...s, closedDay: today }));
    this.o.log?.(`limits: closing everything for a user (${why.slice(0, 80)})`);
    await this.stopAll(userId);
  }

  /** The stop button: every live run closes what it holds and stops. Returns how many. */
  async stopAll(userId: string): Promise<number> {
    let n = 0;
    for (const d of await this.o.engine.listDeployments()) {
      if (d.mode !== "live" || !live(d.status) || this.o.ownerOf(d.id) !== userId) continue;
      await this.o.engine.kill(d.id).catch((e) => this.o.log?.(`limits: couldn't stop ${d.id}: ${(e as Error).message}`));
      n++;
    }
    this.cache.delete(userId);
    return n;
  }
}
