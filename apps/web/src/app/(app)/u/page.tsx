"use client";
import Link from "next/link";
import { Suspense, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { api } from "@/lib/api";
import { useApi, fmtPct } from "@/lib/use-api";
import { PageHeader, Card, Empty, Btn } from "@/components/app/AppShell";
import { Avatar, FollowButton, StatsGrid, TradeLine, Verified } from "@/components/app/Social";
import { strategyResult } from "@/components/app/Creators";

function Profile() {
  // <site>/@name arrives here as /u?name=name.
  const path = usePathname() ?? "";
  const fromPath = typeof window !== "undefined" && window.location.pathname.startsWith("/@") ? decodeURIComponent(window.location.pathname.slice(2)) : path.startsWith("/@") ? path.slice(2) : "";
  const name = (useSearchParams().get("name") ?? fromPath).replace(/^@/, "").split("/")[0]!;
  const q = useApi(name ? () => api.profile(name) : null, [name]);
  const [days, setDays] = useState<"d7" | "d30">("d7");
  const [followers, setFollowers] = useState<number | null>(null);
  const pad = "max-w-[920px] px-5 pb-16 pt-6 lg:px-10";
  if (!name) return <div className={pad}><Empty title="No profile picked" sub="Search for someone on the leaderboard." action={<Btn href="/leaderboard">Leaderboard</Btn>} /></div>;
  if (q.error) return <div className={pad}><Empty title={`No one is called @${name}`} sub="Usernames are claimed in Settings. This one is free." action={<Btn href="/leaderboard">Find people</Btn>} /></div>;
  const p = q.data?.profile;
  if (!p) return <div className="px-5 py-10 text-[14px] text-muted lg:px-10">Loading…</div>;
  return (
    <div className="max-w-[920px] space-y-6 px-5 pb-16 pt-6 lg:px-10">
      <Card className="p-6">
        <div className="flex flex-wrap items-start gap-5">
          <Avatar src={p.avatar} name={p.display || p.username} size={76} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-[24px] font-semibold tracking-[-0.02em] text-ink">{p.display || p.username}</h1>
              <Verified x={p.xHandle} />
            </div>
            <div className="text-[14px] text-muted">
              @{p.username}
              {p.xHandle && (
                <>
                  {" · "}
                  <a href={`https://x.com/${p.xHandle}`} target="_blank" rel="noopener noreferrer" className="hover:text-ink">
                    x.com/{p.xHandle}
                  </a>
                </>
              )}
            </div>
            {p.bio && <p className="mt-3 text-[14.5px] leading-relaxed text-ink-2">{p.bio}</p>}
            <div className="tnum mt-3 flex gap-5 text-[13.5px] text-muted">
              <span>
                <b className="font-semibold text-ink">{followers ?? p.followers}</b> followers
              </span>
              <span>
                <b className="font-semibold text-ink">{p.following}</b> following
              </span>
            </div>
          </div>
          <div className="shrink-0">{p.isMe ? <Btn variant="ghost" href="/settings">Edit profile</Btn> : <FollowButton username={p.username} following={p.isFollowing} onChange={(_f, n) => setFollowers(n)} />}</div>
        </div>
      </Card>

      {p.results ? (
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[15px] font-semibold text-ink">Results with real money</h2>
            <div className="flex gap-1">
              {(
                [
                  ["d7", "7 days"],
                  ["d30", "30 days"],
                ] as const
              ).map(([k, l]) => (
                <button key={k} onClick={() => setDays(k)} className={`h-8 rounded-[8px] px-3 text-[13px] ${days === k ? "bg-paper-2 font-medium text-ink" : "text-muted hover:text-ink"}`}>
                  {l}
                </button>
              ))}
            </div>
          </div>
          <Card className="p-5">
            <StatsGrid s={p.results[days]} />
          </Card>
          <Card className="divide-y divide-line px-4">
            {p.results.trades.length ? p.results.trades.map((t, i) => <TradeLine key={i} t={t} />) : <div className="py-4 text-[14px] text-muted">No trades in the last 7 days.</div>}
          </Card>
        </section>
      ) : (
        <Card className="p-5 text-[14px] text-muted">@{p.username} keeps their results private.</Card>
      )}

      <section className="space-y-3">
        <h2 className="text-[15px] font-semibold text-ink">Strategies by @{p.username}</h2>
        {p.strategies.length ? (
          <Card className="divide-y divide-line">
            {p.strategies.map((e) => {
              const r = strategyResult(e.stats);
              return (
                <div key={e.id} className="flex items-center justify-between gap-4 px-4 py-3">
                  <div className="min-w-0">
                    <Link href={`/strategy?id=${encodeURIComponent(e.id)}`} className="block truncate text-[15px] font-medium text-ink hover:underline">
                      {e.strategy.name}
                    </Link>
                    <div className="truncate text-[13px] text-muted">{e.summary ?? e.strategy.thesis}</div>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className={`tnum text-[14px] font-medium ${r == null ? "text-faint" : r > 0 ? "text-long" : "text-short"}`}>{r == null ? "New" : fmtPct(r, 1)}</div>
                    <div className="text-[12px] text-faint">{e.stats?.people ? `${e.stats.people} people run it` : "Not run yet"}</div>
                  </div>
                </div>
              );
            })}
          </Card>
        ) : (
          <Card className="p-5 text-[14px] text-muted">No strategies published under this name yet.</Card>
        )}
      </section>
    </div>
  );
}

export default function ProfilePage() {
  return (
    <>
      <PageHeader title="Profile" />
      <Suspense>
        <Profile />
      </Suspense>
    </>
  );
}
