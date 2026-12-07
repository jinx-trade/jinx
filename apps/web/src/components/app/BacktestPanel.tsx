"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import type { Strategy } from "@jinx/strategy";
import { api, ApiError, type BacktestResult } from "@/lib/api";
import { fmtPct, fmtUsd } from "@/lib/use-api";
import { Btn, Card } from "./AppShell";

/** The test: 90 days of hourly prices and funding, on a $1,000 account. */
const DAYS = 90;
const ACCOUNT_USD = 1_000;

const fmtDay = (ts: number) => new Date(ts).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** What a strategy opens positions in: perps can be replayed, prediction markets have no price history yet. */
function tradedKinds(s: Strategy) {
  let perps = 0;
  let outcomes = 0;
  for (const a of s.actions) {
    if (a.type !== "open") continue;
    if (a.instrument.kind === "perp") perps++;
    else if (a.instrument.kind === "outcome") outcomes++;
  }
  return { perps, outcomes };
}

/** The account over the test, as one ink line over a dashed line at the start value. */
function EquityLine({ points, base }: { points: [number, number][]; base: number }) {
  const W = 600;
  const H = 72;
  const d = useMemo(() => {
    if (points.length < 2) return null;
    const vals = points.map((p) => p[1]);
    const lo = Math.min(base, ...vals);
    const hi = Math.max(base, ...vals);
    const span = hi - lo || 1;
    const t0 = points[0]![0];
    const t1 = points[points.length - 1]![0];
    const x = (t: number) => ((t - t0) / (t1 - t0 || 1)) * W;
    const y = (v: number) => H - 4 - ((v - lo) / span) * (H - 8);
    return { line: points.map(([t, v], i) => `${i ? "L" : "M"}${x(t).toFixed(1)} ${y(v).toFixed(1)}`).join(" "), base: y(base) };
  }, [points, base]);
  if (!d) return null;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-[72px] w-full overflow-visible" aria-hidden>
      <line x1="0" x2={W} y1={d.base} y2={d.base} stroke="var(--line-2)" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
      <path d={d.line} fill="none" stroke="var(--ink)" strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Figure({ label, value, tone }: { label: string; value: string; tone?: "long" | "short" }) {
  return (
    <div>
      <dt className="folio">{label}</dt>
      <dd className={`tnum mt-0.5 text-[17px] ${tone === "long" ? "text-long" : tone === "short" ? "text-short" : "text-ink"}`}>{value}</dd>
    </div>
  );
}

/**
 * The Test step: replays the rules through the same engine that runs them, on Phoenix's hourly
 * prices and funding for the last 90 days, fees included. Prediction markets have no odds history
 * to replay, and the panel says so instead of showing a number.
 */
export function BacktestPanel({ strategy, strategyId }: { strategy: Strategy; strategyId?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const abort = useRef<AbortController | null>(null);
  const kinds = tradedKinds(strategy);
  const onlyOdds = kinds.perps === 0 && kinds.outcomes > 0;

  // A changed strategy makes the last result stale.
  const identity = strategyId ?? JSON.stringify(strategy);
  useEffect(() => {
    abort.current?.abort();
    setResult(null);
    setError(null);
    setBusy(false);
  }, [identity]);
  useEffect(() => () => abort.current?.abort(), []);

  const run = async () => {
    abort.current?.abort();
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy(true);
    setError(null);
    try {
      const r = await api.backtest({ strategy: strategyId ? undefined : strategy, strategyId, days: DAYS, interval: "1h", allocationUsd: ACCOUNT_USD }, ctrl.signal);
      if (!ctrl.signal.aborted) setResult(r);
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setError(e instanceof ApiError && e.issues?.length ? e.issues.map((i) => i.message).join(". ") : (e as Error).message);
    } finally {
      if (abort.current === ctrl) setBusy(false);
    }
  };

  const r = result;
  const s = r?.stats;
  const won = s && s.winRatePct != null ? Math.round((s.winRatePct / 100) * s.closedTrades) : null;
  // Notes worth showing: what could not be replayed. The bar-close caveat is said once, below.
  const notes = r ? r.coverage.notes.filter((n) => !/intrabar|closes;/i.test(n)) : [];

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <p className="folio">Test</p>
          <h3 className="mt-1 text-[15px] font-semibold tracking-[-0.015em] text-ink">How it would have traded</h3>
          <p className="mt-1 max-w-xl text-[13.5px] leading-relaxed text-muted">
            {onlyOdds
              ? "Prediction market odds have no history to replay yet, so a test can’t say how this one would have done. Practice it with pretend money instead: real odds, nothing at stake."
              : `Replays the rules on the last ${DAYS} days of Phoenix prices and funding, hour by hour, fees included.`}
          </p>
        </div>
        {!onlyOdds && (
          <Btn onClick={run} disabled={busy} variant={r ? "ghost" : "ink"} className="w-full sm:w-auto">
            {busy ? (
              <>
                <span className="spin-slow block h-3.5 w-3.5 rounded-full border-2 border-current/30 border-t-current" aria-hidden />
                Replaying {DAYS} days
              </>
            ) : r ? (
              "Test again"
            ) : (
              `Test on the last ${DAYS} days`
            )}
          </Btn>
        )}
      </div>

      {error && <p className="mt-4 text-[13.5px] text-short">The test didn’t run: {error}</p>}

      {r && s && (
        <motion.div key={`${r.period.end}-${r.period.frames}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: busy ? 0.5 : 1, y: 0 }} transition={{ type: "spring", stiffness: 170, damping: 24 }} className="mt-5 border-t border-line pt-4">
          {r.coverage.quality === "none" ? (
            <p className="text-[14px] leading-relaxed text-ink-2">{r.coverage.note}</p>
          ) : (
            <>
              <EquityLine points={r.equityCurve} base={r.allocationUsd} />
              <div className="mt-1 flex justify-between text-[12px] text-faint">
                <span>{fmtDay(r.period.start)}</span>
                <span>{fmtDay(r.period.end)}</span>
              </div>
              <dl className="mt-4 grid grid-cols-2 gap-y-4 sm:grid-cols-4">
                <Figure label="Trades" value={String(s.trades)} />
                <Figure label="Won" value={won != null ? `${won} of ${s.closedTrades}` : s.openPositions ? "still open" : "none closed"} />
                <Figure label="Return" value={fmtPct(s.returnPct, 1)} tone={s.returnPct > 0.05 ? "long" : s.returnPct < -0.05 ? "short" : undefined} />
                <Figure label="Fees paid" value={fmtUsd(s.feesUsd, 2)} />
              </dl>
              {s.trades === 0 && <p className="mt-3 text-[13.5px] text-ink-2">The rules never held at the same time in these {DAYS} days, so nothing traded.</p>}
            </>
          )}
          {notes.length > 0 && (
            <ul className="mt-3 space-y-1 text-[12.5px] leading-relaxed text-muted">
              {notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-[12px] leading-relaxed text-faint">
            On a {fmtUsd(r.allocationUsd, 0)} account, checked on hourly closes. Past prices say nothing certain about the next {DAYS} days.
          </p>
        </motion.div>
      )}
    </Card>
  );
}
