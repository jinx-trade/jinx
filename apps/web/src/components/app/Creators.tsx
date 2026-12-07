"use client";
import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { api, type Creator, type LibraryEntry, type StrategyStats } from "@/lib/api";
import { fmtPct } from "@/lib/use-api";
import { Btn } from "@/components/app/AppShell";

/** "by @handle", or "by a Jinx creator". Never "by Jinx": Jinx's own strategies show like anyone's. */
export function CreatorLine({ creator, className = "" }: { creator?: Creator | null; className?: string }) {
  if (!creator) return null;
  return (
    <span className={`inline-flex items-center gap-1.5 text-[13px] text-muted ${className}`}>
      by
      {creator.profile ? (
        <a href={`/u?name=${encodeURIComponent(creator.profile.username)}`} className="relative z-10 inline-flex items-center gap-1.5 font-medium text-ink-2 hover:text-ink">
          {creator.profile.avatar && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={creator.profile.avatar} alt="" width={16} height={16} className="rounded-full" />
          )}
          @{creator.profile.username}
        </a>
      ) : creator.handle ? (
        <a href={`https://x.com/${creator.handle}`} target="_blank" rel="noopener noreferrer" className="relative z-10 font-medium text-ink-2 hover:text-ink">
          @{creator.handle}
        </a>
      ) : (
        <span>a Jinx creator</span>
      )}
    </span>
  );
}

/** A strategy's result: pooled real money, else the creator's own shared run, else pooled practice. */
export const strategyResult = (st?: StrategyStats | null) => st?.live.median ?? st?.creator?.returnPct ?? st?.practice.median ?? null;

/** Profitable strategies first (best on top); the rest keep the order they came in. */
export function profitFirst<T extends { stats?: StrategyStats | null }>(list: T[]): T[] {
  const up = list.filter((e) => (strategyResult(e.stats) ?? 0) > 0).sort((a, b) => strategyResult(b.stats)! - strategyResult(a.stats)!);
  return [...up, ...list.filter((e) => !up.includes(e))];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** "38 people · 142 runs · 12 running now", or how new it is. */
export function UseLine({ stats }: { stats?: StrategyStats | null }) {
  if (!stats || !stats.runs) return <span className="text-[13px] text-faint">Not run yet</span>;
  return (
    <span className="tnum whitespace-nowrap text-[13px] text-muted">
      {plural(stats.people, "person", "people")} · {plural(stats.runs, "run")}
      {stats.running > 0 && <span className="text-ink-2"> · {stats.running} running now</span>}
    </span>
  );
}

/**
 * The pooled result: real money first, practice when that's all there is. Never one person's run:
 * the server only gives a median from 3 runs that traded.
 */
export function ResultLine({ stats, align = "right" }: { stats?: StrategyStats | null; align?: "left" | "right" }) {
  const live = stats?.live.median != null ? stats.live : null;
  const practice = !live && stats?.practice.median != null ? stats.practice : null;
  const p = live ?? practice;
  // Until it can be pooled: the creator's own real-money run, which they shared.
  if ((!p || p.median == null) && stats?.creator) {
    const r = stats.creator.returnPct;
    return (
      <span className={`flex flex-col ${align === "right" ? "items-end text-right" : "items-start"}`}>
        <span className={`tnum text-[15px] font-semibold tracking-[-0.01em] ${r > 0 ? "text-long" : r < 0 ? "text-short" : "text-ink"}`}>{fmtPct(r, Math.abs(r) >= 10 ? 1 : 2)}</span>
        <span className="tnum text-[12px] text-faint">the creator’s own run</span>
      </span>
    );
  }
  if (!p || p.median == null) return null;
  return (
    <span className={`flex flex-col ${align === "right" ? "items-end text-right" : "items-start"}`}>
      <span className={`tnum text-[15px] font-semibold tracking-[-0.01em] ${p.median > 0 ? "text-long" : p.median < 0 ? "text-short" : "text-ink"}`}>{fmtPct(p.median, Math.abs(p.median) >= 10 ? 1 : 2)}</span>
      <span className="tnum text-[12px] text-faint">
        median {live ? "with real money" : "in practice"} · {Math.round((p.inProfit ?? 0) * 100)}% of {p.runs} up
      </span>
    </span>
  );
}

/**
 * Publish (or edit) a strategy on /strategies: its name, a one-line description, and the creator's X
 * handle if they want it shown. Saved strategies stay private until this.
 */
export function PublishDialog({
  entry,
  handle,
  open,
  onClose,
  onDone,
  submit: publish,
}: {
  entry: Pick<LibraryEntry, "id" | "strategy" | "summary" | "published" | "showHandle">;
  handle: string | null;
  open: boolean;
  onClose: () => void;
  onDone: (e: LibraryEntry) => void;
  /** How to publish it (default: the saved strategy itself). */
  submit?: (o: { name: string; summary?: string; showHandle: boolean }) => Promise<LibraryEntry>;
}) {
  const [name, setName] = useState(entry.strategy.name);
  const [summary, setSummary] = useState(entry.summary ?? "");
  const [showHandle, setShowHandle] = useState(entry.published ? Boolean(entry.showHandle) : Boolean(handle));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setName(entry.strategy.name);
    setSummary(entry.summary ?? "");
    setShowHandle(entry.published ? Boolean(entry.showHandle) : Boolean(handle));
    setError(null);
    // Only when it opens (or for another strategy): not on every refresh of the page behind it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, entry.id, handle]);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const o = { name: name.trim(), summary: summary.trim() || undefined, showHandle: Boolean(handle) && showHandle };
      onDone(await (publish ? publish(o) : api.publishStrategy(entry.id, o)));
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const field = "w-full rounded-[10px] border border-line-2 bg-card px-3.5 text-[14.5px] text-ink outline-none placeholder:text-faint focus:border-ink/40";
  return (
    <AnimatePresence>
      {open && (
        <motion.div className="fixed inset-0 z-50 grid place-items-center bg-black/60 px-4 backdrop-blur-[2px]" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose}>
          <motion.div role="dialog" aria-label="Publish strategy" className="w-full max-w-[520px] rounded-[16px] border border-line bg-card p-6 shadow-2xl" initial={{ y: 16, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 8, opacity: 0 }} onClick={(e) => e.stopPropagation()}>
            <div className="text-[17px] font-semibold tracking-[-0.015em] text-ink">{entry.published ? "Edit what people see" : "Publish this strategy"}</div>
            <p className="mt-1.5 text-[13.5px] leading-relaxed text-muted">
              It shows up on Strategies for anyone to run. Your wallet and amounts stay private.
            </p>
            <label className="mt-5 block text-[13px] font-medium text-ink-2">Name</label>
            <input value={name} onChange={(e) => setName(e.target.value.slice(0, 80))} className={`${field} mt-1.5 h-10`} />
            <label className="mt-4 block text-[13px] font-medium text-ink-2">
              In one line, what it does <span className="font-normal text-faint">(optional)</span>
            </label>
            <textarea value={summary} onChange={(e) => setSummary(e.target.value.slice(0, 160))} rows={2} placeholder={entry.strategy.thesis.slice(0, 120)} className={`${field} mt-1.5 resize-none py-2.5 leading-relaxed`} />
            <div className="mt-1 text-right text-[12px] text-faint tnum">{summary.length}/160</div>
            {handle ? (
              <button onClick={() => setShowHandle(!showHandle)} role="switch" aria-checked={showHandle} className="mt-2 flex w-full items-center justify-between gap-4 rounded-[10px] border border-line px-3.5 py-3 text-left">
                <span>
                  <span className="block text-[14px] font-medium text-ink">Show it as yours, @{handle}</span>
                  <span className="mt-0.5 block text-[12.5px] text-muted">People can find you on X from it. Off: it shows as by a Jinx creator.</span>
                </span>
                <span className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${showHandle ? "bg-long" : "bg-line-2"}`}>
                  <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-[left] ${showHandle ? "left-[18px]" : "left-0.5"}`} />
                </span>
              </button>
            ) : (
              <p className="mt-2 text-[12.5px] leading-relaxed text-muted">It shows as by a Jinx creator. Connect X in Settings to show it as yours.</p>
            )}
            {error && <p className="mt-3 text-[13px] text-short">{error}</p>}
            <div className="mt-6 flex justify-end gap-2">
              <Btn variant="quiet" onClick={onClose}>
                Cancel
              </Btn>
              <Btn onClick={submit} disabled={busy || name.trim().length < 3}>
                {busy ? "Publishing…" : entry.published ? "Save" : "Publish"}
              </Btn>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
