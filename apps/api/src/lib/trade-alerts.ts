import type { DeploymentRecord, Engine, EngineEvent, Fill } from "@jinx/engine";
import { instrumentLabel, type Instrument } from "@jinx/strategy";
import { SITE_URL } from "./brand.ts";

/**
 * Trade alerts in the owner's own Telegram: every trade opened and closed (with what it made), a stop
 * or target that fired, an order that couldn't go through, a data source the run can't read, a run that paused
 * or stopped, and an optional morning summary. Each person chooses what they get (Settings).
 *
 * Practice runs say so in every message. Misses and data problems are sent at most once an hour
 * per run and reason, so a stuck run never floods the chat.
 */

export interface AlertPrefs {
  /** Trades opened and closed. */
  trades: boolean;
  /** Orders that couldn't go through, and data a run can't read. */
  problems: boolean;
  /** A run paused, stopped or was stopped by a limit. */
  status: boolean;
  /** A summary of yesterday, every morning (08:00 UTC). */
  daily: boolean;
  /** Practice runs too. */
  practice: boolean;
  /** Trades and new strategies from people you follow. */
  follows: boolean;
}

export const DEFAULT_PREFS: AlertPrefs = { trades: true, problems: true, status: true, daily: false, practice: true, follows: true };

/** A person's choices (kept in the account store), defaults for anything not chosen. */
export function alertPrefsOf(kv: { kvGet: (k: string) => string | null | undefined } | undefined, userId: string): AlertPrefs {
  try {
    const raw = kv?.kvGet(`alertprefs:${userId}`);
    return { ...DEFAULT_PREFS, ...(raw ? (JSON.parse(raw) as Partial<AlertPrefs>) : {}) };
  } catch {
    return DEFAULT_PREFS;
  }
}

export interface TradeAlertsOptions {
  engine: Pick<Engine, "subscribe" | "getSnapshot" | "listDeployments" | "getFills">;
  ownerOf: (deploymentId: string) => string | null;
  /** Sends to the user's linked chat; false when they have none. */
  send: (userId: string, text: string, link?: { text: string; url: string }) => Promise<boolean>;
  prefsOf: (userId: string) => AlertPrefs;
  /** Users with a linked chat (for the morning summary). */
  linkedUsers?: () => string[];
  deploymentsOf?: (userId: string) => Set<string>;
  appUrl?: string;
  /** Followers of a user, and the user's public trader profile (when they show their results). */
  followersOf?: (userId: string) => string[];
  publicTrader?: (userId: string) => { username: string; showDollars: boolean } | null;
  now?: () => number;
  log?: (m: string) => void;
}

const usd = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n) >= 100 ? Math.round(Math.abs(n)).toLocaleString("en-US") : Math.abs(n).toFixed(2)}`;
const signed = (n: number) => `${n >= 0 ? "+" : "−"}${usd(Math.abs(n)).replace("−", "")}`;
const pct = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n) >= 10 ? Math.round(Math.abs(n)) : Math.abs(n).toFixed(1)}%`;
const price = (p: number) => (p >= 1 ? `$${p.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : `$${p.toPrecision(3)}`);

const WHY: Partial<Record<Fill["reason"], string>> = {
  take_profit: "take profit",
  stop_loss: "stop loss",
  trailing_stop: "trailing stop",
  time_exit: "time’s up",
  close_action: "your rule to close",
  manual: "closed by you",
  kill: "kill switch",
  liquidation: "liquidated",
  out_of_range: "out of range",
  token_health: "the token turned",
  outside: "left the wallet outside Jinx",
  write_off: "written off at $0",
  resolved: "the market resolved",
};

/** What a market is called in a message: "SOL", "YES · Fed cut in December". */
function nameOf(i: Instrument | undefined, key: string): string {
  if (!i) return key.split(":").pop()!.slice(0, 6);
  if (i.kind === "perp" || i.kind === "synth") return i.symbol;
  const label = instrumentLabel(i);
  return i.kind === "token" && /^[A-Za-z0-9]{1,12}$/.test(label) ? `$${label.toUpperCase()}` : label;
}

export function buyText(e: EngineEvent, why: string | null, url?: string | null): string | null {
  const d = e.data as { fill?: Fill; instrument?: Instrument; leverage?: number; marginUsd?: number; added?: boolean } | undefined;
  const f = d?.fill;
  if (!f || f.reason !== "entry") return null;
  const name = nameOf(d.instrument, f.instrumentKey);
  const lev = (d.leverage ?? 1) > 1 ? ` at ${d.leverage}×` : "";
  const amount = d.marginUsd ?? f.qty * f.price;
  const perp = d.instrument?.kind === "perp" || d.instrument?.kind === "synth";
  const side = perp ? (d.added ? `Added to ${f.side === "buy" ? "long" : "short"}` : f.side === "buy" ? "Long" : "Short") : d.added ? "Bought more" : "Bought";
  return `${side} ${name} · ${usd(amount)}${lev}\nat ${price(f.price)}${why ? `\nWhy: ${why}` : ""}${url ? `\n${url}` : ""}`;
}

export function sellText(e: EngineEvent): string | null {
  const d = e.data as { fill?: Fill; instrument?: Instrument; entryPrice?: number; leverage?: number; closesAll?: boolean } | undefined;
  const f = d?.fill;
  if (!f || f.reason === "entry") return null;
  const name = nameOf(d.instrument, f.instrumentKey);
  const pnl = f.realizedPnlUsd ?? 0;
  const cost = d.entryPrice ? (f.qty * d.entryPrice) / (d.leverage ?? 1) : null;
  const ret = cost ? ` (${pct((pnl / cost) * 100)})` : "";
  const perp = d.instrument?.kind === "perp" || d.instrument?.kind === "synth";
  const what = perp ? (d.closesAll === false ? "Closed part of" : "Closed") : d.closesAll === false ? "Sold part of" : "Sold";
  return `${what} ${name} · ${WHY[f.reason] ?? f.reason.replace(/_/g, " ")}\n${signed(pnl)}${ret} at ${price(f.price)}`;
}

/** An order that couldn't go through (not one the user's own filters skipped). */
export function missText(e: EngineEvent): string | null {
  if (e.type !== "rejected") return null;
  const d = (e.data ?? {}) as { intentKey?: string; filtered?: boolean; copy?: string; buyMore?: number; pending?: boolean };
  // Filters doing their job and copies the rules skipped are what the user asked for, not problems.
  if (d.filtered || (d.copy && !d.intentKey) || d.pending) return null;
  if (!d.intentKey && d.buyMore == null) return null;
  return e.message;
}

/** Data a run can't read (X, a feed), said in words the user can act on. */
export function problemText(e: EngineEvent): string | null {
  if (e.type !== "warning") return null;
  const d = (e.data ?? {}) as { signalId?: string; liquidation?: unknown };
  if (!d.signalId) return null;
  const m = e.message.replace(/^Signal "[^"]+" failed: /, "");
  if (/timed out/i.test(m)) return null; // one slow read isn't news; the next check usually gets it
  return m;
}

export function statusText(e: EngineEvent): string | null {
  if (e.type !== "status") return null;
  const d = (e.data ?? {}) as { to?: string; from?: string };
  if (d.to === "paused") return "Paused";
  if (d.to === "stopped") return `Stopped${/^Deployment stopped$/.test(e.message) ? "" : `: ${e.message}`}`;
  if (d.to === "running" && d.from === "paused") return "Running again";
  return null;
}

export class TradeAlerts {
  private readonly o: TradeAlertsOptions;
  private readonly names = new Map<string, { name: string; practice: boolean; live: boolean; at: number }>();
  private readonly lastWhy = new Map<string, { text: string; at: number; url?: string }>();
  private readonly lastProblem = new Map<string, number>();
  private readonly seen = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private dailyDoneFor = "";

  constructor(o: TradeAlertsOptions) {
    this.o = o;
  }

  private now() {
    return (this.o.now ?? Date.now)();
  }

  start() {
    this.unsubscribe = this.o.engine.subscribe((e) => void this.onEvent(e).catch((err) => this.o.log?.(`trade alerts: ${(err as Error).message.slice(0, 160)}`)));
    if (this.o.linkedUsers && this.o.deploymentsOf) {
      this.timer = setInterval(() => void this.daily().catch((err) => this.o.log?.(`daily summary: ${(err as Error).message.slice(0, 160)}`)), 5 * 60_000);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  stop() {
    this.unsubscribe?.();
    if (this.timer) clearInterval(this.timer);
  }

  private async runOf(id: string): Promise<{ name: string; practice: boolean; live: boolean } | null> {
    const hit = this.names.get(id);
    if (hit && this.now() - hit.at < 10 * 60_000) return hit;
    const d = (await this.o.engine.getSnapshot(id))?.deployment;
    if (!d) return null;
    const r = { name: d.strategy.name, practice: d.mode === "paper" && !d.alertsOnly, live: d.mode === "live" && !d.alertsOnly, at: this.now() };
    this.names.set(id, r);
    return r;
  }

  private link(id: string) {
    return { text: "Open the run", url: `${this.o.appUrl ?? SITE_URL}/run?id=${encodeURIComponent(id)}` };
  }

  async onEvent(e: EngineEvent) {
    // What made the run act, for the "Why:" line of the trade that follows.
    if (e.type === "trigger_fired") {
      const url = (e.data as { source?: { url?: string } } | undefined)?.source?.url;
      this.lastWhy.set(e.deploymentId, { text: e.message.slice(0, 200), at: e.ts, ...(url ? { url } : {}) });
      return;
    }
    if (!["fill", "rejected", "warning", "status"].includes(e.type)) return;
    if (this.seen.has(e.id)) return;
    this.seen.add(e.id);
    if (this.seen.size > 5_000) this.seen.clear();
    const owner = this.o.ownerOf(e.deploymentId);
    if (!owner) return;
    const prefs = this.o.prefsOf(owner);
    let text: string | null = null;
    let kind: keyof AlertPrefs;
    if (e.type === "fill") {
      kind = "trades";
      const why = this.lastWhy.get(e.deploymentId);
      const fresh = why && e.ts - why.at < 60_000 ? why : null;
      text = buyText(e, fresh?.text ?? null, fresh?.url) ?? sellText(e);
    } else if (e.type === "status") {
      kind = "status";
      text = statusText(e);
    } else {
      kind = "problems";
      text = missText(e) ?? problemText(e);
      if (text) {
        // Once an hour per run and reason.
        const k = `${e.deploymentId}:${text.slice(0, 80)}`;
        const last = this.lastProblem.get(k);
        if (last != null && this.now() - last < 60 * 60_000) return;
        this.lastProblem.set(k, this.now());
        if (this.lastProblem.size > 2_000) this.lastProblem.clear();
      }
    }
    if (e.type === "fill") await this.toFollowers(owner, e);
    if (!text || !prefs[kind]) return;
    const run = await this.runOf(e.deploymentId);
    if (!run || (run.practice && !prefs.practice)) return;
    await this.o.send(owner, `${run.practice ? "Practice · " : ""}${run.name}\n${text}`, this.link(e.deploymentId));
  }

  /** A live trade by someone with a public profile: to each follower who wants follows. */
  private async toFollowers(owner: string, e: EngineEvent) {
    const trader = this.o.publicTrader?.(owner);
    if (!trader || !this.o.followersOf) return;
    const followers = this.o.followersOf(owner);
    if (!followers.length) return;
    const run = await this.runOf(e.deploymentId);
    if (!run?.live) return;
    const d = e.data as { fill?: Fill; instrument?: Instrument; marginUsd?: number } | undefined;
    const f = d?.fill;
    if (!f) return;
    const name = nameOf(d.instrument, f.instrumentKey);
    const perp = d.instrument?.kind === "perp" || d.instrument?.kind === "synth";
    const text =
      f.reason === "entry"
        ? `@${trader.username} ${perp ? (f.side === "buy" ? "went long" : "went short") : "bought"} ${name}${trader.showDollars ? ` · ${usd(d.marginUsd ?? f.qty * f.price)}` : ""}\nin “${run.name}”`
        : `@${trader.username} ${perp ? "closed" : "sold"} ${name} · ${WHY[f.reason] ?? f.reason.replace(/_/g, " ")}${trader.showDollars && f.realizedPnlUsd != null ? ` · ${signed(f.realizedPnlUsd)}` : (f.realizedPnlUsd ?? 0) >= 0 ? " · in profit" : " · at a loss"}\nin “${run.name}”`;
    const link = { text: `See @${trader.username}`, url: `${this.o.appUrl ?? SITE_URL}/@${trader.username}` };
    for (const id of followers) if (this.o.prefsOf(id).follows) await this.o.send(id, text, link).catch(() => false);
  }

  /** Every morning at 08:00 UTC: yesterday's trades and result, for people who asked for it. */
  async daily(now = this.now()) {
    const t = new Date(now);
    const today = t.toISOString().slice(0, 10);
    if (t.getUTCHours() < 8 || this.dailyDoneFor === today) return;
    this.dailyDoneFor = today;
    const since = now - 24 * 3_600_000;
    const runs = new Map((await this.o.engine.listDeployments()).map((d) => [d.id, d] as const));
    for (const userId of this.o.linkedUsers!()) {
      const prefs = this.o.prefsOf(userId);
      if (!prefs.daily) continue;
      const mine = [...this.o.deploymentsOf!(userId)].map((id) => runs.get(id)).filter((d): d is DeploymentRecord => !!d && (prefs.practice || d.mode === "live" || !!d.alertsOnly));
      let opened = 0, closed = 0, pnl = 0, open = 0, unreal = 0;
      for (const d of mine) {
        for (const f of await this.o.engine.getFills(d.id)) {
          if (f.ts < since) continue;
          if (f.reason === "entry") opened++;
          else {
            closed++;
            pnl += f.realizedPnlUsd ?? 0;
          }
        }
        if (d.status === "running" || d.status === "paused") {
          const snap = await this.o.engine.getSnapshot(d.id);
          open += snap?.positions.length ?? 0;
          unreal += snap?.unrealizedPnlUsd ?? 0;
        }
      }
      const active = mine.filter((d) => d.status === "running").length;
      if (!active && !opened && !closed) continue;
      const lines = [
        "Your last 24 hours on Jinx",
        `${opened} opened · ${closed} closed${closed ? ` · ${signed(pnl)} realized` : ""}`,
        `${open} open position${open === 1 ? "" : "s"}${open ? ` · ${signed(unreal)} on them now` : ""} · ${active} run${active === 1 ? "" : "s"} running`,
      ];
      await this.o.send(userId, lines.join("\n"), { text: "Open your portfolio", url: `${this.o.appUrl ?? SITE_URL}/portfolio` }).catch(() => false);
    }
  }
}
