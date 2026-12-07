"use client";
import { useEffect, useState } from "react";
import { api, type AccountLimitsInput } from "@/lib/api";
import { useApi, fmtUsd } from "@/lib/use-api";
import { Card, Btn } from "@/components/app/AppShell";

/**
 * Account limits: one set of guard rails over everything that trades real money, on every venue.
 * Off until set. Jinx checks them before every live trade; a reached limit stops new trades, or with
 * "close everything" also closes what's open. Plus the button that stops it all at once.
 */
const field = "h-10 w-24 rounded-[10px] border border-line-2 bg-card px-3 text-[14px] text-ink outline-none focus:border-ink/40 tnum";
type Draft = Record<"dailyUsd" | "dailyPct" | "totalUsd" | "totalPct" | "tradeUsd" | "lev" | "streakN" | "streakMin", string> & { close: boolean };
const empty: Draft = { dailyUsd: "", dailyPct: "", totalUsd: "", totalPct: "", tradeUsd: "", lev: "", streakN: "", streakMin: "", close: false };
const n = (v: string) => (v.trim() === "" || !(Number(v) > 0) ? null : Number(v));

function Line({ title, sub, children }: { title: string; sub: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="text-[14.5px] font-medium text-ink">{title}</div>
        <div className="mt-0.5 text-[12.5px] leading-relaxed text-muted">{sub}</div>
      </div>
      <div className="flex flex-none flex-wrap items-center gap-2 text-[13px] text-muted">{children}</div>
    </div>
  );
}

export function AccountLimits() {
  const u = useApi(() => api.accountLimits(), [], { pollMs: 30_000 });
  const [d, setD] = useState<Draft>(empty);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const l = u.data?.limits;

  // The form starts from what's saved.
  useEffect(() => {
    if (!l) return;
    const s = (v: number | null | undefined) => (v == null ? "" : String(v));
    setD({ dailyUsd: s(l.dailyLossUsd), dailyPct: s(l.dailyLossPct), totalUsd: s(l.totalLossUsd), totalPct: s(l.totalLossPct), tradeUsd: s(l.maxTradeUsd), lev: s(l.maxLeverage), streakN: s(l.streak?.losses), streakMin: l.streak ? String(Math.round(l.streak.pauseMinutes / 60 * 10) / 10) : "", close: l.onBreach === "close" });
  }, [l?.setAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (k: keyof Draft) => (e: React.ChangeEvent<HTMLInputElement>) => setD({ ...d, [k]: e.target.value.replace(/[^0-9.]/g, "") });
  const run = async (key: string, fn: () => Promise<string>) => {
    setBusy(key);
    setError(null);
    setNote(null);
    try {
      setNote(await fn());
      await u.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const save = () =>
    run("save", async () => {
      const streakN = n(d.streakN), streakH = n(d.streakMin);
      if ((streakN == null) !== (streakH == null)) throw new Error("For the losing-streak pause, set both how many losses and how long to pause.");
      const body: AccountLimitsInput = {
        dailyLossUsd: n(d.dailyUsd),
        dailyLossPct: n(d.dailyPct),
        totalLossUsd: n(d.totalUsd),
        totalLossPct: n(d.totalPct),
        maxTradeUsd: n(d.tradeUsd),
        maxLeverage: n(d.lev),
        streak: streakN != null && streakH != null ? { losses: Math.round(streakN), pauseMinutes: Math.max(5, Math.round(streakH * 60)) } : null,
        onBreach: d.close ? "close" : "block",
      };
      if (Object.entries(body).every(([k, v]) => k === "onBreach" || v == null)) {
        await api.clearAccountLimits();
        return "No limits set.";
      }
      await api.setAccountLimits(body);
      return "Saved. Jinx checks these before every trade with real money.";
    });
  const stop = () =>
    run("stop", async () => {
      setConfirmStop(false);
      const r = await api.stopAll();
      return r.stopped ? `Stopped ${r.stopped} live ${r.stopped === 1 ? "strategy" : "strategies"} and closed what they held.` : "Nothing was running with real money.";
    });

  const x = u.data;
  return (
    <Card className="divide-y divide-line">
      {x?.breached && (
        <div className="bg-[var(--trigger-soft)] px-5 py-3 text-[13px] leading-relaxed text-ink-2">New trades are on hold: {x.breached}.</div>
      )}
      <Line title="Daily loss limit" sub="Losses today (UTC) across every live strategy: closed trades plus what open positions are down.">
        $<input inputMode="decimal" placeholder="—" value={d.dailyUsd} onChange={set("dailyUsd")} className={field} />
        or<input inputMode="decimal" placeholder="—" value={d.dailyPct} onChange={set("dailyPct")} className={field} />%
      </Line>
      <Line title="Total loss limit" sub="Losses from when you set it. Trading stays on hold until you raise or remove it.">
        $<input inputMode="decimal" placeholder="—" value={d.totalUsd} onChange={set("totalUsd")} className={field} />
        or<input inputMode="decimal" placeholder="—" value={d.totalPct} onChange={set("totalPct")} className={field} />%
      </Line>
      <Line title="Most per trade" sub="No single trade puts in more than this.">
        $<input inputMode="decimal" placeholder="—" value={d.tradeUsd} onChange={set("tradeUsd")} className={field} />
      </Line>
      <Line title="Highest leverage" sub="No trade uses more, whatever a strategy asks for.">
        <input inputMode="decimal" placeholder="—" value={d.lev} onChange={set("lev")} className={field} />×
      </Line>
      <Line title="Pause after a losing streak" sub="After this many losing trades in a row, new trades wait.">
        <input inputMode="numeric" placeholder="—" value={d.streakN} onChange={set("streakN")} className={field} />losses, pause<input inputMode="decimal" placeholder="—" value={d.streakMin} onChange={set("streakMin")} className={field} />h
      </Line>
      <div className="px-5 py-4">
        <div className="text-[14.5px] font-medium text-ink">When a loss limit is reached</div>
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          {[
            { k: false, t: "Stop new trades", s: "What's open keeps its own stops and targets." },
            { k: true, t: "Close everything", s: "Jinx closes every position and stops every live strategy." },
          ].map((o) => (
            <label key={String(o.k)} className={`flex cursor-pointer items-start gap-3 rounded-[10px] border px-4 py-3 ${d.close === o.k ? "border-ink/40 bg-paper-2" : "border-line hover:border-line-2"}`}>
              <input type="radio" name="onbreach" checked={d.close === o.k} onChange={() => setD({ ...d, close: o.k })} className="mt-1 accent-current" />
              <span>
                <span className="block text-[14px] font-medium text-ink">{o.t}</span>
                <span className="mt-0.5 block text-[12.5px] text-muted">{o.s}</span>
              </span>
            </label>
          ))}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Btn onClick={() => void save()} disabled={busy != null}>{busy === "save" ? "Saving…" : "Save limits"}</Btn>
          {x && l && (
            <span className="tnum text-[12.5px] text-muted">
              {`Today ${x.todayPnlUsd < 0 ? "−" : "+"}${fmtUsd(Math.abs(x.todayPnlUsd), 2)}`}
              {(l.totalLossUsd != null || l.totalLossPct != null) && ` · since you set them ${x.sinceSetPnlUsd < 0 ? "−" : "+"}${fmtUsd(Math.abs(x.sinceSetPnlUsd), 2)}`}
              {x.losingStreak > 0 && ` · ${x.losingStreak} losing in a row`}
            </span>
          )}
        </div>
        {(note || error) && <p className={`mt-3 text-[13px] ${error ? "text-short" : "text-ink-2"}`}>{error ?? note}</p>}
      </div>
      <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="text-[14.5px] font-medium text-ink">Stop everything</div>
          <div className="mt-0.5 text-[12.5px] leading-relaxed text-muted">Closes every position your live strategies hold and stops them all. Practice runs aren’t touched.</div>
        </div>
        {confirmStop ? (
          <div className="flex gap-2">
            <Btn variant="ghost" onClick={() => setConfirmStop(false)} disabled={busy != null}>Cancel</Btn>
            <Btn onClick={() => void stop()} disabled={busy != null} className="bg-short text-paper hover:bg-short/85">{busy === "stop" ? "Stopping…" : "Yes, close it all"}</Btn>
          </div>
        ) : (
          <Btn variant="ghost" onClick={() => setConfirmStop(true)} disabled={busy != null}>Stop everything</Btn>
        )}
      </div>
    </Card>
  );
}
