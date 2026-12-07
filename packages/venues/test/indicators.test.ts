import { describe, expect, it } from "vitest";
import { barsNeeded, IndicatorBars } from "../src/indicators.ts";
import type { Candle } from "../src/history.ts";

/** A wandering price with real highs and lows, deterministic. */
function bars(n: number): Candle[] {
  const out: Candle[] = [];
  let c = 100;
  for (let i = 0; i < n; i++) {
    const o = c;
    c = c * (1 + Math.sin(i / 7) * 0.012 + Math.cos(i / 3) * 0.006);
    out.push({ t: i * 3_600_000, o, h: Math.max(o, c) * 1.004, l: Math.min(o, c) * 0.996, c, volUsd: 1_000 + (i % 13) * 100 });
  }
  return out;
}

/* Straightforward per-bar versions, the chart's definitions (apps/web/src/lib/indicators.ts). */
const sma = (xs: number[], n: number) => (xs.length < n ? null : xs.slice(-n).reduce((a, b) => a + b, 0) / n);
function ema(xs: number[], n: number): number | null {
  if (xs.length < n) return null;
  const k = 2 / (n + 1);
  let e = xs.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (let i = n; i < xs.length; i++) e = xs[i]! * k + e * (1 - k);
  return e;
}
function emaSeries(xs: number[], n: number): number[] {
  const out: number[] = [];
  for (let i = n; i <= xs.length; i++) out.push(ema(xs.slice(0, i), n)!);
  return out;
}
function rsi(xs: number[], n: number): number | null {
  if (xs.length <= n) return null;
  let g = 0, l = 0;
  for (let i = 1; i < xs.length; i++) {
    const d = xs[i]! - xs[i - 1]!;
    if (i <= n) {
      g += Math.max(0, d);
      l += Math.max(0, -d);
      if (i === n) (g /= n), (l /= n);
    } else {
      g = (g * (n - 1) + Math.max(0, d)) / n;
      l = (l * (n - 1) + Math.max(0, -d)) / n;
    }
  }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}

describe("IndicatorBars", () => {
  const B = bars(400);
  const ind = new IndicatorBars(B, 55);

  it.each([30, 120, 260, 399])("matches the chart's math with the forming bar at the price (bar %i)", (i) => {
    const price = B[i]!.c * 1.01;
    const closes = [...B.slice(0, i + 1).map((b) => b.c), price];
    const f = ind.at(i, price);
    const near = (got: unknown, want: number | null) => (want == null ? expect(got).toBeNull() : expect(got as number).toBeCloseTo(want, 8));
    near(f.price, price);
    near(f.rsi_14, rsi(closes, 14));
    near(f.rsi_n, rsi(closes, 55));
    for (const n of [20, 50, 100, 200]) near(f[`sma_${n}`], sma(closes, n));
    near(f.sma_n, sma(closes, 55));
    for (const n of [9, 20, 21, 50, 200]) near(f[`ema_${n}`], ema(closes, n));
    near(f.ema_n, ema(closes, 55));
    const macdLine = emaSeries(closes, 26).map((e26, j) => ema(closes.slice(0, 26 + j), 12)! - e26);
    const macd = ema(closes, 12) != null && ema(closes, 26) != null ? ema(closes, 12)! - ema(closes, 26)! : null;
    near(f.macd, macd);
    const signal = macdLine.length >= 9 ? ema(macdLine, 9) : null;
    near(f.macd_signal, signal);
    near(f.macd_hist, macd != null && signal != null ? macd - signal : null);
    const mid = sma(closes, 20)!;
    const sd = Math.sqrt(closes.slice(-20).reduce((a, c) => a + (c - mid) ** 2, 0) / 20);
    near(f.bb_upper, mid + 2 * sd);
    near(f.bb_lower, mid - 2 * sd);
    near(f.change_n_pct, i + 1 >= 55 ? ((price - B[i + 1 - 55]!.c) / B[i + 1 - 55]!.c) * 100 : null);
  });

  it("ATR, highs and lows and the volume ratio read finished bars only", () => {
    const i = 300;
    const f = ind.at(i, 1);
    const win = B.slice(i - 19, i + 1);
    expect(f.high_20).toBe(Math.max(...win.map((b) => b.h)));
    expect(f.low_20).toBe(Math.min(...win.map((b) => b.l)));
    const w55 = B.slice(i - 54, i + 1);
    expect(f.high_n).toBe(Math.max(...w55.map((b) => b.h)));
    const avg = B.slice(i - 20, i).reduce((a, b) => a + b.volUsd!, 0) / 20;
    expect(f.volume_ratio_20).toBeCloseTo(B[i]!.volUsd! / avg, 10);
    // Wilder's ATR over true ranges
    const tr = B.slice(0, i + 1).map((b, j) => (j ? Math.max(b.h - b.l, Math.abs(b.h - B[j - 1]!.c), Math.abs(b.l - B[j - 1]!.c)) : b.h - b.l));
    let atr = tr.slice(1, 15).reduce((a, b) => a + b, 0) / 14;
    for (let j = 15; j <= i; j++) atr = (atr * 13 + tr[j]!) / 14;
    expect(f.atr_14).toBeCloseTo(atr, 10);
    expect(f.atr_pct).toBeCloseTo(atr * 100, 8);
  });

  it("is unknown until there are enough bars", () => {
    const f = new IndicatorBars(bars(10)).at(9, 100);
    expect(f.rsi_14).toBeNull();
    expect(f.sma_20).toBeNull();
    expect(f.ema_9).not.toBeNull(); // 10 bars: the 9 EMA exists
    expect(f.sma_200).toBeNull();
    expect(f.high_20).toBeNull();
    expect(f.rsi_n).toBeNull();
    expect(f.change_n_pct).toBeNull();
  });

  it("finds the last finished bar and loads enough history", () => {
    expect(ind.lastFinished(0, 3_600_000)).toBe(-1);
    expect(ind.lastFinished(3_600_000, 3_600_000)).toBe(0);
    expect(ind.lastFinished(5.5 * 3_600_000, 3_600_000)).toBe(4);
    expect(barsNeeded()).toBe(600);
    expect(barsNeeded(300)).toBe(900);
  });
});
