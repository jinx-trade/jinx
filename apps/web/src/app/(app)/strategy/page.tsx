"use client";
import { Suspense, useState } from "react";
import { brand } from "@/config/brand";
import { useTitle } from "@/lib/use-title";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { api } from "@/lib/api";
import { useRequireAuth } from "@/lib/auth";
import { useApi } from "@/lib/use-api";
import { PageHeader, Card, Btn, Empty } from "@/components/app/AppShell";
import { StrategyCanvas } from "@/components/app/StrategyCanvas";
import { StrategyRules } from "@/components/app/StrategyRules";
import { DeployPanel } from "@/components/app/DeployPanel";
import { BacktestPanel } from "@/components/app/BacktestPanel";
import { CreatorLine, PublishDialog } from "@/components/app/Creators";
import { fmtPct } from "@/lib/use-api";
import { cardLine, summaryOf } from "@/lib/strategy-view";
import type { LibraryEntry, Pooled } from "@/lib/api";

function StrategyView() {
  const id = useSearchParams().get("id") ?? "";
  const router = useRouter();
  const { data: e, error, refresh } = useApi(id ? () => api.strategy(id) : null, [id]);
  const [publishing, setPublishing] = useState(false);
  const [view, setView] = useState<"rules" | "graph" | "json">("rules");
  const requireAuth = useRequireAuth();
  const [copied, setCopied] = useState(false);
  useTitle(e?.strategy.name);
  if (!id) return <div className="p-10"><Empty title="No strategy selected" action={<Btn href="/strategies">Browse strategies</Btn>} /></div>;
  if (!e)
    return (
      <div className="p-10">
        {error ? <Empty title="Strategy not found" sub="It may have been removed." action={<Btn href="/strategies">Browse strategies</Btn>} /> : <div className="h-72 animate-pulse rounded-[12px] bg-paper-2" />}
      </div>
    );
  const s = e.strategy;
  return (
    <>
      <PageHeader
        back={{ href: "/strategies", label: "Strategies" }}
        title={s.name}
        sub={
          <>
            {summaryOf(e) || cardLine(s)}
            <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
              <CreatorLine creator={e.creator} />
              {e.mine && <span className="text-[13px] text-muted">{e.published ? "Published" : "Private: only people with the link can open it"}</span>}
            </span>
          </>
        }
        actions={
          <>
            {e.mine && (
              <>
                {e.published && (
                  <Btn
                    variant="quiet"
                    onClick={async () => {
                      await api.unpublishStrategy(e.id);
                      await refresh();
                    }}
                  >
                    Unpublish
                  </Btn>
                )}
                <Btn variant="ghost" onClick={() => setPublishing(true)}>
                  {e.published ? "Edit listing" : "Publish"}
                </Btn>
              </>
            )}
            {/* The share link (/s/<id>) shows this strategy's own title and card when posted. */}
            <Btn
              variant="quiet"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(`${window.location.origin}/s/${encodeURIComponent(e.id)}`);
                } catch {}
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? "Link copied" : "Copy link"}
            </Btn>
            <Btn
              variant="quiet"
              href={`https://x.com/intent/post?text=${encodeURIComponent(`${s.name}, a strategy on Jinx`)}&url=${encodeURIComponent(`${brand.url}/s/${e.id}`)}`}
            >
              Post on X
            </Btn>

            <Btn variant="ghost" href={`/new?from=${encodeURIComponent(e.id)}`}>
              Edit a copy
            </Btn>
          </>
        }
      />
      {e.mine && <PublishDialog entry={e} handle={e.myHandle ?? null} open={publishing} onClose={() => setPublishing(false)} onDone={() => void refresh()} />}
      <div className="grid gap-8 px-5 pb-16 pt-6 lg:px-10 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-6">
          <UseStrip e={e} />
          <div role="tablist" aria-label="View" className="flex gap-5 border-b border-line text-[14px]">
            {(
              [
                ["rules", "Rules"],
                ["graph", "Diagram"],
              ] as const
            ).map(([t, l]) => (
              <button
                key={t}
                role="tab"
                aria-selected={view === t}
                onClick={() => setView(t)}
                className={`-mb-px border-b-2 pb-2.5 transition-colors ${view === t ? "border-ink font-medium text-ink" : "border-transparent text-muted hover:text-ink"}`}
              >
                {l}
              </button>
            ))}
            <button
              onClick={() => setView(view === "json" ? "rules" : "json")}
              className={`-mb-px ml-auto border-b-2 pb-2.5 text-[13px] transition-colors ${view === "json" ? "border-ink text-ink" : "border-transparent text-muted hover:text-ink"}`}
            >
              {view === "json" ? "Close JSON" : "View JSON"}
            </button>
          </div>
          {view === "rules" ? (
            <StrategyRules strategy={s} />
          ) : view === "graph" ? (
            <StrategyCanvas strategy={s} />
          ) : (
            <pre className="max-h-[640px] overflow-auto rounded-[12px] border border-line bg-card p-4 font-mono text-[12.5px] leading-relaxed text-ink">{JSON.stringify(s, null, 2)}</pre>
          )}
          <BacktestPanel strategy={s} strategyId={e.id} />
        </div>
        <div className="order-first space-y-4 xl:order-none">
          <DeployPanel strategyId={e.id} strategy={e.strategy} source={e.id} />
          <Card className="p-5">
            <div className="text-[15px] font-semibold tracking-[-0.015em] text-ink">About</div>
            <dl className="mt-3 space-y-2 text-[13.5px]">
              {e.forks > 0 && (
                <div className="flex justify-between gap-4">
                  <dt className="text-muted">Copies</dt>
                  <dd className="tnum text-ink">{e.forks}</dd>
                </div>
              )}
              {e.forkedFrom && (
                <div className="flex justify-between gap-4">
                  <dt className="text-muted">Based on</dt>
                  <dd className="truncate">
                    <Link href={`/strategy?id=${encodeURIComponent(e.forkedFrom)}`} className="text-ink underline decoration-line-2 underline-offset-4 hover:decoration-ink">
                      {e.forkedFrom}
                    </Link>
                  </dd>
                </div>
              )}
              {s.tags.length > 0 && (
                <div className="flex justify-between gap-4">
                  <dt className="text-muted">Topics</dt>
                  <dd className="text-right capitalize text-ink">{s.tags.join(", ")}</dd>
                </div>
              )}
            </dl>
          </Card>
        </div>
      </div>
    </>
  );
}

/** How it's used and how it's done, pooled across everyone who ran it (never one person's run). */
function UseStrip({ e }: { e: LibraryEntry }) {
  const st = e.stats;
  const own = st?.live.median == null ? st?.creator : null;
  const result = (label: string, p: Pooled | undefined, creator?: { returnPct: number } | null) => (
    <div className="min-w-0">
      <div className="text-[13px] text-muted">{label}</div>
      {p?.median == null && creator ? (
        <>
          <div className={`tnum mt-1 text-[22px] font-medium tracking-[-0.02em] ${creator.returnPct > 0 ? "text-long" : creator.returnPct < 0 ? "text-short" : "text-ink"}`}>{fmtPct(creator.returnPct, Math.abs(creator.returnPct) >= 10 ? 1 : 2)}</div>
          <div className="mt-0.5 text-[12.5px] text-faint">the creator’s own run</div>
        </>
      ) : p?.median != null ? (
        <>
          <div className={`tnum mt-1 text-[22px] font-medium tracking-[-0.02em] ${p.median > 0 ? "text-long" : p.median < 0 ? "text-short" : "text-ink"}`}>{fmtPct(p.median, Math.abs(p.median) >= 10 ? 1 : 2)}</div>
          <div className="tnum mt-0.5 text-[12.5px] text-faint">median · {Math.round((p.inProfit ?? 0) * 100)}% of {p.runs} runs up</div>
        </>
      ) : (
        <>
          <div className="mt-1 text-[22px] font-medium tracking-[-0.02em] text-faint">—</div>
          <div className="mt-0.5 text-[12.5px] text-faint">{p?.runs ? `${p.runs} so far; shown from 3 runs` : "none yet"}</div>
        </>
      )}
    </div>
  );
  return (
    <Card className="grid grid-cols-2 gap-5 p-5 sm:grid-cols-4">
      <div className="min-w-0">
        <div className="text-[13px] text-muted">People</div>
        <div className="tnum mt-1 text-[22px] font-medium tracking-[-0.02em] text-ink">{(st?.people ?? 0).toLocaleString("en-US")}</div>
        <div className="tnum mt-0.5 text-[12.5px] text-faint">{st?.running ? `${st.running} running now` : "none running now"}</div>
      </div>
      <div className="min-w-0">
        <div className="text-[13px] text-muted">Runs</div>
        <div className="tnum mt-1 text-[22px] font-medium tracking-[-0.02em] text-ink">{(st?.runs ?? 0).toLocaleString("en-US")}</div>
        <div className="tnum mt-0.5 text-[12.5px] text-faint">{st?.runs7d ? `${st.runs7d} this week` : "none this week"}</div>
      </div>
      {result("With real money", st?.live, own)}
      {result("In practice", st?.practice)}
    </Card>
  );
}

export default function StrategyPage() {
  return (
    <Suspense>
      <StrategyView />
    </Suspense>
  );
}
