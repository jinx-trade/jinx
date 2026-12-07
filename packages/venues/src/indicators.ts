import type { SignalSnapshot } from "@jinx/strategy";
import type { Candle } from "./history.ts";

/**
 * The indicator signal's math: RSI, moving averages, MACD, Bollinger Bands, ATR, volume against
 * its average, and highs and lows over finished bars. The same definitions as the chart's
 * (apps/web/src/lib/indicators.ts): EMAs seeded with the simple average of their first bars,
 * Wilder's RSI and ATR, Bollinger with the population standard deviation.
 *
 * Built once over finished bars; `at(i, price)` then reads the values as of finished bar `i` plus
 * a bar still forming at `price`, which is how a live chart shows them. Live and backtest share
 * this, so a backtest sees exactly what the live signal would have seen.
 */

type Fields = SignalSnapshot["fields"];

const EMAS = [9, 20, 21, 50, 200] as const;

/** Finished bars to load so the slowest average has settled (EMA 200 and Wilder smoothing carry history). */
export function barsNeeded(length?: number): number {
  return Math.max(600, (length ?? 0) * 3);
}

/** State after each bar: an EMA, seeded with the simple average of its first `p` values. */
function emaStates(xs: readonly (number | null)[], p: number): (number | null)[] {
  const k = 2 / (p + 1);
  const out: (number | null)[] = new Array(xs.length).fill(null);
  let prev: number | null = null;
  let seed = 0;
  let seen = 0;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i];
    if (x == null) continue;
    if (prev == null) {
      seed += x;
      if (++seen === p) prev = seed / p;
    } else prev = x * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** Wilder's average of `xs[1..]` (xs[0] is skipped: it has no change before it), after each bar. */
function wilderStates(xs: readonly number[], p: number): (number | null)[] {
  const out: (number | null)[] = new Array(xs.length).fill(null);
  let avg = 0;
  for (let i = 1; i < xs.length; i++) {
    if (i <= p) {
      avg += xs[i]!;
      if (i === p) out[i] = avg /= p;
    } else out[i] = avg = (avg * (p - 1) + xs[i]!) / p;
  }
  return out;
}

const rsiOf = (gain: number, loss: number) => (loss === 0 ? 100 : 100 - 100 / (1 + gain / loss));

export class IndicatorBars {
  readonly bars: readonly Candle[];
  private readonly closes: number[];
  private readonly ema = new Map<number, (number | null)[]>();
  private readonly rsi = new Map<number, { gain: (number | null)[]; loss: (number | null)[] }>();
  private readonly macdSignal: (number | null)[];
  private readonly atr: (number | null)[];
  private readonly length: number | undefined;

  /** `bars`: finished bars, oldest first. */
  constructor(bars: readonly Candle[], length?: number) {
    this.bars = bars;
    this.length = length;
    this.closes = bars.map((b) => b.c);
    for (const p of new Set<number>([...EMAS, 12, 26, ...(length ? [length] : [])])) this.ema.set(p, emaStates(this.closes, p));
    const ups = this.closes.map((c, i) => (i ? Math.max(0, c - this.closes[i - 1]!) : 0));
    const downs = this.closes.map((c, i) => (i ? Math.max(0, this.closes[i - 1]! - c) : 0));
    for (const p of new Set<number>([14, ...(length ? [length] : [])])) this.rsi.set(p, { gain: wilderStates(ups, p), loss: wilderStates(downs, p) });
    const e12 = this.ema.get(12)!, e26 = this.ema.get(26)!;
    this.macdSignal = emaStates(e12.map((a, i) => (a != null && e26[i] != null ? a - e26[i]! : null)), 9);
    const tr = bars.map((b, i) => (i ? Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1]!.c), Math.abs(b.l - bars[i - 1]!.c)) : b.h - b.l));
    this.atr = wilderStates(tr, 14);
  }

  /** Index of the last bar that finished by `t` (`barMs` long), or -1. */
  lastFinished(t: number, barMs: number): number {
    let lo = 0, hi = this.bars.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.bars[mid]!.t + barMs <= t) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  /** The fields as of finished bar `i`, with the next bar forming at `price`. */
  at(i: number, price: number): Fields {
    const c = this.closes;
    const emaF = (p: number) => {
      const prev = this.ema.get(p)?.[i];
      if (prev == null) return null;
      const k = 2 / (p + 1);
      return price * k + prev * (1 - k);
    };
    const smaF = (p: number) => {
      if (i + 2 < p) return null;
      let sum = price;
      for (let j = i - p + 2; j <= i; j++) sum += c[j]!;
      return sum / p;
    };
    const rsiF = (p: number) => {
      const s = this.rsi.get(p);
      const g = s?.gain[i], l = s?.loss[i];
      if (g == null || l == null) return null;
      const d = price - c[i]!;
      return rsiOf((g * (p - 1) + Math.max(0, d)) / p, (l * (p - 1) + Math.max(0, -d)) / p);
    };
    const highLow = (p: number) => {
      if (i + 1 < p) return [null, null] as const;
      let hi = -Infinity, lo = Infinity;
      for (let j = i - p + 1; j <= i; j++) {
        hi = Math.max(hi, this.bars[j]!.h);
        lo = Math.min(lo, this.bars[j]!.l);
      }
      return [hi, lo] as const;
    };

    const e12 = emaF(12), e26 = emaF(26);
    const macd = e12 != null && e26 != null ? e12 - e26 : null;
    const sigPrev = this.macdSignal[i];
    const macdSignal = macd != null && sigPrev != null ? macd * (2 / 10) + sigPrev * (1 - 2 / 10) : null;

    let bbUpper: number | null = null, bbLower: number | null = null;
    const mid = smaF(20);
    if (mid != null) {
      let v = (price - mid) ** 2;
      for (let j = i - 18; j <= i; j++) v += (c[j]! - mid) ** 2;
      const sd = Math.sqrt(v / 20);
      bbUpper = mid + 2 * sd;
      bbLower = mid - 2 * sd;
    }

    const atr = this.atr[i] ?? null;
    let volumeRatio: number | null = null;
    if (i >= 20 && this.bars[i]!.volUsd != null) {
      let sum = 0, known = true;
      for (let j = i - 20; j < i; j++) {
        const v = this.bars[j]!.volUsd;
        if (v == null) known = false;
        else sum += v;
      }
      if (known && sum > 0) volumeRatio = this.bars[i]!.volUsd! / (sum / 20);
    }

    const [high20, low20] = highLow(20);
    const n = this.length;
    const [highN, lowN] = n ? highLow(n) : [null, null];
    const ago = n ? c[i + 1 - n] : undefined;

    return {
      price,
      rsi_14: rsiF(14),
      sma_20: mid,
      sma_50: smaF(50),
      sma_100: smaF(100),
      sma_200: smaF(200),
      ema_9: emaF(9),
      ema_20: emaF(20),
      ema_21: emaF(21),
      ema_50: emaF(50),
      ema_200: emaF(200),
      macd,
      macd_signal: macdSignal,
      macd_hist: macd != null && macdSignal != null ? macd - macdSignal : null,
      bb_upper: bbUpper,
      bb_lower: bbLower,
      atr_14: atr,
      atr_pct: atr != null && price ? (atr / price) * 100 : null,
      volume_ratio_20: volumeRatio,
      high_20: high20,
      low_20: low20,
      rsi_n: n ? rsiF(n) : null,
      sma_n: n ? smaF(n) : null,
      ema_n: n ? emaF(n) : null,
      high_n: highN,
      low_n: lowN,
      change_n_pct: ago != null && ago !== 0 ? ((price - ago) / ago) * 100 : null,
    };
  }
}
