"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import { useInView, useReducedMotion } from "@/lib/hooks";
import { mulberry32 } from "@/lib/rng";
import { AssetIcon, InlineAsset } from "../ui/AssetIcon";
import { fmtUsd, useLive } from "./live";

/**
 * The hero film, in one sheet: a thesis is written, its phrases are underlined in rubric as each
 * becomes a rule, the watched number drifts until the rule holds, and the order is written into
 * the run log. One perp on Phoenix, one prediction on Jupiter. Thresholds and starting values come
 * from live markets when the API answers; the movement after that is an illustration, and the sheet
 * says so. Reduced motion shows the finished sheet.
 */

type Ctx = { value: number; crossed: boolean; watching: boolean };
interface Rule {
  k: "Watch" | "When" | "Then" | "Exit";
  v: string;
  /** The market's logo, on the Watch line. */
  icon?: { symbol: string; src?: string | null; shape?: "round" | "square" };
  value?: (c: Ctx) => string | null;
  met?: (c: Ctx) => boolean | null;
}
interface Scenario {
  id: string;
  tab: string;
  short: string;
  /** `asset` sets that market's logo before the phrase. */
  parts: { text: string; rule?: number; asset?: string }[];
  rules: Rule[];
  series: number[];
  threshold: number;
  dir: "above" | "below";
  fmt: (v: number) => string;
  axis: string;
  log: { text: string; rubric?: boolean; at: "start" | "met" | "fill" | "after" }[];
}

const N = 64;
/** One spring for everything that moves in the sheet: quick, settled, almost no overshoot. */
const SPRING = { type: "spring", stiffness: 170, damping: 24, mass: 1 } as const;
const CROSS_AT = 0.86;

/** A seeded walk from `from` to `to` that crosses `threshold` once, at CROSS_AT of the way. */
function path(seed: number, from: number, to: number, threshold: number, dir: "above" | "below") {
  const r = mulberry32(seed);
  const span = Math.abs(to - from) || 1;
  const cross = Math.round((N - 1) * CROSS_AT);
  const out: number[] = [];
  let noise = 0;
  for (let i = 0; i < N; i++) {
    const p = i / (N - 1);
    const eased = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
    noise = noise * 0.7 + (r() - 0.5) * span * 0.32;
    let v = from + (to - from) * eased + noise * (1 - p * 0.6);
    const margin = span * 0.04;
    const before = i < cross;
    if (dir === "below") v = before ? Math.max(v, threshold + margin) : Math.min(v, threshold - margin * 0.5);
    else v = before ? Math.min(v, threshold - margin) : Math.max(v, threshold + margin * 0.5);
    out.push(v);
  }
  out[N - 1] = to;
  return out;
}

function useScenarios(): Scenario[] {
  const live = useLive();
  const btc = live.perps?.find((p) => p.symbol === "BTC") ?? null;
  const odds = live.rawPredictions?.find((o) => /bitcoin/i.test(o.question) && /40,000/.test(o.outcome ?? "") && o.outcome?.includes("↓")) ?? null;
  const btcPrice = btc?.price ?? 48_466;
  const fund0 = btc?.fundingHourly != null && btc.fundingHourly > 0 ? btc.fundingHourly : 0.0012;
  const odds0 = odds?.yes != null && odds.yes > 0.05 && odds.yes < 0.37 ? odds.yes : 0.335;

  return useMemo(() => {
    const hold = Math.floor((btcPrice * 0.97) / 500) * 500;
    const stop = btcPrice * 0.96;
    const fund = (v: number) => `${v < 0 ? "−" : ""}${Math.abs(v).toFixed(4)}%`;
    const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
    const shares = Math.floor(200 / 0.41);
    return [
      {
        id: "perps",
        tab: "Perps on Phoenix",
        short: "Perps",
        parts: [
          { text: "If " },
          { text: "BTC funding turns negative", rule: 1, asset: "BTC" },
          { text: " while " },
          { text: `the price holds above ${fmtUsd(hold)}`, rule: 2 },
          { text: ", " },
          { text: "go long 3× with $500", rule: 3 },
          { text: ". " },
          { text: "Stop at 4%", rule: 4 },
          { text: "." },
        ],
        rules: [
          { k: "Watch", v: "BTC perpetual on Phoenix", icon: { symbol: "BTC" }, value: (c) => (c.watching ? fund(c.value) : null) },
          { k: "When", v: "Funding is below 0% an hour", met: (c) => (c.watching ? c.crossed : null) },
          { k: "When", v: `Price is above ${fmtUsd(hold)}`, value: () => fmtUsd(btcPrice), met: (c) => (c.watching ? true : null) },
          { k: "Then", v: "Long BTC at 3× with $500 of margin" },
          { k: "Exit", v: `Stop 4% under the entry, at ${fmtUsd(Math.round(stop))}` },
        ],
        series: path(11, fund0, -0.0003, 0, "below"),
        threshold: 0,
        dir: "below",
        fmt: fund,
        axis: "Funding, per hour",
        log: [
          { at: "start", text: `Started. Watching BTC funding, now ${fund(fund0)} an hour.` },
          { at: "met", text: `Funding is ${fund(-0.0003)} and BTC is at ${fmtUsd(btcPrice)}. Both rules hold.` },
          { at: "fill", rubric: true, text: `Long BTC 3× with $500, filled at ${fmtUsd(btcPrice)} on Phoenix.` },
          { at: "after", text: `Stop placed at ${fmtUsd(Math.round(stop))}.` },
        ],
      },
      {
        id: "predictions",
        tab: "Predictions on Jupiter",
        short: "Predictions",
        parts: [
          { text: "If " },
          { text: "the odds that Bitcoin falls to $40,000 this year", rule: 0 },
          { text: " " },
          { text: "pass 40%", rule: 1 },
          { text: ", " },
          { text: "buy YES with $200", rule: 2 },
          { text: ". " },
          { text: "Sell if they slip back under 25%", rule: 3 },
          { text: "." },
        ],
        rules: [
          { k: "Watch", v: "What price will Bitcoin hit in 2026? ↓ $40,000", icon: { symbol: "OUTCOME", src: odds?.image, shape: "square" }, value: (c) => (c.watching ? pct(c.value) : null) },
          { k: "When", v: "YES is above 40%", met: (c) => (c.watching ? c.crossed : null) },
          { k: "Then", v: "Buy YES with $200" },
          { k: "Exit", v: "Sell if YES falls under 25%" },
        ],
        series: path(5, odds0, 0.41, 0.4, "above"),
        threshold: 0.4,
        dir: "above",
        fmt: pct,
        axis: "Chance of YES",
        log: [
          { at: "start", text: `Started. Watching the market, YES at ${pct(odds0)}.` },
          { at: "met", text: "YES crossed 40%. The rule holds." },
          { at: "fill", rubric: true, text: `Bought ${shares} YES at 41¢ on Jupiter, $200.` },
          { at: "after", text: "Sells if YES falls under 25%." },
        ],
      },
    ];
  }, [btcPrice, fund0, odds0, odds?.image]);
}

/* ---------- timeline ---------- */
const CHAR_MS = 26;
const MARK_MS = 620;
const WATCH_MS = 6200;
const HOLD_MS = 5600;

function timeline(s: Scenario) {
  const text = s.parts.map((p) => p.text).join("");
  const charAt: number[] = [];
  let t = 300;
  for (const ch of text) {
    charAt.push(t);
    t += CHAR_MS + (ch === "," ? 180 : ch === "." ? 320 : 0);
  }
  const read0 = t + 450;
  const marks = s.rules.length;
  const watch0 = read0 + marks * MARK_MS + 300;
  const fill0 = watch0 + WATCH_MS;
  const end = fill0 + HOLD_MS;
  return { charAt, read0, watch0, fill0, end, length: text.length };
}

function phaseOf(t: number, tl: ReturnType<typeof timeline>) {
  if (t < tl.read0) return "Writing";
  if (t < tl.watch0) return "Reading";
  if (t < tl.fill0) return "Watching";
  return "Order placed";
}

function clock(base: number, plusSec: number) {
  const d = new Date(base + plusSec * 1000);
  return d.toLocaleTimeString("en-GB", { hour12: false });
}

export function Manuscript() {
  const scenarios = useScenarios();
  const [idx, setIdx] = useState(0);
  const [t, setT] = useState(0);
  const [base, setBase] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { rootMargin: "0px" });
  const reduce = useReducedMotion();
  const s = scenarios[idx]!;
  const tl = useMemo(() => timeline(s), [s]);

  useEffect(() => setBase(Date.now()), [idx]);

  // Advance the film while it is on screen; under reduced motion show the finished sheet.
  useEffect(() => {
    if (reduce) {
      setT(tl.end - 1);
      return;
    }
    if (!inView) return;
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(64, now - last);
      last = now;
      setT((x) => x + dt);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [inView, reduce, tl.end]);

  useEffect(() => {
    if (reduce || t < tl.end) return;
    setIdx((i) => (i + 1) % scenarios.length);
    setT(0);
  }, [t, tl.end, reduce, scenarios.length]);

  const pick = (i: number) => {
    setIdx(i);
    setT(reduce ? timeline(scenarios[i]!).end - 1 : 0);
  };

  const chars = tl.charAt.filter((c) => c <= t).length;
  const marked = t < tl.read0 ? 0 : Math.floor((t - tl.read0) / MARK_MS) + 1;
  const watching = t >= tl.watch0;
  const progress = Math.max(0, Math.min(1, (t - tl.watch0) / WATCH_MS));
  const k = progress * (N - 1);
  const i0 = Math.floor(k);
  const value = s.series[Math.min(N - 1, i0)]! + ((s.series[Math.min(N - 1, i0 + 1)]! - s.series[Math.min(N - 1, i0)]!) * (k - i0));
  const crossed = progress >= CROSS_AT;
  const filled = t >= tl.fill0;
  const ctx: Ctx = { value, crossed, watching };
  const phase = phaseOf(t, tl);

  const metAt = tl.watch0 + WATCH_MS * CROSS_AT;
  const logShown = s.log.filter((l) => (l.at === "start" ? watching : l.at === "met" ? t >= metAt : l.at === "fill" ? filled : t >= tl.fill0 + 900));
  const logTime = (at: Scenario["log"][number]["at"]) => (base == null ? "--:--:--" : clock(base, at === "start" ? 0 : at === "met" ? 103 : at === "fill" ? 104 : 105));

  return (
    <div ref={ref} className="border border-line-2 bg-card">
      {/* header: which market, what the agent is doing */}
      <div className="flex items-stretch justify-between border-b border-line">
        <div className="flex" role="tablist" aria-label="Example strategies">
          {scenarios.map((x, i) => (
            <button
              key={x.id}
              role="tab"
              aria-selected={i === idx}
              onClick={() => pick(i)}
              className={`relative h-11 px-4 text-[13px] transition-colors ${i === idx ? "text-ink" : "text-muted hover:text-ink"} ${i > 0 ? "border-l border-line" : ""}`}
            >
              <span className="sm:hidden">{x.short}</span>
              <span className="hidden sm:inline">{x.tab}</span>
              {i === idx && <span className="absolute inset-x-4 bottom-[-1px] h-px bg-ink" />}
            </button>
          ))}
        </div>
        <p className="pr-4 text-[12.5px] text-muted" aria-live="polite">
          <span className="hidden sm:inline">Example ·</span> {phase}
        </p>
      </div>

      {/* 1. the thesis */}
      <div className="px-5 pb-6 pt-5 sm:px-7">
        <p className="folio">You write</p>
        <p className="mt-3 text-[clamp(1.25rem,2vw,1.6rem)] leading-[1.36] tracking-[-0.012em] text-ink">
          <Sentence parts={s.parts} chars={chars} marked={marked} />
        </p>
      </div>

      {/* 2. the rules */}
      <div className="border-t border-line px-5 py-5 sm:px-7">
        <p className="folio">Jinx reads it as</p>
        <ul className="mt-3">
          {s.rules.map((r, i) => {
            const on = marked > i;
            const v = r.value?.(ctx) ?? null;
            const met = r.met?.(ctx) ?? null;
            const fired = r.k === "Then" && filled;
            return (
              <motion.li
                key={i}
                className="grid grid-cols-[3.5rem_minmax(0,1fr)_auto] items-baseline gap-x-3 border-b border-line py-[7px] text-[14px] last:border-b-0"
                initial={false}
                animate={{ opacity: on ? 1 : 0, y: on ? 0 : 6 }}
                transition={SPRING}
              >
                <span className={`folio ${fired ? "!text-rubric" : ""}`}>{r.k}</span>
                <span className={`flex min-w-0 items-center gap-2 ${fired ? "text-rubric" : "text-ink"}`}>
                  {r.icon && <AssetIcon {...r.icon} size={16} />}
                  <span className="truncate">{r.v}</span>
                </span>
                <span className="tnum flex items-center gap-2 text-[13px] text-ink-2">
                  {v}
                  {met !== null && <Check on={met} />}
                  {fired && (
                    <motion.span initial={{ opacity: 0, x: 8 }} animate={{ opacity: 1, x: 0 }} transition={SPRING} className="rounded-[2px] bg-rubric px-1.5 py-px text-[12px] font-medium text-paper">
                      Order placed
                    </motion.span>
                  )}
                </span>
              </motion.li>
            );
          })}
        </ul>
      </div>

      {/* 3. the watch */}
      <div className="border-t border-line px-5 py-5 sm:px-7">
        <div className="flex items-baseline justify-between">
          <p className="folio">{s.axis}</p>
          <p className="folio">Line: {s.fmt(s.threshold)}</p>
        </div>
        <Trace s={s} progress={progress} crossed={crossed} />
      </div>

      {/* 4. the log */}
      <div className="border-t border-line px-5 py-4 sm:px-7">
        <p className="folio">Run log</p>
        <ol className="mt-2 min-h-[6.6rem] text-[13px] leading-[1.7]">
          {logShown.map((l) => (
            <motion.li key={l.text} className="grid grid-cols-[4.4rem_minmax(0,1fr)] gap-x-2" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={SPRING}>
              <span className="tnum text-faint">{logTime(l.at)}</span>
              <span className={l.rubric ? "font-medium text-rubric" : "text-ink-2"}>{l.text}</span>
            </motion.li>
          ))}
        </ol>
      </div>
    </div>
  );
}

function Sentence({ parts, chars, marked }: { parts: Scenario["parts"]; chars: number; marked: number }) {
  let left = chars;
  const total = parts.reduce((a, p) => a + p.text.length, 0);
  return (
    <>
      <span aria-hidden className="text-muted">&ldquo;</span>
      {parts.map((p, i) => {
        const shown = Math.max(0, Math.min(p.text.length, left));
        const caretHere = (left > 0 || (i === 0 && chars === 0)) && left <= p.text.length && chars < total;
        left -= p.text.length;
        const isRule = p.rule != null;
        return (
          <span key={i}>
            {/* Takes its space from the start, so the sentence never reflows as the logo appears. */}
            {p.asset && (
              <span className={`transition-opacity duration-300 ${shown > 0 ? "opacity-100" : "opacity-0"}`}>
                <InlineAsset symbol={p.asset} />
              </span>
            )}
            <span className={isRule ? "rule-mark" : undefined} data-on={isRule ? String(marked > p.rule!) : undefined}>
            {p.text.slice(0, shown)}
            {caretHere && <Caret />}
            <span className="text-transparent">{p.text.slice(shown)}</span>
            </span>
          </span>
        );
      })}
      <span aria-hidden className={chars >= total ? "text-muted" : "text-transparent"}>&rdquo;</span>
    </>
  );
}

function Caret() {
  return (
    <span className="relative inline-block w-0" aria-hidden>
      <span className="caret absolute -top-[0.92em] left-[1px] h-[1.05em] w-[1.5px] bg-rubric" />
    </span>
  );
}

function Check({ on }: { on: boolean }) {
  return (
    <span className={`grid h-[15px] w-[15px] place-items-center rounded-full border transition-colors duration-500 ${on ? "border-ink bg-ink text-paper" : "border-line-2 text-transparent"}`} aria-label={on ? "holds" : "not yet"}>
      <svg width="8" height="8" viewBox="0 0 8 8" fill="none" aria-hidden>
        <path d="M1.2 4.2 3.2 6 6.8 1.8" stroke="currentColor" strokeWidth="1.3" />
      </svg>
    </span>
  );
}

/** The watched number, drawn as it arrives; the line it has to cross; a rubric tick when it does. */
function Trace({ s, progress, crossed }: { s: Scenario; progress: number; crossed: boolean }) {
  const W = 600;
  const H = 96;
  const lo = Math.min(...s.series, s.threshold);
  const hi = Math.max(...s.series, s.threshold);
  const pad = (hi - lo) * 0.14;
  const y = (v: number) => H - ((v - (lo - pad)) / (hi - lo + 2 * pad)) * H;
  const x = (i: number) => (i / (N - 1)) * W;
  const upto = progress * (N - 1);
  const pts: string[] = [];
  for (let i = 0; i <= Math.floor(upto); i++) pts.push(`${x(i).toFixed(1)},${y(s.series[i]!).toFixed(1)}`);
  const fl = Math.floor(upto);
  if (fl < N - 1 && progress > 0) {
    const f = upto - fl;
    const v = s.series[fl]! + (s.series[fl + 1]! - s.series[fl]!) * f;
    pts.push(`${(x(fl) + (W / (N - 1)) * f).toFixed(1)},${y(v).toFixed(1)}`);
  }
  const last = pts[pts.length - 1]?.split(",").map(Number);
  const cx = x((N - 1) * CROSS_AT);
  return (
    <div className="relative mt-3 h-[96px]">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible" aria-hidden>
        <line x1="0" x2={W} y1={y(s.threshold)} y2={y(s.threshold)} stroke="var(--line-2)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />
        {pts.length > 1 && <polyline points={pts.join(" ")} fill="none" stroke="var(--ink)" strokeWidth="1.25" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
        {crossed && <line x1={cx} x2={cx} y1="0" y2={H} stroke="var(--rubric)" vectorEffect="non-scaling-stroke" className="draw-y" />}
      </svg>
      {last && progress > 0 && (
        <span
          className={`absolute h-[7px] w-[7px] -translate-x-1/2 -translate-y-1/2 rounded-full ${crossed ? "bg-rubric" : "bg-ink"}`}
          style={{ left: `${(last[0]! / W) * 100}%`, top: `${(last[1]! / H) * 100}%` }}
        />
      )}
      {crossed && (
        <span className="folio absolute top-0 -translate-x-full pr-2 !text-rubric" style={{ left: `${(cx / W) * 100}%` }}>
          rule holds
        </span>
      )}
    </div>
  );
}
