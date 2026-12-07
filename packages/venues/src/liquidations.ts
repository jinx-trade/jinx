import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Liquidations on the two biggest perp exchanges, Binance and Bybit, from their public streams
 * (no key): the market-wide picture comes from the venues where most liquidations happen, and every
 * other perp market moves with them.
 *
 * Every liquidation lands in a one-minute bucket per coin (and one for the whole market), kept for
 * 25 hours and saved to disk now and then, so a restart costs only the minutes it was down. A window
 * reads as unknown until the feed has covered all of it.
 *
 * Binance sends at most one liquidation per coin per second (the largest), so a fast cascade reads
 * somewhat low; Bybit sends every one.
 */

export interface LiqEvent {
  coin: string;
  /** The side that was liquidated. */
  side: "long" | "short";
  usd: number;
  ts: number;
  source: "binance" | "bybit";
}

/** Exchange symbol → coin name: BTCUSDT → BTC, 1000PEPEUSDT → kPEPE. Null for other quotes. */
export function coinOf(symbol: string): string | null {
  const m = /^(.+?)(USDT|USDC|USD)$/.exec(symbol.toUpperCase());
  if (!m) return null;
  const base = m[1]!;
  const k = /^1000(\D.*)$/.exec(base);
  return k ? `k${k[1]}` : base;
}
/** Coin name → the exchanges' USDT symbol: kPEPE → 1000PEPEUSDT. */
export const symbolOf = (coin: string) => `${/^k[A-Z]/.test(coin) ? `1000${coin.slice(1)}` : coin.toUpperCase()}USDT`;

const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : NaN);

/** Binance `!forceOrder@arr`: a SELL order closes a long. */
export function parseBinance(msg: unknown): LiqEvent | null {
  const o = (msg as { o?: Record<string, unknown> })?.o;
  if (!o || typeof o.s !== "string") return null;
  const coin = coinOf(o.s);
  const qty = num(o.z ?? o.q), px = num(o.ap ?? o.p), ts = num(o.T ?? (msg as { E?: number }).E);
  if (!coin || !(qty > 0) || !(px > 0) || !Number.isFinite(ts)) return null;
  return { coin, side: o.S === "SELL" ? "long" : "short", usd: qty * px, ts, source: "binance" };
}

/** Bybit `allLiquidation.<symbol>`: S is the liquidated position's side ("Buy" is a long). */
export function parseBybit(msg: unknown): LiqEvent[] {
  const m = msg as { topic?: string; data?: Record<string, unknown>[] };
  if (!m?.topic?.startsWith("allLiquidation.") || !Array.isArray(m.data)) return [];
  const out: LiqEvent[] = [];
  for (const d of m.data) {
    const coin = typeof d.s === "string" ? coinOf(d.s) : null;
    const qty = num(d.v), px = num(d.p), ts = num(d.T);
    if (coin && qty > 0 && px > 0 && Number.isFinite(ts)) out.push({ coin, side: d.S === "Buy" ? "long" : "short", usd: qty * px, ts, source: "bybit" });
  }
  return out;
}

export interface LiquidationFeedOptions {
  /** JSON file to keep the buckets in across restarts. */
  path?: string;
  now?: () => number;
  log?: (msg: string) => void;
  binanceUrl?: string;
  bybitUrl?: string;
}

const MIN = 60_000;
const KEEP = 25 * 60 * MIN;
/** A restart this short still counts as covered (the minutes in between are lost, not guessed). */
const GAP_OK = 10 * MIN;
const ALL = "*";

interface FileShape {
  version: 1;
  coveredSince: number;
  savedAt: number;
  /** coin → [minute, long USD, short USD][] */
  series: Record<string, [number, number, number][]>;
}

export class LiquidationFeed {
  private readonly series = new Map<string, Map<number, [number, number]>>();
  private readonly opts: LiquidationFeedOptions & { now: () => number };
  private coveredSince: number | null = null;
  private bybitCoins: string[] = [];
  private sockets: { binance: WebSocket | null; bybit: WebSocket | null } = { binance: null, bybit: null };
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopped = false;
  private lastFlush = 0;
  /** Events seen per source since start, for the logs. */
  readonly seen = { binance: 0, bybit: 0 };

  constructor(opts: LiquidationFeedOptions = {}) {
    this.opts = { ...opts, now: opts.now ?? Date.now };
    if (opts.path) this.load(opts.path);
  }

  /** Record one liquidation. */
  add(e: LiqEvent) {
    if (!(e.usd > 0) || !Number.isFinite(e.ts)) return;
    const minute = Math.floor(e.ts / MIN);
    for (const key of [e.coin, ALL]) {
      let ring = this.series.get(key);
      if (!ring) this.series.set(key, (ring = new Map()));
      const b = ring.get(minute) ?? [0, 0];
      b[e.side === "long" ? 0 : 1] += e.usd;
      ring.set(minute, b);
    }
    this.seen[e.source]++;
  }

  /** Whether any liquidation of this coin has been seen (in the last 25 hours). */
  has(coin: string): boolean {
    return (this.series.get(coin)?.size ?? 0) > 0;
  }

  /** Mark the feed as watching from `ts` (when it connects, or in tests). */
  markCovered(ts = this.opts.now()) {
    if (this.coveredSince == null) this.coveredSince = ts;
  }

  /**
   * USD of longs and shorts liquidated over the last `ms` for a coin (or the whole market when
   * coin is null). Null until the feed has watched that whole window.
   */
  window(coin: string | null, ms: number, now = this.opts.now()): { long: number; short: number } | null {
    if (this.coveredSince == null || now - this.coveredSince < ms - MIN) return null;
    const ring = this.series.get(coin ?? ALL);
    const from = Math.floor((now - ms) / MIN) + 1, to = Math.floor(now / MIN);
    let long = 0, short = 0;
    if (ring) for (const [m, [l, s]] of ring) if (m >= from && m <= to) { long += l; short += s; }
    return { long, short };
  }

  /** Open both streams; `coins` are the coins to follow on Bybit (Binance sends every coin). */
  start(coins: string[]) {
    this.bybitCoins = coins;
    this.connect("binance");
    this.connect("bybit");
    this.timers.push(setInterval(() => this.send("bybit", { op: "ping" }), 20_000));
    this.timers.push(setInterval(() => this.housekeep(), MIN));
    for (const t of this.timers) (t as { unref?: () => void }).unref?.();
  }

  /** Follow these coins on Bybit from now on (resubscribes). */
  setCoins(coins: string[]) {
    const same = coins.length === this.bybitCoins.length && coins.every((c) => this.bybitCoins.includes(c));
    if (same) return;
    this.bybitCoins = coins;
    this.sockets.bybit?.close();
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.sockets.binance?.close();
    this.sockets.bybit?.close();
    this.flush();
  }

  private connect(which: "binance" | "bybit", attempt = 0) {
    if (this.stopped) return;
    const url = which === "binance" ? (this.opts.binanceUrl ?? "wss://fstream.binance.com/market/ws/!forceOrder@arr") : (this.opts.bybitUrl ?? "wss://stream.bybit.com/v5/public/linear");
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      this.opts.log?.(`liquidations: ${which} couldn't connect: ${(e as Error).message}`);
      return void setTimeout(() => this.connect(which, attempt + 1), Math.min(60_000, 2_000 * 2 ** attempt));
    }
    this.sockets[which] = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.opts.log?.(`liquidations: ${which} connected`);
      this.markCovered();
      if (which === "bybit") {
        const args = this.bybitCoins.map((c) => `allLiquidation.${symbolOf(c)}`);
        for (let i = 0; i < args.length; i += 10) this.send("bybit", { op: "subscribe", args: args.slice(i, i + 10) });
      }
    };
    ws.onmessage = (ev) => {
      let msg: unknown;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (which === "binance") {
        const e = parseBinance(msg);
        if (e) this.add(e);
      } else for (const e of parseBybit(msg)) this.add(e);
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.sockets[which] === ws) this.sockets[which] = null;
      if (this.stopped) return;
      if (!opened) this.opts.log?.(`liquidations: ${which} refused the connection`);
      setTimeout(() => this.connect(which, opened ? 0 : attempt + 1), opened ? 1_000 : Math.min(60_000, 2_000 * 2 ** attempt));
    };
  }

  private send(which: "binance" | "bybit", body: unknown) {
    const ws = this.sockets[which];
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(body));
  }

  private housekeep(now = this.opts.now()) {
    const min = Math.floor((now - KEEP) / MIN);
    for (const ring of this.series.values()) for (const m of ring.keys()) if (m < min) ring.delete(m);
    if (now - this.lastFlush >= 5 * MIN) this.flush(now);
  }

  /** Save the buckets now (no-op without a path). */
  flush(now = this.opts.now()) {
    this.lastFlush = now;
    if (!this.opts.path) return;
    const series: FileShape["series"] = {};
    for (const [coin, ring] of this.series) series[coin] = [...ring].map(([m, [l, s]]) => [m, Math.round(l), Math.round(s)]);
    const data: FileShape = { version: 1, coveredSince: this.coveredSince ?? now, savedAt: now, series };
    try {
      mkdirSync(dirname(this.opts.path), { recursive: true });
      const tmp = `${this.opts.path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(data));
      renameSync(tmp, this.opts.path);
    } catch (e) {
      this.opts.log?.(`liquidations: couldn't save: ${(e as Error).message}`);
    }
  }

  private load(path: string) {
    try {
      const data = JSON.parse(readFileSync(path, "utf8")) as Partial<FileShape>;
      if (data.version !== 1 || typeof data.series !== "object" || !data.series) return;
      for (const [coin, rows] of Object.entries(data.series)) {
        const ring = new Map<number, [number, number]>();
        for (const r of rows) if (Array.isArray(r) && r.length === 3) ring.set(r[0], [r[1], r[2]]);
        this.series.set(coin, ring);
      }
      // Coverage carries over only across a short gap; after a long one the window starts again.
      if (typeof data.coveredSince === "number" && typeof data.savedAt === "number" && this.opts.now() - data.savedAt < GAP_OK) this.coveredSince = data.coveredSince;
    } catch {
      // No file yet, or a bad one: start fresh.
    }
  }
}
