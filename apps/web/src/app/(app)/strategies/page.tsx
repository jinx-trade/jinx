"use client";
import Link from "next/link";
import { useMemo, useState } from "react";
import { AssetStack } from "@/components/ui/AssetIcon";
import { strategyIcons } from "@/lib/assets";
import { api, type LibraryEntry } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useApi } from "@/lib/use-api";
import { describeStrategy, summaryOf, thesisRepeatsName } from "@/lib/strategy-view";
import { PageHeader, Btn, Empty, Card } from "@/components/app/AppShell";
import { CreatorLine, profitFirst, PublishDialog, ResultLine, UseLine } from "@/components/app/Creators";

/** The filters: what a strategy trades, read from its own rules (not its free-form tags). */
const KINDS = [
  { id: "perps", label: "Perps" },
  { id: "predictions", label: "Predictions" },
] as const;
type Kind = (typeof KINDS)[number]["id"];
const kindsOf = (e: LibraryEntry): Kind[] => {
  const out = new Set<Kind>();
  for (const a of e.strategy.actions) {
    if (a.type !== "open") continue;
    if (a.instrument.kind === "perp") out.add("perps");
    if (a.instrument.kind === "outcome") out.add("predictions");
  }
  return [...out];
};

type Sort = "trending" | "runs" | "results" | "new";
const SORTS: [Sort | "yours", string][] = [
  ["trending", "Trending"],
  ["runs", "Most used"],
  ["results", "Best results"],
  ["new", "New"],
  ["yours", "Yours"],
];

/** The first rule in plain words: "When BTC drops 5% → Long BTC 3×". */
function RuleLine({ e }: { e: LibraryEntry }) {
  const first = useMemo(() => describeStrategy(e.strategy).rules[0], [e.strategy]);
  if (!first) return null;
  return (
    <p className="line-clamp-1 text-[13px] text-ink-2">
      {first.when.length === 1 && first.when[0] === "Right away" ? (
        <span className="text-muted">Right away</span>
      ) : (
        <>
          <span className="text-muted">When </span>
          {first.when.join(first.match === "any" ? " or " : " and ")}
        </>
      )}
      {first.then[0] && (
        <>
          <span className="text-muted"> → </span>
          {first.then[0].text.split(";")[0]}
        </>
      )}
    </p>
  );
}

function StrategyCard({ e, rank }: { e: LibraryEntry; rank?: number }) {
  const blurb = (summaryOf(e) || (!thesisRepeatsName(e.strategy) ? e.strategy.thesis : "")).replace(/^\s*[a-z]/, (c) => c.toUpperCase());
  return (
    <li className="group relative flex flex-col rounded-[14px] border border-line bg-card p-5 transition-colors hover:border-line-2">
      <div className="flex items-start gap-3">
        <AssetStack items={strategyIcons(e.strategy)} size={28} max={3} />
        <div className="min-w-0 flex-1">
          <Link href={`/strategy?id=${encodeURIComponent(e.id)}`} className="block truncate text-[16px] font-medium tracking-[-0.01em] text-ink after:absolute after:inset-0">
            {e.strategy.name}
          </Link>
          <CreatorLine creator={e.creator} className="mt-0.5" />
        </div>
        {rank != null && rank < 3 && <span className="tnum text-[12px] font-medium text-faint">#{rank + 1}</span>}
      </div>
      {blurb && <p className="mt-3 line-clamp-2 text-[14px] leading-relaxed text-ink-2">{blurb}</p>}
      <div className="mt-3">
        <RuleLine e={e} />
      </div>
      <div className="flex-1" />
      <div className="mt-4 flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-t border-line pt-3.5">
        <UseLine stats={e.stats} />
        <ResultLine stats={e.stats} />
      </div>
    </li>
  );
}

/** The signed-in person's own strategies: published or private, with publish controls. */
function Yours() {
  const mine = useApi(() => api.myStrategies(), []);
  const handle = null;
  const [editing, setEditing] = useState<LibraryEntry | null>(null);
  const list = mine.data?.strategies ?? [];
  const unpublish = async (id: string) => {
    await api.unpublishStrategy(id);
    await mine.refresh();
  };
  if (mine.loading && !mine.data) return <div className="h-64 animate-pulse rounded-[12px] bg-paper-2" />;
  return (
    <div className="space-y-4">
      <Card className="grid gap-5 p-5 sm:grid-cols-2">
        <div>
          <div className="text-[13px] text-muted">Published</div>
          <div className="tnum mt-1 text-[22px] font-medium tracking-[-0.02em] text-ink">{list.filter((e) => e.published).length}</div>
        </div>
        <div>
          <div className="text-[13px] text-muted">Saved</div>
          <div className="tnum mt-1 text-[22px] font-medium tracking-[-0.02em] text-ink">{list.length}</div>
        </div>
      </Card>
      {!list.length ? (
        <Empty title="Nothing saved yet" sub="Write a strategy, save it, then publish it here for others to run." action={<Btn href="/new">New strategy</Btn>} />
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-[12px] border border-line bg-card">
          {list.map((e) => (
            <li key={e.id} className="relative flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-center gap-3">
                <AssetStack items={strategyIcons(e.strategy)} size={24} max={3} />
                <div className="min-w-0">
                  <Link href={`/strategy?id=${encodeURIComponent(e.id)}`} className="block truncate text-[15px] font-medium text-ink hover:underline">
                    {e.strategy.name}
                  </Link>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[13px] text-muted">
                    <span className={e.published ? "text-ink-2" : ""}>{e.published ? "Published" : "Private"}</span>
                    <span>·</span>
                    <UseLine stats={e.stats} />
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 gap-2">
                {e.published && (
                  <Btn variant="quiet" onClick={() => void unpublish(e.id)}>
                    Unpublish
                  </Btn>
                )}
                <Btn variant="ghost" onClick={() => setEditing(e)}>
                  {e.published ? "Edit" : "Publish"}
                </Btn>
              </div>
            </li>
          ))}
        </ul>
      )}
      {editing && <PublishDialog entry={editing} handle={handle} open={Boolean(editing)} onClose={() => setEditing(null)} onDone={() => void mine.refresh()} />}
    </div>
  );
}

export default function StrategiesPage() {
  const { authenticated } = useAuth();
  const [sort, setSort] = useState<Sort | "yours">("trending");
  const { data, loading, error } = useApi(sort === "yours" ? null : () => api.strategies(sort), [sort]);
  const [tag, setTag] = useState<Kind | null>(null);
  const [q, setQ] = useState("");
  // Profitable ones always on top, except under New (newest first is the point of it).
  const all = useMemo(() => (sort === "new" ? (data?.strategies ?? []) : profitFirst(data?.strategies ?? [])), [data, sort]);
  const tags = useMemo(() => KINDS.filter((k) => all.some((e) => kindsOf(e).includes(k.id))).map((k) => k.id), [all]);
  const list = all.filter(
    (e) => (!tag || kindsOf(e).includes(tag)) && (!q || `${e.strategy.name} ${e.summary ?? ""} ${e.strategy.thesis} ${e.creator?.handle ?? ""}`.toLowerCase().includes(q.toLowerCase())),
  );
  return (
    <>
      <PageHeader
        title="Strategies"
        sub="Rules for Phoenix perps and Jupiter prediction markets. Run one as it is, or make it your own."
        actions={<Btn href="/new" className="ml-3 sm:ml-0">New strategy</Btn>}
      />
      <div className="space-y-5 px-5 pb-16 pt-6 lg:px-10">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="inline-flex w-fit max-w-full overflow-x-auto rounded-[10px] bg-paper-2 p-0.5" role="tablist" aria-label="Sort">
            {SORTS.filter(([s]) => s !== "yours" || authenticated).map(([s, label]) => (
              <button
                key={s}
                role="tab"
                aria-selected={sort === s}
                onClick={() => setSort(s)}
                className={`h-8 shrink-0 whitespace-nowrap rounded-[8px] px-3 text-[13.5px] transition-colors ${sort === s ? "bg-[var(--raised)] font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.08)]" : "text-ink-2 hover:text-ink"}`}
              >
                {label}
              </button>
            ))}
          </div>
          {sort !== "yours" && (
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search strategies or creators"
              aria-label="Search strategies"
              className="h-9 w-full rounded-[10px] border border-line-2 bg-card px-3.5 text-[14px] text-ink outline-none placeholder:text-faint focus:border-ink/40 md:w-72"
            />
          )}
        </div>
        {sort === "yours" ? (
          <Yours />
        ) : (
          <>
            {tags.length > 1 && (
              <div className="no-scrollbar fade-r -mt-1 flex gap-1 overflow-x-auto">
                {[null, ...tags].map((t) => (
                  <button
                    key={t ?? "all"}
                    onClick={() => setTag(t)}
                    className={`h-7 shrink-0 rounded-[7px] px-2.5 text-[13px] transition-colors ${tag === t ? "bg-paper-2 font-medium text-ink" : "text-muted hover:text-ink"}`}
                  >
                    {t ? KINDS.find((k) => k.id === t)!.label : "All"}
                  </button>
                ))}
              </div>
            )}
            {sort === "results" && <p className="-mt-1 text-[13px] text-muted">Results are the median return on what went in across everyone who ran it, once at least 3 runs have traded; until then, the creator’s own shared run with real money.</p>}
            {error && !all.length ? (
              <Empty title="Strategies are unavailable" sub="Can’t reach the Jinx server. Try again in a moment." />
            ) : loading && !all.length ? (
              <div className="grid gap-4 md:grid-cols-2">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="h-[196px] animate-pulse rounded-[14px] bg-paper-2" />
                ))}
              </div>
            ) : !list.length ? (
              <Empty title="Nothing matches" sub="Try another filter, or write your own." action={<Btn href="/new">New strategy</Btn>} />
            ) : (
              <ul className="grid gap-4 md:grid-cols-2">
                {list.map((e, i) => (
                  <StrategyCard key={e.id} e={e} rank={!q && !tag && sort !== "new" ? i : undefined} />
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </>
  );
}
