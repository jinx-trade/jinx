"use client";
import type { EngineEvent, Fill } from "@jinx/engine";
import type { Snapshot } from "@/lib/api";
import { describeStrategy, explainRun } from "@/lib/strategy-view";
import { ago } from "@/lib/use-api";
import { Card } from "@/components/app/AppShell";
import { instrumentLabel } from "@jinx/strategy";

/**
 * "What's happening and why", at the top of a run, in plain words: what it's waiting for, what it
 * holds and where it sells, and anything stuck (a close that won't go through, data it can't read,
 * a limit that stopped buying). A position nobody will buy can be written off at $0 from here.
 */

const RECENT = 20 * 60_000;

type Line = { tone: "warn" | "bad" | "ok" | "info"; text: string; action?: React.ReactNode };

const ink = { warn: "text-ink", bad: "text-short", ok: "text-ink-2", info: "text-ink-2" } as const;

function nameOfPosition(p: Snapshot["positions"][number]) {
  return instrumentLabel(p.instrument);
}

function shortWhy(msg: string): string {
  const m = msg.replace(/^Could not close [^:]+: /, "");
  if (/6001|0x1771|slippage/i.test(m)) return "the price moved faster than the order could fill";
  if (/insufficient|not enough|balance/i.test(m)) return "the wallet doesn’t have enough to pay for it";
  return m.length > 140 ? `${m.slice(0, 140)}…` : m;
}

export function WhatsHappening({ s, events, fills = [], canAct, onChange }: { s: Snapshot; events: EngineEvent[]; fills?: Fill[]; canAct: boolean; onChange: () => void }) {
  const d = s.deployment;
  const now = Date.now();
  const recent = events.filter((e) => now - e.ts < RECENT);
  const lines: Line[] = [];

  // 1. Sells that aren't going through, per position still held.
  const open = new Map(s.positions.map((p) => [p.id, p]));
  const failing = new Map<string, { count: number; last: EngineEvent }>();
  for (const e of recent) {
    const pid = (e.data as { positionId?: string } | undefined)?.positionId;
    if (e.type !== "error" || !pid || !open.has(pid) || !/^Could not close/.test(e.message)) continue;
    const f = failing.get(pid);
    failing.set(pid, { count: (f?.count ?? 0) + 1, last: f && f.last.ts > e.ts ? f.last : e });
  }
  for (const [pid, f] of failing) {
    const p = open.get(pid)!;
    const name = nameOfPosition(p);
    lines.push({
      tone: "bad",
      text: `Closing ${name}: ${f.count > 1 ? `${f.count} tries so far, ` : ""}${shortWhy(f.last.message)}. Jinx tries again on every check, with more room each time.`,
    });
  }

  // 2. Data it can't read, and limits that stopped buying.
  const seen = new Set<string>();
  for (const e of recent) {
    const data = e.data as { signalId?: string; reasons?: string[]; retry?: boolean } | undefined;
    if (e.type === "warning" && data?.signalId) {
      const m = e.message.replace(/^Signal "[^"]+" failed: /, "");
      if (/timed out/i.test(m) || seen.has(m)) continue;
      seen.add(m);
      lines.push({ tone: "warn", text: m });
    }
    if (e.type === "rejected" && /limit|exposure|max /i.test(e.message) && !seen.has("limit")) {
      seen.add("limit");
      lines.push({ tone: "warn", text: `Not opening new trades right now: ${e.message.replace(/^Didn’t [^:]+: /, "")}` });
    }
  }

  // 3. What it holds and where it sells.
  for (const p of s.positions) {
    if (failing.has(p.id) || p.markPrice === 0) continue;
    const e = p.exits;
    const stop = e.stopLoss && "positionPct" in e.stopLoss ? `stop at −${e.stopLoss.positionPct}%` : e.stopLoss ? "a stop" : null;
    const target = e.takeProfits?.length ? "targets set" : e.takeProfit && "positionPct" in e.takeProfit ? `target at +${e.takeProfit.positionPct}%` : e.takeProfit ? "a target" : null;
    const trail = e.trailingStopPct != null ? `trailing ${e.trailingStopPct}%` : null;
    const exits = [stop, target, trail].filter(Boolean).join(", ");
    const pnl = p.unrealizedPnlPct;
    lines.push({ tone: "info", text: `Holding ${nameOfPosition(p)} · ${pnl >= 0 ? "+" : "−"}${Math.abs(pnl).toFixed(1)}%${exits ? ` · ${exits}` : " · no exit set: it’s held until you sell"}` });
  }

  // 4. What each rule is waiting for, condition by condition (below), and the leaders it copies.
  const waits = d.status === "running" && s.lastTickAt ? explainRun(d.strategy, s, fills, now) : [];
  if (d.status === "running") {
    const rules = describeStrategy(d.strategy).rules;
    for (const a of d.strategy.actions) {
      if (a.type !== "copy") continue;
      const last = events.find((e) => e.type === "trigger_fired" && (e.data as { copy?: string } | undefined)?.copy === a.id);
      const r = rules.find((x) => x.id === a.id);
      lines.push({ tone: "info", text: `Watching: ${r?.when[0] ?? "the trades it follows"}${last ? ` · last one ${ago(last.ts)}: ${last.message.slice(0, 90)}` : " · nothing new yet"}` });
    }
  }

  const state =
    d.status === "running"
      ? "Running"
      : d.status === "paused"
        ? "Paused: it keeps what it holds and opens nothing new"
        : d.status === "killed"
          ? "Stopped with the kill switch"
          : "Stopped";
  const problems = lines.some((l) => l.tone === "bad" || l.tone === "warn") || waits.some((w) => w.attention);
  const traded = fills.length > 0;

  return (
    <Card className={`p-4 ${problems ? "border-[var(--trigger)]/40" : ""}`}>
      <div className="flex items-center justify-between gap-3">
        <div className="folio">What’s happening</div>
        <div className="text-[13px] text-muted">{state}</div>
      </div>
      <div className="mt-2 divide-y divide-line">
        {(lines.length || waits.length ? lines : [{ tone: "ok" as const, text: d.status === "running" ? "All good: nothing held yet, and nothing it’s waiting on is unclear." : "Nothing open." }]).map((l, i) => (
          <div key={i} className="flex items-start justify-between gap-3 py-2.5">
            <span className={`min-w-0 text-[14px] leading-relaxed ${ink[l.tone]}`}>{l.text}</span>
            {l.action && (canAct || d.status === "killed" || d.status === "stopped") && <div className="shrink-0">{l.action}</div>}
          </div>
        ))}
      </div>
      {waits.length > 0 && (
        <div className={lines.length ? "mt-1 border-t border-line pt-3" : "mt-1"}>
          <div className="text-[13px] font-medium text-ink-2">{traded ? "What each rule is waiting for" : "Why it hasn’t traded yet"}</div>
          <div className="mt-2 space-y-3">
            {waits.map((w) => (
              <div key={w.id} className="rounded-[10px] bg-paper-2/60 px-3.5 py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <span className="min-w-0 text-[13.5px] text-ink">
                    <span className="text-faint">{w.name}</span>
                    {w.then && <span className="text-ink-2"> · {w.then}</span>}
                  </span>
                  <span className={`text-[13px] ${w.attention ? "text-ink" : "text-muted"}`}>{w.status}</span>
                </div>
                {w.lines.length > 0 && (
                  <ul className="mt-2 space-y-1.5">
                    {w.lines.map((l, i) => (
                      <li key={i} className="grid grid-cols-[18px_minmax(0,1fr)] gap-x-1.5 text-[13.5px] leading-snug sm:grid-cols-[18px_minmax(0,1fr)_auto] sm:gap-x-3">
                        <span aria-label={l.state === "met" ? "met" : l.state === "unknown" ? "no data" : "not yet"} className={l.state === "met" ? "text-long" : l.state === "unknown" ? "text-[var(--trigger)]" : "text-faint"}>
                          {l.state === "met" ? "✓" : l.state === "unknown" ? "?" : "–"}
                        </span>
                        <span className={l.state === "met" ? "text-ink-2" : "text-ink"}>{l.text}</span>
                        {l.reading && <span className="col-start-2 tabular-nums text-muted sm:col-start-auto sm:text-right">{l.reading}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
