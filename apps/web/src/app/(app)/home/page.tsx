"use client";
import { useRef, useState } from "react";
import { AssetStack } from "@/components/ui/AssetIcon";
import { strategyIcons } from "@/lib/assets";
import { cardLine } from "@/lib/strategy-view";
import { useTradingVenues } from "@/lib/trading";
import { liveBlocker } from "@/components/app/DeployPanel";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { api } from "@/lib/api";
import { useApi } from "@/lib/use-api";
import { useAuth } from "@/lib/auth";
import { Card, Btn } from "@/components/app/AppShell";
import { RunListHeader, RunRow } from "@/components/app/RunCard";
import { IconImage, IconSend, IconX } from "@/components/graph/icons";
import { stashIdeaImages, toIdeaImage, type IdeaImage } from "@/lib/idea-image";
import { byProfit } from "@/lib/run-money";
import { profitFirst, ResultLine, strategyResult } from "@/components/app/Creators";

const IDEAS = [
  "Long SOL 3x with $100 if it breaks above yesterday's high",
  "Short ETH 2x when funding stays above 0.02% an hour for 8 hours",
  "Long BTC 5x with $200 if Fear & Greed drops to 20, 4% stop",
  "Buy YES on the Spurs winning the NBA title if the odds pass 25%",
];

function SectionHead({ title, href, link }: { title: string; href?: string; link?: string }) {
  return (
    <div className="mb-3 flex items-baseline justify-between">
      <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">{title}</h2>
      {href && (
        <Link href={href} className="text-[13.5px] text-muted hover:text-ink">
          {link}
        </Link>
      )}
    </div>
  );
}

export default function Home() {
  const router = useRouter();
  const [thesis, setThesis] = useState("");
  // A chart or a screenshot of a call can come with the idea; "New strategy" picks them up.
  const [images, setImages] = useState<IdeaImage[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const addImages = async (files: Blob[]) => {
    const pics = files.filter((f) => f.type.startsWith("image/")).slice(0, 2);
    if (!pics.length) return;
    const made = await Promise.all(pics.map(toIdeaImage)).catch(() => []);
    setImages((cur) => [...cur, ...made].slice(-2));
  };
  const auth = useAuth();
  const runs = useApi(() => api.deployments(), [auth.authenticated], { pollMs: 8_000 });
  const lib = useApi(() => api.strategies(), []);
  const venues = useTradingVenues();
  // Popular: strategies that can actually trade live (same check as the start button).
  // Winners first; ones that are down aren't shown here (they're still on Strategies).
  const popular = !venues ? [] : profitFirst((lib.data?.strategies ?? []).filter((e) => liveBlocker(e.strategy, venues) == null && (strategyResult(e.stats) ?? 0) >= 0));
  const alerts = useApi(auth.enabled && !auth.authenticated ? null : () => api.alerts(), [auth.authenticated], { pollMs: 30_000 });
  const go = (t: string, pics: IdeaImage[] = []) => {
    if (pics.length) {
      stashIdeaImages(pics);
      return router.push(`/new?go=1&images=1&thesis=${encodeURIComponent(t)}`);
    }
    router.push(`/new?go=1&thesis=${encodeURIComponent(t)}`);
  };
  const list = [...(runs.data?.deployments ?? [])].sort(byProfit);

  return (
    <div className="max-w-[1100px] px-5 pb-16 pt-10 lg:px-10 lg:pt-14">
      <h1 className="display text-[clamp(2.2rem,4vw,3.2rem)] leading-[1.05] text-ink">What’s your thesis?</h1>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (thesis.trim().length > 2 || images.length) go(thesis.trim(), images);
        }}
        onDragOver={(e) => {
          if (![...e.dataTransfer.items].some((i) => i.kind === "file")) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void addImages([...e.dataTransfer.files]);
        }}
        className={`mt-6 rounded-[14px] border bg-card p-2 pl-4 transition-colors focus-within:border-ink/40 ${dragging ? "border-ink/50 bg-paper-2" : "border-line-2"}`}
      >
        <div className="flex items-center gap-2">
          <input
            value={thesis}
            onChange={(e) => setThesis(e.target.value)}
            onPaste={(e) => {
              const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
              if (!files.length) return;
              e.preventDefault();
              void addImages(files);
            }}
            placeholder={dragging ? "Drop the chart to read it" : images.length ? "Add what you want it to do, or leave it to the chart" : "Describe a trade in your own words, or paste a chart…"}
            className="h-11 min-w-0 flex-1 bg-transparent text-[16px] text-ink outline-none placeholder:text-faint"
            aria-label="Your thesis"
          />
          <input
            ref={fileInput}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            hidden
            onChange={(e) => {
              void addImages([...(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            disabled={images.length >= 2}
            className="grid h-10 w-10 shrink-0 place-items-center rounded-[10px] text-muted transition-colors hover:bg-paper-2 hover:text-ink disabled:opacity-30"
            aria-label="Add a chart"
            title="Add a chart or a screenshot"
          >
            <IconImage size={17} />
          </button>
          <button type="submit" disabled={thesis.trim().length < 3 && !images.length} className="grid h-10 w-10 shrink-0 place-items-center rounded-[10px] bg-ink text-paper disabled:opacity-30" aria-label="Draft strategy">
            <IconSend size={15} />
          </button>
        </div>
        {images.length > 0 && (
          <div className="flex flex-wrap gap-2 pb-1 pt-2">
            {images.map((im, i) => (
              <div key={i} className="relative">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={im.preview} alt={`Picture ${i + 1}`} className="h-20 w-auto max-w-[220px] rounded-[10px] border border-line object-cover" />
                <button
                  type="button"
                  onClick={() => setImages((cur) => cur.filter((_, j) => j !== i))}
                  aria-label="Remove picture"
                  className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full bg-ink/80 text-paper"
                >
                  <IconX size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
      </form>
      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5 text-[13.5px]">
        {IDEAS.map((t) => (
          <button key={t} onClick={() => go(t)} className="text-left text-muted underline decoration-line-2 underline-offset-4 transition-colors hover:text-ink hover:decoration-ink">
            {t}
          </button>
        ))}
      </div>

      <section className="mt-14">
        <SectionHead title="Your strategies" href={list.length ? "/portfolio" : undefined} link="View all" />
        {runs.error ? (
          <Card className="px-5 py-8 text-center text-[14px] text-muted">Can’t reach the Jinx server right now. Your runs will show up when it’s back.</Card>
        ) : !runs.data ? (
          <div className="h-40 animate-pulse rounded-[12px] bg-paper-2" />
        ) : list.length ? (
          <Card className="overflow-hidden">
            <RunListHeader />
            <div className="divide-y divide-line">
              {list.slice(0, 6).map((s) => (
                <RunRow key={s.deployment.id} s={s} />
              ))}
            </div>
          </Card>
        ) : (
          <Card className="flex flex-col items-start gap-4 px-5 py-6 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-[14.5px] font-medium text-ink">{auth.enabled && !auth.authenticated ? "Sign in to see your runs" : "Nothing running yet"}</p>
              <p className="mt-0.5 text-[14px] text-muted">Write a trade idea above, or start from one of the strategies below. Practice it with pretend money before any real money goes in.</p>
            </div>
            {auth.enabled && !auth.authenticated ? (
              <Btn onClick={auth.login} variant="ghost">
                Sign in
              </Btn>
            ) : (
              <Btn href="/strategies" variant="ghost">
                Browse strategies
              </Btn>
            )}
          </Card>
        )}
      </section>

      {popular.length ? (
        <section className="mt-14">
          <SectionHead title="Strategies to start from" href="/strategies" link="See all" />
          <div className="grid gap-3 md:grid-cols-3">
            {popular.slice(0, 3).map((e) => (
              <Link
                key={e.id}
                href={`/strategy?id=${encodeURIComponent(e.id)}`}
                className="rounded-[12px] border border-line bg-card p-4 transition-colors hover:border-line-2"
              >
                <AssetStack items={strategyIcons(e.strategy)} size={26} max={3} />
                <div className="mt-3 text-[14.5px] font-medium text-ink">{e.strategy.name}</div>
                <div className="mt-1 line-clamp-2 text-[13.5px] leading-relaxed text-muted">{cardLine(e.strategy)}</div>
                {(e.stats?.live.median ?? e.stats?.creator ?? e.stats?.practice.median) != null && (
                  <div className="mt-3 border-t border-line pt-3">
                    <ResultLine stats={e.stats} align="left" />
                  </div>
                )}
              </Link>
            ))}
          </div>
        </section>
      ) : null}

      <section className="mt-14 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-6 text-[13.5px]">
        {alerts.data?.configured ? (
          <span className="text-muted">
            Alerts go to {alerts.data.sinks.join(" and ")}
          </span>
        ) : (
          <span className="text-muted">Trades run from your own wallet on Solana: perps on Phoenix, prediction markets on Jupiter.</span>
        )}
        <Link href="/wallets" className="text-muted hover:text-ink">
          Set up trading →
        </Link>
      </section>
    </div>
  );
}
