"use client";
import Link from "next/link";
import { useState } from "react";
import { api } from "@/lib/api";
import { useApi, fmtPct, ago } from "@/lib/use-api";
import { PageHeader, Card, Empty, Btn } from "@/components/app/AppShell";
import { Sparkline } from "@/components/ui/Sparkline";
import { trendColor } from "@/components/app/RunCard";
import { AssetStack } from "@/components/ui/AssetIcon";
import { strategyIcons } from "@/lib/assets";
import { CreatorLine, profitFirst } from "@/components/app/Creators";
import { FollowingFeed, TraderBoard, UserSearch } from "@/components/app/Social";

type Tab = "traders" | "following" | "strategies" | "runs";
const tone = (v: number | null | undefined) => (v == null ? "text-faint" : v > 0 ? "text-long" : v < 0 ? "text-short" : "text-muted");
const pct = (v: number) => fmtPct(v, Math.abs(v) >= 10 ? 1 : 2);

export default function LeaderboardPage() {
  const { data, loading, error } = useApi(() => api.leaderboard(), [], { pollMs: 30_000 });
  const [tab, setTab] = useState<Tab>("traders");
  const [by, setBy] = useState<"used" | "results">("results");
  // Best results: up with real money (pooled, else the creator's own run), then up in practice, then down; none last.
  const res = (e: NonNullable<typeof data>["strategies"][number]) => {
    const real = e.stats?.live.median ?? e.stats?.creator?.returnPct ?? null, prac = e.stats?.practice.median ?? null;
    if (real != null && real > 0) return 2e6 + real;
    if (prac != null && prac > 0) return 1e6 + prac;
    if (real != null) return real;
    return prac != null ? prac - 1e3 : -1e9;
  };
  // Either way, the profitable ones come first.
  const strategies = profitFirst(
    (data?.strategies ?? [])
      .filter((e) => (e.stats?.runs ?? 0) >= 1)
      .sort((a, b) => (by === "results" ? res(b) - res(a) : 0) || (b.stats?.people ?? 0) - (a.stats?.people ?? 0) || (b.stats?.runs ?? 0) - (a.stats?.runs ?? 0)),
  );
  const rows = data?.rows ?? [];
  return (
    <>
      <PageHeader
        title="Leaderboard"
        sub={
          tab === "traders"
            ? "People who made a profile and chose to show their results with real money."
            : tab === "following"
              ? "Trades and new strategies from the people you follow."
              : tab === "strategies"
            ? "Strategies by how they do with real money: the median return across everyone who runs them once at least 3 runs have traded, until then the creator’s own shared run."
            : "Single runs with real money whose owners chose to share them. You see the return in percent, never amounts or wallets."
        }
      />
      <div className="space-y-5 px-5 pb-16 pt-6 lg:px-10">
        <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-[10px] bg-paper-2 p-0.5" role="tablist" aria-label="Leaderboard">
          {(
            [
              ["traders", "Traders"],
              ["following", "Following"],
              ["strategies", "Strategies"],
              ["runs", "Runs"],
            ] as const
          ).map(([t, label]) => (
            <button
              key={t}
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className={`h-8 rounded-[8px] px-3.5 text-[13.5px] transition-colors ${tab === t ? "bg-[var(--raised)] font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.08)]" : "text-ink-2 hover:text-ink"}`}
            >
              {label}
            </button>
          ))}
        </div>
        {tab === "strategies" && (
          <div className="flex gap-1 text-[13px]" role="tablist" aria-label="Order">
            {(
              [
                ["results", "Best results"],
                ["used", "Most used"],
              ] as const
            ).map(([k, label]) => (
              <button key={k} role="tab" aria-selected={by === k} onClick={() => setBy(k)} className={`h-8 rounded-[8px] px-3 transition-colors ${by === k ? "bg-paper-2 font-medium text-ink" : "text-muted hover:text-ink"}`}>
                {label}
              </button>
            ))}
          </div>
        )}
        <UserSearch />
        </div>
        {tab === "traders" ? (
          <TraderBoard />
        ) : tab === "following" ? (
          <FollowingFeed />
        ) : error && !data ? (
          <Empty title="The leaderboard is unavailable" sub="Can’t reach the Jinx server. Try again in a moment." />
        ) : loading && !data ? (
          <div className="h-64 animate-pulse rounded-[12px] bg-paper-2" />
        ) : tab === "strategies" ? (
          !strategies.length ? (
            <Empty title="No strategies run yet" sub="Publish one under Strategies and it shows up here once people run it." action={<Btn href="/strategies">Browse strategies</Btn>} />
          ) : (
            <Card className="overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[14px] sm:min-w-[760px]">
                  <thead className="text-[12.5px] text-muted">
                    <tr className="border-b border-line">
                      <th className="hidden w-12 px-5 py-2.5 font-normal sm:table-cell">#</th>
                      <th className="py-2.5 pl-4 pr-3 font-normal sm:pl-3">Strategy</th>
                      <th className="px-3 py-2.5 text-right font-normal">Real money</th>
                      <th className="hidden px-3 py-2.5 text-right font-normal md:table-cell">Practice</th>
                      <th className="hidden px-3 py-2.5 text-right font-normal sm:table-cell">People</th>
                      <th className="hidden px-3 py-2.5 text-right font-normal sm:table-cell">Runs</th>
                      <th className="py-2.5 pl-2 pr-4 sm:px-5" />
                    </tr>
                  </thead>
                  <tbody>
                    {strategies.map((e, i) => {
                      const live = e.stats?.live, prac = e.stats?.practice, own = live?.median == null ? e.stats?.creator : null;
                      return (
                        <tr key={e.id} className="relative border-b border-line transition-colors last:border-0 hover:bg-paper-2/40">
                          <td className="tnum hidden px-5 py-3.5 text-muted sm:table-cell">{i + 1}</td>
                          <td className="py-3.5 pl-4 pr-3 sm:pl-3">
                            <div className="flex items-center gap-3">
                              <AssetStack items={strategyIcons(e.strategy)} size={26} max={2} />
                              <div className="min-w-0">
                                <Link href={`/strategy?id=${encodeURIComponent(e.id)}`} className="font-medium text-ink hover:underline">
                                  {e.strategy.name}
                                </Link>
                                <div className="mt-0.5">
                                  <CreatorLine creator={e.creator} className="text-[12.5px]" />
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3 py-3.5 text-right">
                            <div className={`tnum font-medium ${tone(live?.median ?? own?.returnPct)}`}>{live?.median != null ? pct(live.median) : own ? pct(own.returnPct) : "—"}</div>
                            <div className="tnum text-[12px] text-faint">{live?.median != null ? `${Math.round((live.inProfit ?? 0) * 100)}% of ${live.runs} up` : own ? "creator’s own run" : live?.runs ? `${live.runs} so far` : "none yet"}</div>
                          </td>
                          <td className="hidden whitespace-nowrap px-3 py-3.5 text-right md:table-cell">
                            <div className={`tnum ${tone(prac?.median)}`}>{prac?.median != null ? pct(prac.median) : "—"}</div>
                            <div className="tnum text-[12px] text-faint">{prac?.median != null ? `${prac.runs} runs` : prac?.runs ? `${prac.runs} so far` : ""}</div>
                          </td>
                          <td className="tnum hidden px-3 py-3.5 text-right text-ink-2 sm:table-cell">{e.stats?.people ?? 0}</td>
                          <td className="tnum hidden px-3 py-3.5 text-right text-ink-2 sm:table-cell">{e.stats?.runs ?? 0}</td>
                          <td className="py-3.5 pl-2 pr-4 text-right sm:px-5">
                            <Link href={`/strategy?id=${encodeURIComponent(e.id)}`} className="whitespace-nowrap text-[13.5px] font-medium text-ink hover:underline">
                              Run it →
                            </Link>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          )
        ) : !rows.length ? (
          <Empty title="No shared runs yet" sub="Running a strategy with real money? Share its return from the run’s page and it shows up here." action={<Btn href="/new">New strategy</Btn>} />
        ) : (
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[14px] sm:min-w-[760px]">
                <thead className="text-[12.5px] text-muted">
                  <tr className="border-b border-line">
                    <th className="hidden w-12 px-5 py-2.5 font-normal sm:table-cell">#</th>
                    <th className="py-2.5 pl-4 pr-3 font-normal sm:pl-3">Run</th>
                    <th className="px-3 py-2.5 text-right font-normal">Return</th>
                    <th className="hidden px-3 py-2.5 text-right font-normal sm:table-cell">Trades</th>
                    <th className="hidden px-3 py-2.5 text-right font-normal md:table-cell">Trend</th>
                    <th className="hidden px-3 py-2.5 text-right font-normal sm:table-cell">Running</th>
                    <th className="py-2.5 pl-2 pr-4 sm:px-5" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={r.deploymentId} className="border-b border-line transition-colors last:border-0 hover:bg-paper-2/40">
                      <td className="tnum hidden px-5 py-3.5 text-muted sm:table-cell">{i + 1}</td>
                      <td className="py-3.5 pl-4 pr-3 sm:pl-3">
                        <div className="flex items-center gap-3">
                          {r.strategy && <AssetStack items={strategyIcons(r.strategy)} size={26} max={2} />}
                          <div className="min-w-0">
                            <div className="font-medium text-ink">{r.name}</div>
                            <div className="mt-0.5 text-[12.5px] text-muted">
                              {r.status !== "running" ? (r.status === "paused" ? "Paused" : "Ended") : "Running"}
                              {r.source && (
                                <>
                                  {" · from "}
                                  <Link href={`/strategy?id=${encodeURIComponent(r.source.id)}`} className="text-ink-2 hover:text-ink hover:underline">
                                    {r.source.name}
                                  </Link>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className={`tnum whitespace-nowrap px-3 py-3.5 text-right font-medium ${tone(r.returnPct)}`}>{pct(r.returnPct)}</td>
                      <td className="tnum hidden whitespace-nowrap px-3 py-3.5 text-right text-[13px] text-ink-2 sm:table-cell">
                        {r.trades ?? 0}
                        {r.closed ? <span className="text-faint"> · {r.won} of {r.closed} won</span> : null}
                      </td>
                      <td className="hidden px-3 py-3.5 md:table-cell">
                        <div className="flex justify-end">{r.returnCurve.length > 1 && <Sparkline data={r.returnCurve.map((p) => p[1])} width={96} height={26} strokeWidth={1.4} color={trendColor(r.returnPct)} />}</div>
                      </td>
                      <td className="hidden whitespace-nowrap px-3 py-3.5 text-right text-[13px] text-muted sm:table-cell">{ago(r.since).replace(" ago", "")}</td>
                      <td className="py-3.5 pl-2 pr-4 text-right sm:px-5">
                        {r.strategy && (
                          <Link href={r.source ? `/strategy?id=${encodeURIComponent(r.source.id)}` : `/new?from=${encodeURIComponent(`shared:${r.deploymentId}`)}`} className="whitespace-nowrap text-[13.5px] font-medium text-ink hover:underline">
                            Run it →
                          </Link>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}
      </div>
    </>
  );
}
