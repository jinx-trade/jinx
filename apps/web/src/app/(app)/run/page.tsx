"use client";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTitle } from "@/lib/use-title";
import { useSearchParams } from "next/navigation";
import { AnimatePresence, motion } from "motion/react";
import Link from "next/link";
import type { EngineEvent } from "@jinx/engine";
import { instrumentKey, instrumentLabel, type Instrument } from "@jinx/strategy";
import { api, type Snapshot } from "@/lib/api";
import { useRequireAuth } from "@/lib/auth";
import { runMoney } from "@/lib/run-money";
import { useApi, fmtUsd, fmtPct, fmtPrice } from "@/lib/use-api";
import { PageHeader, Card, Btn, Stat, Empty } from "@/components/app/AppShell";
import { RunStatus } from "@/components/app/RunCard";
import { WhatsHappening } from "@/components/app/WhatsHappening";
import { SourceLink, sourceLabel } from "@/components/app/Source";
import type { Evidence } from "@jinx/strategy";
import { StrategyRules } from "@/components/app/StrategyRules";
import { AssetIcon } from "@/components/ui/AssetIcon";
import { instrumentIcon, strategyInstruments } from "@/lib/assets";
import { TradesChart } from "@/components/chart/TradesChart";
import { InstructRun, SellButton } from "@/components/app/RunControls";
import { StrategyCanvas } from "@/components/app/StrategyCanvas";
import { EquityChart } from "@/components/app/EquityChart";
import { ShareResult } from "@/components/app/ShareResult";
import { PublishDialog } from "@/components/app/Creators";
import { tradesSolana } from "@/lib/trading";

const EVENT: Record<string, [label: string, color: string]> = {
  fill: ["Trade", "var(--long)"],
  trigger_fired: ["Rule fired", "var(--trigger)"],
  trigger_met: ["Conditions met", "var(--trigger)"],
  rejected: ["Blocked", "var(--short)"],
  error: ["Error", "var(--short)"],
  warning: ["Warning", "var(--trigger)"],
  notify: ["Alert", "var(--signal)"],
  intent: ["Order", "var(--ink)"],
  noop: ["Nothing to do", "var(--muted)"],
  status: ["Status", "var(--muted)"],
  tick: ["Check", "var(--line-2)"],
};

/**
 * One rule firing produces several engine events (conditions met, fired, the
 * order, its outcome). Keep only the most telling one per rule and moment.
 */
function condense(events: EngineEvent[]): EngineEvent[] {
  type D = { intentKey?: string; triggerId?: string; noop?: boolean; intent?: { key: string; triggerId: string }; fill?: { intentKey?: string } };
  const d = (e: EngineEvent) => (e.data ?? {}) as D;
  const isNoop = (e: EngineEvent) => e.type === "intent" && (d(e).noop || /nothing to close/i.test(e.message));
  const bucket = (ts: number) => Math.round(ts / 5000);
  const outcomes = new Set<string>();
  const acted = new Set<string>();
  const fired = new Set<string>();
  for (const e of events) {
    const x = d(e);
    if (e.type === "fill" && x.fill?.intentKey) outcomes.add(x.fill.intentKey);
    if ((e.type === "rejected" || isNoop(e)) && x.intentKey) outcomes.add(x.intentKey);
    const tid = x.intent?.triggerId ?? (isNoop(e) ? x.triggerId : undefined);
    if (tid) for (const k of [-1, 0, 1]) acted.add(`${tid}@${bucket(e.ts) + k}`);
    if (e.type === "trigger_fired" && x.triggerId) for (const k of [-1, 0, 1]) fired.add(`${x.triggerId}@${bucket(e.ts) + k}`);
  }
  return events.filter((e) => {
    const x = d(e);
    if (e.type === "intent" && x.intent && outcomes.has(x.intent.key)) return false;
    if ((e.type === "trigger_fired" || e.type === "trigger_met") && x.triggerId && acted.has(`${x.triggerId}@${bucket(e.ts)}`)) return false;
    if (e.type === "trigger_met" && x.triggerId && fired.has(`${x.triggerId}@${bucket(e.ts)}`)) return false;
    return true;
  });
}

/** Older engine events used raw ids; rewrite them with the names the page shows. */
function readable(msg: string, strategy: Snapshot["deployment"]["strategy"]): string {
  const rule = (id: string) => {
    const i = strategy.triggers.findIndex((t) => t.id === id);
    return i >= 0 ? `Rule ${i + 1}` : id.replaceAll("_", " ");
  };
  const token = (key: string) => {
    for (const a of strategy.actions) if (a.type === "open" && a.instrument.kind === "token" && key.endsWith(a.instrument.mint)) return a.label ?? instrumentLabel(a.instrument);
    const tail = key.split(":").pop() ?? key;
    return tail.length > 16 ? `${tail.slice(0, 4)}…${tail.slice(-4)}` : tail;
  };
  return msg
    .replace(/^Trigger "([^"]+)" is met$/, (_m, id: string) => `Conditions met: ${rule(id)}`)
    .replace(/^Trigger "([^"]+)" fired$/, (_m, id: string) => `${rule(id)} fired`)
    .replace(/\(trigger ([a-z0-9_-]+)\)/g, (_m, id: string) => `(${rule(id).toLowerCase()})`)
    .replace(/^[a-z0-9_-]+: nothing to close \(([^)]+)\)$/, (_m, k: string) => `Nothing to close: no open ${k === "all" ? "positions" : `${token(k)} position`}`)
    .replace(/^[a-z0-9_-]+: close ((?:sol|hl):\S+)/, (_m, k: string) => `Close ${token(k)}`)
    .replace(/^Tick: equity/, "Checked the market: value")
    .replace(/(?:sol|hl):(?:token|perp|spot):(\S+)/g, (m) => token(m));
}

/** Why a trade happened, in plain words. */
const REASON: Record<string, string> = {
  entry: "entry",
  manual: "you closed",
  stop_loss: "stop",
  take_profit: "target",
  trailing_stop: "trailing stop",
  time_exit: "time’s up",
  close_action: "rule",
  kill: "stopped",
  liquidation: "liquidated",
  out_of_range: "out of range",
  token_health: "market turned",
  write_off: "written off",
};

/** Real money notice, plus the owner's choice to show this run's return on the leaderboard. */
function ShareRow({ id, shared, onChange, venue, onPublish }: { id: string; shared: boolean; onChange: () => void; venue: string; /** Offered once it's shared and the strategy isn't published yet. */ onPublish?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [on, setOn] = useState(shared);
  useEffect(() => setOn(shared), [shared]);
  const toggle = async () => {
    setBusy(true);
    try {
      await api.shareRun(id, !on);
      setOn(!on);
      onChange();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-3 rounded-[12px] border border-line bg-card px-4 py-3 text-[14px] sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
      <span className="text-ink-2">Trades with real money from your {venue}.</span>
      <button onClick={toggle} disabled={busy} role="switch" aria-checked={on} className="inline-flex items-center gap-2.5 text-[13.5px] text-ink-2 hover:text-ink disabled:opacity-60">
        <span className={`relative h-5 w-9 rounded-full transition-colors ${on ? "bg-long" : "bg-line-2"}`}>
          <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-[left] ${on ? "left-[18px]" : "left-0.5"}`} />
        </span>
        <span className="text-left">
          Show the return on the leaderboard <span className="text-faint">(percent only)</span>
        </span>
      </button>
      {on && onPublish && (
        <span className="text-[13px] text-muted sm:basis-full">
          It’s on the Runs board.{" "}
          <button onClick={onPublish} className="font-medium text-ink underline decoration-line-2 underline-offset-4 hover:decoration-ink">
            Publish the strategy too
          </button>{" "}
          so others can run it.
        </span>
      )}
    </div>
  );
}

/** Buys waiting for the owner's yes, each with Buy / Skip and the time left. */
function PendingBuys({ id, pending, onDone }: { id: string; pending: NonNullable<Snapshot["pending"]>; onDone: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);
  const answer = async (key: string, approve: boolean) => {
    setBusy(key);
    setError(null);
    try {
      await api.decide(id, key, approve);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
      onDone();
    }
  };
  return (
    <Card className="overflow-hidden border-[var(--trigger)]/40">
      <div className="border-b border-line px-5 py-3 text-[13px] font-medium text-ink-2">Waiting for your OK</div>
      <ul className="divide-y divide-line">
        {pending.map((p) => {
          const left = Math.max(0, Math.round((p.expiresAt - now) / 1000));
          return (
            <li key={p.key} className="flex flex-col gap-3 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="text-[14.5px] text-ink">{p.text}</div>
                <div className="tnum mt-0.5 text-[12.5px] text-muted">{left > 0 ? `Skipped by itself in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : "Skipping…"}</div>
              </div>
              <div className="flex shrink-0 gap-2">
                <Btn variant="quiet" disabled={busy === p.key} onClick={() => void answer(p.key, false)}>
                  Skip
                </Btn>
                <Btn disabled={busy === p.key || left === 0} onClick={() => void answer(p.key, true)}>
                  {busy === p.key ? "…" : "Buy"}
                </Btn>
              </div>
            </li>
          );
        })}
      </ul>
      {error && <p className="px-5 pb-3 text-[13px] text-short">{error}</p>}
    </Card>
  );
}

function HoldToKill({ onKill }: { onKill: () => void }) {
  const [p, setP] = useState(0);
  const timer = useRef<number | null>(null);
  const start = () => {
    const t0 = performance.now();
    const step = () => {
      const v = Math.min(1, (performance.now() - t0) / 1100);
      setP(v);
      if (v >= 1) {
        onKill();
        setP(0);
        return;
      }
      timer.current = requestAnimationFrame(step);
    };
    timer.current = requestAnimationFrame(step);
  };
  const cancel = () => {
    if (timer.current) cancelAnimationFrame(timer.current);
    setP(0);
  };
  return (
    <button
      onPointerDown={start}
      onPointerUp={cancel}
      onPointerLeave={cancel}
      onKeyDown={(e) => (e.key === " " || e.key === "Enter") && !e.repeat && start()}
      onKeyUp={cancel}
      className="relative inline-flex h-9 select-none items-center gap-2 overflow-hidden rounded-[10px] border border-[color-mix(in_oklab,var(--short)_35%,transparent)] px-3.5 text-[14px] font-medium text-short"
      aria-label="Hold to stop: closes every position this strategy holds"
      title="Hold for a second to close every position this strategy holds"
    >
      <span className="absolute inset-y-0 left-0 bg-[var(--short-soft)]" style={{ width: `${p * 100}%` }} />
      <span className="relative">{p > 0 ? "Keep holding…" : "Hold to stop"}</span>
    </button>
  );
}

function Run() {
  const id = useSearchParams().get("id") ?? "";
  const snap = useApi(id ? () => api.deployment(id) : null, [id], { pollMs: 4_000 });
  useTitle(snap.data?.deployment.strategy.name);
  const fills = useApi(id ? () => api.fills(id) : null, [id], { pollMs: 8_000 });
  // Publishing the strategy behind this run.
  const [publishing, setPublishing] = useState(false);
  const [publishNote, setPublishNote] = useState<string | null>(null);
  const [events, setEvents] = useState<EngineEvent[]>([]);
  const [showTicks, setShowTicks] = useState(false);
  const [view, setView] = useState<"rules" | "graph">("rules");
  const [controlError, setControlError] = useState<string | null>(null);
  const requireAuth = useRequireAuth();

  useEffect(() => {
    if (!id) return;
    let alive = true;
    api.events(id).then((r) => alive && setEvents(r.events.slice(-200).reverse())).catch(() => {});
    const unsub = api.subscribe((e) => {
      setEvents((prev) => [e, ...prev].slice(0, 300));
      if (e.type === "fill" || e.type === "trigger_fired" || e.type === "status") {
        snap.refresh();
        fills.refresh();
      }
    }, id);
    return () => {
      alive = false;
      unsub();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // A trade can land between loading the list and the live stream connecting (a strategy that buys
  // right away does exactly that): whenever the number of trades changes, reload the list.
  const fillCount = fills.data?.fills.length ?? 0;
  useEffect(() => {
    if (!id || !fillCount) return;
    let alive = true;
    api.events(id).then((r) => alive && setEvents(r.events.slice(-200).reverse())).catch(() => {});
    return () => {
      alive = false;
    };
  }, [id, fillCount]);

  const s = snap.data;
  const live = useMemo(
    () =>
      s
        ? {
            signalValues: s.signalValues,
            triggers: s.triggers.map((t) => ({ id: t.id, met: t.met })),
            positions: s.positions.map((p) => ({ actionId: p.actionId, unrealizedPnlPct: p.unrealizedPnlPct })),
            firedActions: [
              ...new Set(
                events
                  .filter((e) => e.type === "fill" || e.type === "notify" || e.type === "intent")
                  .map((e) => (e.data as { actionId?: string } | undefined)?.actionId)
                  .filter((x): x is string => !!x)
              ),
            ],
          }
        : undefined,
    [s, events]
  );

  if (!id) return <div className="p-10"><Empty title="No run selected" action={<Btn href="/portfolio">Portfolio</Btn>} /></div>;
  if (!s) {
    return (
      <div className="p-10">
        {snap.error ? <Empty title="Couldn’t load this run" sub={snap.error.message} action={<Btn href="/portfolio">Portfolio</Btn>} /> : <div className="h-64 animate-pulse rounded-[12px] bg-paper-2" />}
      </div>
    );
  }

  const d = s.deployment;
  const money = runMoney(s);
  // The engine books every fee as realized, including the one paid to open a position that's still
  // open: "closed profit" leaves that out (it's in Return), so it reads $0 until something closes.
  const openIds = new Set(s.positions.map((p) => p.id));
  const closedPnl = s.realizedPnlUsd + (fills.data?.fills ?? []).filter((f) => f.reason === "entry" && openIds.has(f.positionId)).reduce((n, f) => n + f.feeUsd, 0);
  // With leverage, the money put in and the position differ: $5 at 20× holds $100 of ETH.
  const levs = s.positions.map((p) => p.leverage ?? 1);
  const lev = { max: Math.max(1, ...levs), min: Math.min(...(levs.length ? levs : [1])), positionUsd: s.positions.reduce((n, p) => n + p.sizeUsd * (p.leverage ?? 1), 0) };
  const status = d.status;
  // Owner actions on a live (or legacy) run that is still going. Alerts-only runs hold nothing.
  const canAct = (status === "running" || status === "paused") && !d.alertsOnly;
  const refreshAll = () => {
    void snap.refresh();
    fills.refresh();
  };
  const control = async (a: "pause" | "resume" | "stop" | "kill" | "tick") => {
    if (!requireAuth()) return;
    setControlError(null);
    try {
      await api.control(id, a);
    } catch (e) {
      setControlError((e as { status?: number }).status === 403 ? "Only the owner of this run can control it." : (e as Error).message);
      return;
    }
    snap.refresh();
    fills.refresh();
  };
  const shown = condense(showTicks ? events : events.filter((e) => e.type !== "tick"));
  // What a buy reacted to: the newest event with a source in the two minutes before it.
  const whyOf = (ts: number): Evidence | null => {
    for (const e of events) {
      if (e.type !== "trigger_fired" || e.ts > ts + 1_000 || ts - e.ts > 120_000) continue;
      const src = (e.data as { source?: Evidence } | undefined)?.source;
      if (src) return src;
    }
    return null;
  };

  const metMap = Object.fromEntries(s.triggers.map((t) => [t.id, t.met]));
  const tone = (v: number) => (v > 0 ? "long" : v < 0 ? "short" : undefined);
  const fillList = [...(fills.data?.fills ?? [])].reverse();
  const quiet = s.positions.length === 0 && fillList.length === 0;
  // What to chart: the strategy's own markets, plus whatever it holds (a copy strategy has no
  // markets of its own, only the ones the leader trades).
  const traded = [...new Map([...strategyInstruments(d.strategy), ...s.positions.map((p) => p.instrument)].map((i) => [instrumentKey(i), i])).values()];
  // Only perps have a price history to chart; prediction odds are read live and shown in the tables.
  const charted = traded.filter((i) => i.kind === "perp");
  const byKey = new Map(traded.map((i) => [instrumentKey(i), i]));
  const pxOf = (i: Instrument | undefined, v: number | null | undefined) => (i?.kind === "outcome" && v != null && Number.isFinite(v) ? `${(v * 100).toFixed(1)}¢` : fmtPrice(v));

  return (
    <>
      <PageHeader
        back={{ href: "/portfolio", label: "Portfolio" }}
        title={d.strategy.name}
        sub={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <RunStatus s={s} />
            <span className="text-faint">·</span>
            <span>checks every {d.intervalSec < 60 ? `${d.intervalSec} s` : `${d.intervalSec / 60} min`}</span>
          </span>
        }
        actions={
          <>
            {!d.alertsOnly && money.traded && <ShareResult id={d.id} name={d.strategy.name} strategy={d.strategy} />}
            {s.strategyEntry?.published ? (
              <Btn variant="quiet" href={`/strategy?id=${encodeURIComponent(s.strategyEntry.id)}`}>
                {s.strategyEntry.mine ? "Your published strategy" : "View strategy"}
              </Btn>
            ) : (
              s.mine &&
              !d.alertsOnly && (
                <Btn variant="quiet" onClick={() => setPublishing(true)}>
                  Publish strategy
                </Btn>
              )
            )}
            <Btn variant="quiet" href={`/new?from=${encodeURIComponent(`run:${d.id}`)}`}>
              Edit a copy
            </Btn>
            {(status === "running" || status === "paused") && (
              <Btn variant="quiet" onClick={() => control("tick")} className="max-sm:hidden">
                Check now
              </Btn>
            )}
            {status === "running" && (
              <Btn variant="ghost" onClick={() => control("pause")}>
                Pause
              </Btn>
            )}
            {status === "paused" && (
              <Btn variant="ghost" onClick={() => control("resume")}>
                Resume
              </Btn>
            )}
            {(status === "running" || status === "paused") && <HoldToKill onKill={() => control("kill")} />}
          </>
        }
      />
      <div className="space-y-8 px-5 pb-16 pt-6 lg:px-10">
        {s.mine !== false && !d.alertsOnly && <WhatsHappening s={s} events={events} fills={fills.data?.fills ?? []} canAct={canAct} onChange={refreshAll} />}
        {d.status === "running" && snap.data?.pending?.some((p) => !p.approved) && <PendingBuys id={d.id} pending={snap.data.pending.filter((p) => !p.approved)} onDone={() => void snap.refresh()} />}
        {publishing && (
          <PublishDialog
            entry={{ id: d.id, strategy: d.strategy, summary: null, published: false, showHandle: false }}
            handle={null}
            open={publishing}
            onClose={() => setPublishing(false)}
            submit={(o) => api.publishRun(d.id, o)}
            onDone={(e) => {
              setPublishNote(`Published. It’s on Strategies as “${e.strategy.name}”.`);
              void snap.refresh();
            }}
          />
        )}
        {publishNote && <p className="text-[13.5px] text-long">{publishNote}</p>}
        {d.mode === "live" && (
          <ShareRow
            id={d.id}
            shared={Boolean(s.shared)}
            onPublish={s.mine && !d.alertsOnly && !s.strategyEntry?.published ? () => setPublishing(true) : undefined}
            onChange={() => snap.refresh()}
            venue={tradesSolana(d.strategy) ? "Solana trading wallet" : "account"}
          />
        )}
        {d.mode === "paper" && !d.alertsOnly && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-line bg-[var(--trigger-soft)] px-4 py-3">
            <p className="text-[14px] text-ink-2">
              {money.traded && money.returnPct > 0 ? (
                <>
                  <span className="font-semibold text-ink">Up {money.returnPct.toFixed(1)}% in practice</span> since {new Date(d.createdAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}. Run the same strategy with real money, from your own wallet.
                </>
              ) : (
                <>
                  <span className="font-semibold text-ink">Practice.</span> Pretend money at real prices: these trades aren’t real, and nothing here is yours to withdraw.
                </>
              )}
            </p>
            <Btn href={`/new?from=${encodeURIComponent(`run:${d.id}`)}&mode=live`}>{money.traded && money.returnPct > 0 ? "Run it live" : "Start it for real"}</Btn>
          </div>
        )}
        {controlError && <div className="rounded-[12px] bg-[var(--short-soft)] px-4 py-3 text-[14px] text-short">{controlError}</div>}

        {d.alertsOnly && (
          <div className="rounded-[12px] border border-line bg-card px-4 py-3 text-[14px] text-ink-2">
            Alerts only. This run never trades: when a rule would buy or sell, you get a message instead.{" "}
            <Link href="/settings" className="text-ink underline decoration-line-2 underline-offset-4 hover:decoration-ink">
              Alert settings
            </Link>
          </div>
        )}
        <div className={`grid grid-cols-2 gap-x-6 gap-y-5 border-y border-line py-5 sm:grid-cols-4 ${d.alertsOnly ? "hidden" : ""}`}>
          <Stat
            label={money.traded ? "Put in" : "Budget"}
            value={fmtUsd(money.putIn, 2)}
            sub={
              money.open
                ? lev.max > 1
                  ? `a ${fmtUsd(lev.positionUsd, 2)} position at ${lev.max === lev.min ? "" : "up to "}${lev.max}×`
                  : `worth ${fmtUsd(money.worth, 2)} now`
                : money.traded
                  ? `got back ${fmtUsd(money.worth, 2)}`
                  : undefined
            }
          />
          <Stat
            label="Return"
            value={fmtPct(money.returnPct)}
            tone={tone(money.returnPct)}
            sub={money.fees > 0 ? `after ${fmtUsd(money.fees, 2)} fees${s.builderFeesUsd ? ` (Jinx ${fmtUsd(s.builderFeesUsd, 2)})` : ""}` : undefined}
          />
          <Stat label="Open profit" value={fmtUsd(s.unrealizedPnlUsd, 2)} tone={tone(s.unrealizedPnlUsd)} sub={s.positions.length ? fmtPct(money.openPct) : undefined} />
          <Stat label="Closed profit" value={fmtUsd(closedPnl, 2)} tone={tone(closedPnl)} />
        </div>

        <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_380px]">
          <div className="min-w-0 space-y-8">
            <section>
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-[15px] font-semibold text-ink">How it trades</h2>
                <div role="tablist" className="flex gap-4 text-[13.5px]">
                  {(
                    [
                      ["rules", "Rules"],
                      ["graph", "Diagram"],
                    ] as const
                  ).map(([k, l]) => (
                    <button
                      key={k}
                      role="tab"
                      aria-selected={view === k}
                      onClick={() => setView(k)}
                      className={`border-b-2 pb-1 transition-colors ${view === k ? "border-ink font-medium text-ink" : "border-transparent text-muted hover:text-ink"}`}
                    >
                      {l}
                    </button>
                  ))}
                </div>
              </div>
              {view === "rules" ? <StrategyRules strategy={d.strategy} met={metMap} /> : <StrategyCanvas strategy={d.strategy} live={live} animate={false} />}
            </section>

            {canAct && (
              <section>
                <InstructRun deploymentId={d.id} onDone={refreshAll} />
              </section>
            )}

            {charted.length > 0 && (
              <section>
                <h2 className="mb-3 text-[15px] font-semibold text-ink">The market</h2>
                <Card className="p-5">
                  <TradesChart instruments={charted} fills={fills.data?.fills ?? []} startedAt={d.createdAt} />
                </Card>
              </section>
            )}

            {quiet && !d.alertsOnly ? (
              <section>
                <Card className="px-5 py-10 text-center">
                  <p className="text-[14.5px] font-medium text-ink">Waiting for a rule to fire</p>
                  <p className="mt-1 text-[14px] text-muted">Trades, open positions and the value chart show up here once it trades.</p>
                </Card>
              </section>
            ) : (
              <>
            <section className={d.alertsOnly ? "hidden" : ""}>
              <h2 className="mb-3 text-[15px] font-semibold text-ink">Value over time</h2>
              <Card className="p-5">
                <EquityChart points={s.equityCurve} base={d.allocationUsd} />
              </Card>
            </section>

            <section className={d.alertsOnly ? "hidden" : ""}>
              <h2 className="mb-3 text-[15px] font-semibold text-ink">
                Open positions <span className="font-normal text-muted">{s.positions.length || ""}</span>
              </h2>
              <Card className="overflow-hidden">
                {s.positions.length === 0 ? (
                  <p className="px-5 py-8 text-center text-[14px] text-muted">No open positions. It’s waiting for a rule to fire.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-[13.5px] sm:min-w-[680px]">
                      <thead className="text-[12.5px] text-muted">
                        <tr className="border-b border-line">
                          <th className="py-2.5 pl-4 pr-3 font-normal sm:pl-5">Market</th>
                          <th className="hidden px-3 py-2.5 font-normal sm:table-cell">Side</th>
                          <th className="hidden px-3 py-2.5 text-right font-normal sm:table-cell">Size</th>
                          <th className="hidden px-3 py-2.5 text-right font-normal sm:table-cell">Entry</th>
                          <th className="hidden px-3 py-2.5 text-right font-normal sm:table-cell">Now</th>
                          <th className="hidden px-3 py-2.5 text-right font-normal sm:table-cell">Liquidation</th>
                          <th className="px-3 py-2.5 text-right font-normal">Profit</th>
                          {canAct && <th className="py-2.5 pl-2 pr-4 sm:px-5" />}
                        </tr>
                      </thead>
                      <tbody>
                        {s.positions.map((p) => (
                          <tr key={p.id} className="border-b border-line last:border-0">
                            <td className="py-3 pl-4 pr-3 font-medium text-ink sm:pl-5">
                              <span className={`inline-flex items-center gap-2.5 ${p.instrument.kind === "outcome" ? "max-w-[52vw] leading-snug sm:max-w-[300px]" : "whitespace-nowrap"}`}>
                                <AssetIcon {...instrumentIcon(p.instrument)} size={20} />
                                {instrumentLabel(p.instrument)}
                              </span>
                              {/* on a phone, size and prices go under the market */}
                              <div className="tnum mt-0.5 whitespace-nowrap text-[12px] font-normal text-muted sm:hidden">
                                {`${p.instrument.kind === "outcome" ? "" : `${p.side === "long" ? "Long" : "Short"}${p.leverage > 1 ? ` ${p.leverage}×` : ""} · `}${fmtUsd(p.sizeUsd, 0)} · ${pxOf(p.instrument, p.entryPrice)} → ${pxOf(p.instrument, p.markPrice)}`}
                              </div>
                            </td>
                              <>
                                <td className={`hidden px-3 py-3 sm:table-cell ${p.side === "long" ? "text-long" : "text-short"}`}>
                                  {p.instrument.kind === "outcome" ? "Bought" : p.side === "long" ? "Long" : "Short"}
                                  {p.leverage > 1 ? <span className="text-muted"> {p.leverage}×</span> : null}
                                </td>
                                <td className="tnum hidden px-3 py-3 text-right sm:table-cell">{fmtUsd(p.sizeUsd, 2)}</td>
                                <td className="tnum hidden px-3 py-3 text-right text-ink-2 sm:table-cell">{pxOf(p.instrument, p.entryPrice)}</td>
                                <td className="tnum hidden px-3 py-3 text-right sm:table-cell">{pxOf(p.instrument, p.markPrice)}</td>
                                <td className="tnum hidden px-3 py-3 text-right text-ink-2 sm:table-cell">{p.liquidationPrice ? pxOf(p.instrument, p.liquidationPrice) : "—"}</td>
                                <td className={`tnum whitespace-nowrap px-3 py-3 text-right ${p.unrealizedPnlUsd >= 0 ? "text-long" : "text-short"}`}>
                                  {fmtUsd(p.unrealizedPnlUsd, 2)} <span className="block text-[12px] opacity-80 sm:inline">{fmtPct(p.unrealizedPnlPct)}</span>
                                </td>
                              </>
                            {canAct && (
                              <td className="py-3 pl-2 pr-4 text-right sm:px-5">
                                <SellButton deploymentId={d.id} positionId={p.id} label={instrumentLabel(p.instrument)} onDone={refreshAll} />
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </section>

            <section className={d.alertsOnly ? "hidden" : ""}>
              <h2 className="mb-3 text-[15px] font-semibold text-ink">
                Trades <span className="font-normal text-muted">{fillList.length || ""}</span>
              </h2>
              <Card className="overflow-hidden">
                {fillList.length === 0 ? (
                  <p className="px-5 py-8 text-center text-[14px] text-muted">No trades yet.</p>
                ) : (
                  <div className="max-h-[360px] overflow-auto">
                    <table className="w-full text-left text-[13.5px] sm:min-w-[560px]">
                      <tbody>
                        {fillList.map((f) => (
                          <tr key={f.id} className="border-b border-line last:border-0">
                            <td className="tnum py-2.5 pl-4 pr-2 text-muted sm:pl-5 sm:pr-3">{new Date(f.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</td>
                            <td className={`px-2 py-2.5 sm:px-3 ${f.side === "buy" ? "text-long" : "text-short"}`}>{f.side === "buy" ? "Buy" : "Sell"}</td>
                            <td className="max-w-[112px] truncate px-2 py-2.5 text-ink sm:max-w-[260px] sm:px-3">{byKey.has(f.instrumentKey) ? instrumentLabel(byKey.get(f.instrumentKey)!).replace(/-PERP$/, "") : f.instrumentKey.split(":").slice(-1)[0]?.slice(0, 18)}</td>
                            <td className="tnum px-2 py-2.5 text-right sm:px-3">{pxOf(byKey.get(f.instrumentKey), f.price)}</td>
                            <td className="hidden px-3 py-2.5 text-muted sm:table-cell">
                              {REASON[f.reason] ?? f.reason.replaceAll("_", " ")}
                              {(() => {
                                const src = f.reason === "entry" ? whyOf(f.ts) : null;
                                return src?.url ? (
                                  <a href={src.url} target="_blank" rel="noopener noreferrer" title={src.text ?? undefined} className="ml-2 font-medium text-ink-2 hover:text-ink">
                                    {sourceLabel(src.url).replace(/^View (the |on )?/, "")} ↗
                                  </a>
                                ) : null;
                              })()}
                            </td>
                            <td className={`tnum whitespace-nowrap py-2.5 pl-3 pr-4 text-right sm:pr-5 ${f.realizedPnlUsd == null ? "text-muted" : f.realizedPnlUsd >= 0 ? "text-long" : "text-short"}`}>
                              {f.realizedPnlUsd == null ? `fee ${fmtUsd(f.feeUsd, 2)}` : fmtUsd(f.realizedPnlUsd, 2)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </section>
              </>
            )}
          </div>

          <section className="min-w-0">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-[15px] font-semibold text-ink">Activity</h2>
              <label className="flex items-center gap-1.5 text-[13px] text-muted">
                <input type="checkbox" checked={showTicks} onChange={(e) => setShowTicks(e.target.checked)} className="accent-[var(--ink)]" /> Show every check
              </label>
            </div>
            <Card className="max-h-[820px] overflow-auto">
              <ol className="divide-y divide-line">
                <AnimatePresence initial={false}>
                  {shown.slice(0, 200).map((e) => {
                    const [label] =
                      (e.data as { by?: string } | undefined)?.by === "owner"
                        ? ["You", "var(--ink)"]
                        : (EVENT[e.type === "intent" && /nothing to close|matched, but/i.test(e.message) ? "noop" : e.type] ?? [e.type, "var(--muted)"]);
                    return (
                      <motion.li key={e.id} initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="px-4 py-3">
                        <div className="flex items-center gap-2 text-[12.5px]">
                          <span className="font-medium text-ink-2">{label}</span>
                          <span className="tnum ml-auto text-faint">{new Date(e.ts).toLocaleTimeString([], { hour12: false })}</span>
                        </div>
                        <p className="mt-1 break-words text-[13.5px] leading-relaxed text-ink">{readable(e.message, d.strategy)}</p>
                        {e.type === "trigger_fired" && <SourceLink source={(e.data as { source?: Evidence } | undefined)?.source} />}
                      </motion.li>
                    );
                  })}
                </AnimatePresence>
              </ol>
              {shown.length === 0 && <p className="px-4 py-8 text-center text-[14px] text-muted">Waiting for the first check…</p>}
            </Card>
          </section>
        </div>

        <p className="text-[12.5px] text-faint">{d.mode === "live" ? "Trades from your own wallet, through Jinx’s trading-only key." : d.alertsOnly ? "Alerts only: nothing is bought or sold." : "Practice: pretend money at real prices, fees included."} Not financial advice.</p>
      </div>
    </>
  );
}

export default function RunPage() {
  return (
    <Suspense>
      <Run />
    </Suspense>
  );
}
