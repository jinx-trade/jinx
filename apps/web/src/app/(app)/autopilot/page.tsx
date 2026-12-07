"use client";
import { Suspense, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { motion } from "motion/react";
import Link from "next/link";
import { api, type Autopilot, type AutopilotProgress, type AutopilotRisk, type AutopilotSleeve } from "@/lib/api";
import { useRequireAuth } from "@/lib/auth";
import { useApi, fmtUsd, fmtPct } from "@/lib/use-api";
import { useTitle } from "@/lib/use-title";
import { PageHeader, Card, Btn, Stat, Empty } from "@/components/app/AppShell";
import { StrategyRules } from "@/components/app/StrategyRules";
import { IconCheck } from "@/components/graph/icons";

/**
 * Autopilot: give Jinx a goal (an amount, a risk level, what you're into). It designs a small
 * portfolio of strategies, drafts and backtests each, runs them as separate runs, and reviews them
 * every week: keeping, replacing, pausing. Practice autopilots can apply its changes on their own;
 * with real money it always asks.
 */

const SLEEVE_COLORS = ["#3ecf8e", "#7c8cff", "#f5a524", "#f472b6", "#38bdf8", "#a78bfa"];
const RISKS: { id: AutopilotRisk; name: string; text: string }[] = [
  { id: "careful", name: "Careful", text: "2× leverage at most and tight stops on every trade." },
  { id: "balanced", name: "Balanced", text: "5× at most, a stop on every trade, no strategy over 35% of the money." },
  { id: "bold", name: "Bold", text: "10× at most, room for momentum trades, stops still on everything." },
];
const AMOUNTS = [500, 1000, 5000];

/** A return too small to show reads as 0, not "−0.0%" (a few cents of fees). */
const pct = (v: number, digits: number) => fmtPct(Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v, digits);
const tone = (v: number, digits: number) => (Math.abs(v) < 0.5 * 10 ** -digits ? "" : v > 0 ? "text-long" : "text-short");
const active = (s: AutopilotSleeve) => s.status === "running" || s.status === "paused" || !s.status;
const dateOf = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

export default function Page() {
  return (
    <Suspense>
      <AutopilotPage />
    </Suspense>
  );
}

function AutopilotPage() {
  const id = useSearchParams().get("id");
  return id ? <Detail id={id} /> : <Start />;
}

/* ------------------------------------------------------------------ */
/* Pieces                                                               */
/* ------------------------------------------------------------------ */

/** How the money is split, one segment per strategy. */
function Allocation({ sleeves }: { sleeves: AutopilotSleeve[] }) {
  const shown = sleeves.filter(active);
  return (
    <div>
      <div className="flex h-3 gap-[3px] overflow-hidden rounded-full">
        {shown.map((s, i) => (
          <motion.div key={s.name} initial={{ scaleX: 0 }} animate={{ scaleX: 1 }} transition={{ delay: i * 0.06, duration: 0.5, ease: [0.22, 1, 0.36, 1] }} style={{ width: `${s.weightPct}%`, background: SLEEVE_COLORS[i % SLEEVE_COLORS.length], transformOrigin: "left" }} />
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5">
        {shown.map((s, i) => (
          <span key={s.name} className="flex items-center gap-2 text-[13px] text-ink-2">
            <span className="h-2.5 w-2.5 rounded-[3px]" style={{ background: SLEEVE_COLORS[i % SLEEVE_COLORS.length] }} />
            {s.name} <span className="tnum text-muted">{s.weightPct}%</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function BacktestLine({ b }: { b: AutopilotSleeve["backtest"] }) {
  if (!b) return <span className="text-faint">Not backtested</span>;
  if (b.quality === "none") return <span className="text-faint">Can’t be backtested: {b.note.replace(/\.$/, "").toLowerCase()}</span>;
  if (b.trades === 0) return <span className="text-muted">Last 30 days: no trades, its conditions weren’t met</span>;
  return (
    <span className="tnum text-muted">
      Last 30 days: <span className={tone(b.returnPct, 1) || "text-ink-2"}>{pct(b.returnPct, 1)}</span> · max drawdown {b.maxDrawdownPct.toFixed(1)}% · {b.trades} trade{b.trades === 1 ? "" : "s"}
      {b.winRatePct != null ? ` · ${Math.round(b.winRatePct)}% won` : ""}
    </span>
  );
}

function SleeveCard({ s, i, live }: { s: AutopilotSleeve; i: number; live?: boolean }) {
  const [open, setOpen] = useState(false);
  const color = SLEEVE_COLORS[i % SLEEVE_COLORS.length];
  const gone = s.status === "replaced" || s.status === "failed";
  return (
    <Card className={`overflow-hidden ${gone ? "opacity-55" : ""}`}>
      <div className="flex gap-4 px-5 py-4" style={{ boxShadow: `inset 3px 0 0 ${color}` }}>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <div className="text-[15.5px] font-semibold tracking-[-0.01em] text-ink">{s.name}</div>
            <div className="tnum text-[13.5px] text-muted">
              {s.weightPct}% · {fmtUsd(s.allocationUsd, 0)}
              {s.status === "replaced" && " · replaced"}
              {s.status === "paused" && " · paused"}
              {s.status === "failed" && " · didn’t start"}
            </div>
          </div>
          <p className="mt-1 text-[14px] leading-relaxed text-ink-2">{s.why}</p>
          {s.error && <p className="mt-1 text-[13px] text-short">{s.error}</p>}
          <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 text-[13px]">
            {live && s.live && !gone ? (
              <span className="tnum text-muted">
                Worth <span className="text-ink">{fmtUsd(s.live.equityUsd, 2)}</span> · <span className={tone(s.live.returnPct, 1)}>{pct(s.live.returnPct, 1)}</span>
                {s.live.positions ? ` · ${s.live.positions} open` : " · waiting for its entry"}
              </span>
            ) : (
              <BacktestLine b={s.backtest} />
            )}
            <span className="flex items-center gap-3">
              <button onClick={() => setOpen((o) => !o)} className="text-ink-2 underline decoration-line-2 underline-offset-4 hover:text-ink">
                {open ? "Hide rules" : "Rules"}
              </button>
              {s.deploymentId && (
                <Link href={`/run?id=${encodeURIComponent(s.deploymentId)}`} className="text-ink-2 underline decoration-line-2 underline-offset-4 hover:text-ink">
                  Open run
                </Link>
              )}
            </span>
          </div>
        </div>
      </div>
      {open && (
        <div className="border-t border-line px-5 py-4">
          <StrategyRules strategy={s.strategy} />
          {s.rationale && <p className="mt-3 text-[13px] leading-relaxed text-muted">{s.rationale}</p>}
        </div>
      )}
    </Card>
  );
}

/** Real money needs the words typed, the same as starting any live run. */
function GoLive({ label, busy, onGo, onCancel }: { label: string; busy: boolean; onGo: (confirm: string) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-[12px] border border-short/30 bg-[var(--short-soft)] px-4 py-3">
      <span className="text-[14px] text-ink">Real money, from your own wallet. Type GO LIVE to confirm.</span>
      <input value={text} onChange={(e) => setText(e.target.value)} placeholder="GO LIVE" className="h-9 w-32 rounded-[8px] border border-line-2 bg-card px-3 text-[14px] text-ink outline-none focus:border-ink/40" />
      <Btn variant="danger" disabled={busy || text !== "GO LIVE"} onClick={() => onGo(text)}>
        {label}
      </Btn>
      <Btn variant="quiet" onClick={onCancel}>
        Cancel
      </Btn>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Start: goal → plan → running                                          */
/* ------------------------------------------------------------------ */

function Start() {
  const requireAuth = useRequireAuth();
  const mine = useApi(() => api.autopilots().catch(() => ({ autopilots: [] })), []);
  const [amount, setAmount] = useState("1000");
  const [risk, setRisk] = useState<AutopilotRisk>("balanced");
  const [focus, setFocus] = useState("");
  const [steps, setSteps] = useState<AutopilotProgress[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<Autopilot | null>(null);
  const [starting, setStarting] = useState(false);
  const [goLive, setGoLive] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useTitle("Autopilot");

  const usd = Number(amount.replace(/[^0-9.]/g, ""));
  const build = async () => {
    if (!requireAuth() || !(usd >= 100)) return;
    abort.current?.abort();
    abort.current = new AbortController();
    setBusy(true);
    setError(null);
    setPlan(null);
    setSteps([]);
    try {
      setPlan(await api.autopilotPlan({ amountUsd: usd, risk, ...(focus.trim() ? { focus: focus.trim() } : {}) }, (p) => setSteps((s) => [...s, p]), abort.current.signal));
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const start = async (mode: "paper" | "live", confirm?: string) => {
    if (!plan) return;
    setStarting(true);
    setError(null);
    try {
      const a = await api.startAutopilot(plan.id, mode, confirm);
      window.location.href = `/autopilot?id=${encodeURIComponent(a.id)}`;
    } catch (e) {
      setError((e as Error).message);
      setStarting(false);
    }
  };

  const list = (mine.data?.autopilots ?? []).filter((a) => a.status !== "draft");
  return (
    <>
      <PageHeader title="Autopilot" sub="Give Jinx a goal instead of a strategy. It builds a portfolio, runs it from your wallet, and reviews it every week." />
      <div className="space-y-10 px-5 pb-16 pt-6 lg:px-10">
        {!plan && (
          <Card className="max-w-[860px] p-5 sm:p-6">
            <div className="text-[13px] text-muted">How much</div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <div className="flex h-11 items-center rounded-[10px] border border-line-2 bg-paper px-3 focus-within:border-ink/40">
                <span className="text-[17px] text-muted">$</span>
                <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" aria-label="Amount in dollars" className="tnum w-28 bg-transparent px-1 text-[17px] text-ink outline-none" />
              </div>
              {AMOUNTS.map((a) => (
                <button key={a} onClick={() => setAmount(String(a))} className={`h-11 rounded-[10px] border px-4 text-[14px] transition-colors ${usd === a ? "border-ink/40 text-ink" : "border-line text-ink-2 hover:text-ink"}`}>
                  {fmtUsd(a, 0)}
                </button>
              ))}
            </div>

            <div className="mt-6 text-[13px] text-muted">How much risk</div>
            <div className="mt-2 grid gap-2 sm:grid-cols-3">
              {RISKS.map((r) => (
                <button key={r.id} onClick={() => setRisk(r.id)} className={`rounded-[12px] border px-4 py-3.5 text-left transition-colors ${risk === r.id ? "border-ink/50 bg-paper-2" : "border-line hover:border-line-2"}`}>
                  <div className="flex items-center justify-between text-[15px] font-semibold text-ink">
                    {r.name}
                    {risk === r.id && <IconCheck size={15} strokeWidth={2.2} className="text-long" />}
                  </div>
                  <div className="mt-1 text-[13px] leading-relaxed text-muted">{r.text}</div>
                </button>
              ))}
            </div>

            <div className="mt-6 text-[13px] text-muted">What you’re into, or want to avoid (optional)</div>
            <textarea
              value={focus}
              onChange={(e) => setFocus(e.target.value)}
              rows={2}
              placeholder="e.g. BTC and ETH, plus some Fed and sports markets. Nothing above 3×."
              className="mt-2 block w-full resize-none rounded-[10px] border border-line-2 bg-paper px-3.5 py-3 text-[15px] leading-relaxed text-ink outline-none placeholder:text-faint focus:border-ink/40"
            />
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
              <span className="text-[13px] text-faint">Takes about a minute: it drafts and backtests every strategy.</span>
              <Btn onClick={build} disabled={busy || !(usd >= 100)}>
                {busy ? (
                  <>
                    <span className="spin-slow block h-3.5 w-3.5 rounded-full border-2 border-paper/30 border-t-paper" /> Building…
                  </>
                ) : (
                  "Build my portfolio"
                )}
              </Btn>
            </div>
          </Card>
        )}

        {(busy || (steps.length > 0 && !plan)) && (
          <ol className="max-w-[860px] space-y-2">
            {steps.map((s, i) => (
              <motion.li key={i} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} className="flex items-center gap-2.5 text-[14px] text-ink-2">
                {i === steps.length - 1 && busy ? (
                  <span className="spin-slow block h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px] border-line-2 border-t-ink-2" />
                ) : (
                  <IconCheck size={14} strokeWidth={2.2} className={s.type === "warn" ? "shrink-0 text-trigger" : "shrink-0 text-long"} />
                )}
                {s.message}
              </motion.li>
            ))}
            {busy && steps.length === 0 && <li className="shimmer-text text-[14px]">Thinking about the mix…</li>}
          </ol>
        )}

        {error && <div className="max-w-[860px] rounded-[12px] bg-[var(--short-soft)] px-4 py-3 text-[14px] text-short">{error}</div>}

        {plan && (
          <section className="max-w-[960px] space-y-5">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <h2 className="text-[20px] font-semibold tracking-[-0.02em] text-ink">
                Your portfolio · {fmtUsd(plan.goal.amountUsd, 0)}, {plan.goal.risk}
              </h2>
              <Btn variant="quiet" onClick={() => setPlan(null)}>
                Change the goal
              </Btn>
            </div>
            <p className="text-[15px] leading-relaxed text-ink-2">{plan.summary}</p>
            <Allocation sleeves={plan.sleeves} />
            <div className="space-y-3">
              {plan.sleeves.map((s, i) => (
                <SleeveCard key={s.name} s={s} i={i} />
              ))}
            </div>
            <p className="text-[13px] leading-relaxed text-faint">Backtests replay the last 30 days and say nothing certain about the next. Every strategy has its own stop, and nothing changes after a review without you on real money.</p>
            {goLive ? (
              <GoLive label="Start with real money" busy={starting} onGo={(c) => start("live", c)} onCancel={() => setGoLive(false)} />
            ) : (
              <div className="flex flex-wrap gap-3">
                <Btn onClick={() => start("paper")} disabled={starting}>
                  {starting ? "Starting…" : "Start as practice"}
                </Btn>
                <Btn variant="ghost" onClick={() => setGoLive(true)} disabled={starting}>
                  Start with real money
                </Btn>
              </div>
            )}
          </section>
        )}

        {!plan && !busy && list.length > 0 && (
          <section className="max-w-[960px]">
            <h2 className="mb-3 text-[15px] font-semibold text-ink">Your autopilots</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {list.map((a) => (
                <Link key={a.id} href={`/autopilot?id=${encodeURIComponent(a.id)}`} className="block rounded-[12px] border border-line bg-card p-4 transition-colors hover:border-line-2">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="text-[15px] font-semibold text-ink">
                      {fmtUsd(a.goal.amountUsd, 0)} · {a.goal.risk}
                    </span>
                    <span className="text-[13px] text-muted">{a.mode === "live" ? "Real money" : "Practice"} · {a.status}</span>
                  </div>
                  <div className="tnum mt-1 text-[22px] font-medium tracking-[-0.02em] text-ink">{fmtUsd(a.totals.valueUsd, 2)}</div>
                  <div className="tnum text-[13px]">
                    <span className={tone(a.totals.returnPct, 1) || "text-muted"}>{pct(a.totals.returnPct, 1)}</span>
                    <span className="text-muted"> · {a.sleeves.filter((s) => s.status === "running" || s.status === "paused").length} strategies</span>
                  </div>
                  <div className="mt-3">
                    <Allocation sleeves={a.sleeves} />
                  </div>
                </Link>
              ))}
            </div>
          </section>
        )}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* One autopilot                                                         */
/* ------------------------------------------------------------------ */

function Detail({ id }: { id: string }) {
  const q = useApi(() => api.autopilot(id), [id], { pollMs: 15_000 });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const a = q.data;
  useTitle(a ? `Autopilot ${fmtUsd(a.goal.amountUsd, 0)}` : "Autopilot");

  const act = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
      await q.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (!a) return <div className="p-10">{q.error ? <Empty title="Couldn’t load this autopilot" sub={q.error.message} action={<Btn href="/autopilot">Autopilot</Btn>} /> : <div className="h-64 animate-pulse rounded-[12px] bg-paper-2" />}</div>;

  const review = a.reviews.at(-1);
  const pending = review && !review.applied && review.changes.some((c) => c.type !== "keep");
  const current = a.sleeves.filter(active);
  const past = a.sleeves.filter((s) => !active(s));
  return (
    <>
      <PageHeader
        back={{ href: "/autopilot", label: "Autopilot" }}
        title={`${fmtUsd(a.goal.amountUsd, 0)} · ${a.goal.risk}`}
        sub={
          <span>
            {a.mode === "live" ? "Real money" : "Practice"} · {a.status === "running" ? "running" : a.status} {a.startedAt ? `since ${dateOf(a.startedAt)}` : ""}
            {a.goal.focus ? ` · “${a.goal.focus}”` : ""}
          </span>
        }
        actions={
          a.status === "running" || a.status === "paused" ? (
            <>
              <Btn variant="ghost" disabled={!!busy} onClick={() => act("review", () => api.reviewAutopilot(a.id))}>
                {busy === "review" ? "Reviewing…" : "Review now"}
              </Btn>
              {a.status === "running" ? (
                <Btn variant="quiet" disabled={!!busy} onClick={() => act("pause", () => api.autopilotControl(a.id, "pause"))}>
                  Pause all
                </Btn>
              ) : (
                <Btn variant="quiet" disabled={!!busy} onClick={() => act("resume", () => api.autopilotControl(a.id, "resume"))}>
                  Resume all
                </Btn>
              )}
              <Btn
                variant="quiet"
                disabled={!!busy}
                onClick={() => window.confirm("Stop the autopilot? Every strategy stops and its positions are closed at market.") && act("stop", () => api.autopilotControl(a.id, "stop"))}
              >
                Stop
              </Btn>
            </>
          ) : undefined
        }
      />
      <div className="space-y-8 px-5 pb-16 pt-6 lg:px-10">
        {error && <div className="rounded-[12px] bg-[var(--short-soft)] px-4 py-3 text-[14px] text-short">{error}</div>}
        <div className="grid grid-cols-2 gap-x-6 gap-y-5 border-y border-line py-5 sm:grid-cols-4">
          <Stat label="Worth" value={fmtUsd(a.totals.valueUsd, 2)} sub={`of ${fmtUsd(a.goal.amountUsd, 0)}`} />
          <Stat label="Return" value={pct(a.totals.returnPct, 2)} tone={tone(a.totals.returnPct, 2) === "text-long" ? "long" : tone(a.totals.returnPct, 2) === "text-short" ? "short" : undefined} />
          <Stat label="Open positions" value={a.totals.positions} />
          <Stat label="Next review" value={a.nextReviewAt ? dateOf(a.nextReviewAt) : "—"} sub={a.reviews.length ? `${a.reviews.length} so far` : "the first one is a week in"} />
        </div>

        <section className="max-w-[960px]">
          <Allocation sleeves={a.sleeves} />
        </section>

        {review && (
          <section className="max-w-[960px]">
            <h2 className="mb-3 text-[15px] font-semibold text-ink">Latest review · {dateOf(review.at)}</h2>
            <Card className="p-5">
              <p className="text-[15px] leading-relaxed text-ink">{review.summary}</p>
              <ul className="mt-4 divide-y divide-line border-t border-line">
                {review.changes.map((c) => (
                  <li key={c.sleeve} className="grid gap-x-4 py-3 sm:grid-cols-[150px_minmax(0,1fr)]">
                    <span className={`text-[13.5px] font-medium ${c.type === "keep" ? "text-muted" : "text-ink"}`}>
                      {c.type === "keep" ? "Keep" : c.type === "replace" ? "Replace" : c.type === "pause" ? "Pause" : "Resume"} · {c.sleeve}
                    </span>
                    <span className="text-[13.5px] leading-relaxed text-ink-2">
                      {c.why}
                      {c.thesis && <span className="mt-1 block text-ink">New: {c.thesis}</span>}
                    </span>
                  </li>
                ))}
              </ul>
              {review.errors?.length ? <p className="mt-3 text-[13px] text-short">{review.errors.join(" · ")}</p> : null}
              <div className="mt-4 flex flex-wrap items-center gap-3">
                {pending ? (
                  a.mode === "live" && review.changes.some((c) => c.type === "replace") ? (
                    confirming ? (
                      <GoLive label="Apply the changes" busy={busy === "apply"} onGo={(c) => act("apply", () => api.applyAutopilot(a.id, c))} onCancel={() => setConfirming(false)} />
                    ) : (
                      <Btn onClick={() => setConfirming(true)}>Apply the changes</Btn>
                    )
                  ) : (
                    <Btn disabled={busy === "apply"} onClick={() => act("apply", () => api.applyAutopilot(a.id))}>
                      {busy === "apply" ? "Applying…" : "Apply the changes"}
                    </Btn>
                  )
                ) : review.applied && review.changes.some((c) => c.type !== "keep") ? (
                  <span className="text-[13px] text-muted">Applied {review.appliedAt ? dateOf(review.appliedAt) : ""}</span>
                ) : (
                  <span className="text-[13px] text-muted">Nothing to change this time.</span>
                )}
              </div>
            </Card>
          </section>
        )}

        {a.mode === "paper" && (a.status === "running" || a.status === "paused") && (
          <label className="flex max-w-[960px] cursor-pointer items-start gap-3 text-[14px] text-ink-2">
            <input type="checkbox" checked={a.autoApply} disabled={!!busy} onChange={(e) => act("settings", () => api.autopilotSettings(a.id, e.target.checked))} className="mt-1" />
            <span>
              <span className="text-ink">Apply review changes on its own.</span> Practice only: with real money, Jinx always asks first.
            </span>
          </label>
        )}

        <section className="max-w-[960px] space-y-3">
          <h2 className="text-[15px] font-semibold text-ink">Strategies</h2>
          {current.map((s) => (
            <SleeveCard key={`${s.name}-${s.deploymentId}`} s={s} i={a.sleeves.filter(active).indexOf(s)} live />
          ))}
        </section>

        {past.length > 0 && (
          <section className="max-w-[960px] space-y-3">
            <h2 className="text-[15px] font-semibold text-ink">Replaced</h2>
            {past.map((s, i) => (
              <SleeveCard key={`${s.name}-${s.deploymentId ?? i}`} s={s} i={i} live />
            ))}
          </section>
        )}

        {a.reviews.length > 1 && (
          <section className="max-w-[960px]">
            <h2 className="mb-3 text-[15px] font-semibold text-ink">Earlier reviews</h2>
            <ul className="divide-y divide-line border-y border-line">
              {a.reviews
                .slice(0, -1)
                .reverse()
                .map((r) => (
                  <li key={r.at} className="py-3 text-[14px] leading-relaxed text-ink-2">
                    <span className="text-muted">{dateOf(r.at)} · </span>
                    {r.summary}
                  </li>
                ))}
            </ul>
          </section>
        )}
      </div>
    </>
  );
}
