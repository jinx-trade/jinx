"use client";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { motion } from "motion/react";
import type { MarketListing, Product } from "@jinx/venues";
import { api } from "@/lib/api";
import { useApi, fmtCompact, fmtPct, fmtPrice } from "@/lib/use-api";
import { PageHeader, Card, Pill, Empty } from "@/components/app/AppShell";
import { priceFormatter } from "@/lib/market-ideas";
import { AssetIcon } from "@/components/ui/AssetIcon";
import { instrumentIcon } from "@/lib/assets";

const PRODUCTS: { id: Product; label: string; blurb: string }[] = [
  { id: "perps", label: "Perps", blurb: "Perpetual futures on Phoenix: long or short, with leverage" },
  { id: "predictions", label: "Predictions", blurb: "Prediction markets on Jupiter: Fed decisions, crypto prices, elections, sport" },
];

/** A price that flashes green or red when it moves. */
function TickPrice({ value, children }: { value: number | null | undefined; children: React.ReactNode }) {
  const prev = useRef(value);
  const dir = value != null && prev.current != null && value !== prev.current ? (value > prev.current ? "up" : "down") : null;
  useEffect(() => {
    prev.current = value;
  }, [value]);
  return (
    <span key={dir ? String(value) : "still"} className={`-mx-1 inline-block rounded-[5px] px-1 ${dir ? `tick-${dir}` : ""}`}>
      {children}
    </span>
  );
}

/** Phoenix perps by what they track (the listing's assetClass). */
const GROUPS = [
  { id: "all", label: "All" },
  { id: "crypto", label: "Crypto" },
  { id: "stocks", label: "Stocks" },
  { id: "fx", label: "FX" },
  { id: "other", label: "Other" },
] as const;
type Group = (typeof GROUPS)[number]["id"];
const groupOf = (r: MarketListing): Group => {
  const c = String(r.meta?.assetClass ?? "");
  return c === "crypto" ? "crypto" : c === "equity" || c === "index" ? "stocks" : c === "fx" ? "fx" : "other";
};

type SortKey = "price" | "change24hPct" | "volume24hUsd" | "openInterestUsd" | "fundingHourlyPct" | "liquidityUsd" | "marketCapUsd" | "maxLeverage";

function Markets() {
  const params = useSearchParams();
  const router = useRouter();
  const product = (PRODUCTS.find((p) => p.id === params.get("p"))?.id ?? "perps") as Product;
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQ(search), 300);
    return () => clearTimeout(t);
  }, [search]);
  const { data, loading, error } = useApi(() => api.markets(product, { search: q || undefined, limit: 300 }), [product, q], { pollMs: 12_000 });
  const [group, setGroup] = useState<Group>("all");
  useEffect(() => setGroup("all"), [product]);
  const allRows = data?.rows ?? [];
  const rawRows = useMemo(() => (product === "perps" && group !== "all" ? allRows.filter((r) => groupOf(r) === group) : allRows), [allRows, product, group]);
  // Click a column to sort by it (high to low first, click again for low to high).
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 } | null>(null);
  const rows = useMemo(() => {
    if (!sort) return rawRows;
    const val = (r: MarketListing) => r[sort.key] ?? null;
    return [...rawRows].sort((a, b) => {
      const x = val(a), y = val(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      return (y - x) * (sort.dir === -1 ? 1 : -1);
    });
  }, [rawRows, sort]);
  useEffect(() => setSort(null), [product]);
  const sortBy = (key: SortKey) => setSort((cur) => (cur?.key === key ? (cur.dir === -1 ? { key, dir: 1 } : null) : { key, dir: -1 }));
  const Th = ({ k, label, className = "" }: { k: SortKey; label: string; className?: string }) => (
    <th className={`px-2 py-3 text-right font-normal sm:px-3 ${className}`} aria-sort={sort?.key === k ? (sort.dir === -1 ? "descending" : "ascending") : "none"}>
      <button onClick={() => sortBy(k)} className={`relative inline-flex items-center transition-colors hover:text-ink ${sort?.key === k ? "text-ink" : ""}`}>
        {label}
        {/* Outside the label's box, so headers line up with the right-aligned numbers below them. */}
        <span className={`absolute right-full mr-1 text-[9px] ${sort?.key === k ? "opacity-100" : "opacity-0"}`} aria-hidden>
          {sort?.dir === 1 ? "▲" : "▼"}
        </span>
      </button>
    </th>
  );
  const openRow = (r: MarketListing) => {
    try {
      sessionStorage.setItem(`jinx:market:${r.instrumentKey}`, JSON.stringify(r));
    } catch {
      // storage off: the page fetches it instead
    }
    router.push(`/market?key=${encodeURIComponent(r.instrumentKey)}`);
  };
  const cols = useMemo(() => {
    // A column shows only when some market has a real number for it.
    const has = (k: keyof MarketListing) => rows.some((r) => r[k] != null && r[k] !== 0);
    return { chg: has("change24hPct"), vol: has("volume24hUsd"), oi: has("openInterestUsd"), fund: has("fundingHourlyPct"), liq: has("liquidityUsd"), mcap: has("marketCapUsd"), lev: has("maxLeverage") };
  }, [rows]);

  return (
    <>
      <PageHeader title="Markets" sub="Perps on Phoenix and prediction markets on Jupiter. Open one for its chart, or build a strategy on it." />
      <div className="space-y-4 px-5 pb-16 pt-6 lg:px-10">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="no-scrollbar fade-r flex gap-1 overflow-x-auto">
            {PRODUCTS.map((p) => (
              <button
                key={p.id}
                onClick={() => router.replace(`/markets?p=${p.id}`)}
                className={`relative h-8 shrink-0 rounded-[8px] px-3 text-[13.5px] ${product === p.id ? "font-medium text-ink" : "text-muted hover:text-ink"}`}
              >
                {product === p.id && <motion.span layoutId="mk-tab" className="absolute inset-0 rounded-[8px] bg-paper-2" transition={{ type: "spring", stiffness: 420, damping: 34 }} />}
                <span className="relative">
                  {p.label}
                </span>
              </button>
            ))}
          </div>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search"
            className="h-9 w-full rounded-[10px] border border-line-2 bg-card px-3.5 text-[14px] text-ink outline-none placeholder:text-faint focus:border-ink/40 md:w-72"
            aria-label="Search markets"
          />
        </div>
        <p className="flex items-center gap-2 text-[13px] text-muted">
          {PRODUCTS.find((p) => p.id === product)?.blurb}
        </p>
        {product === "perps" && (
          <div className="no-scrollbar flex gap-1 overflow-x-auto" role="group" aria-label="Kind of market">
            {GROUPS.map((g) => (
              <button
                key={g.id}
                onClick={() => setGroup(g.id)}
                aria-pressed={group === g.id}
                className={`h-7 shrink-0 rounded-[8px] px-2.5 text-[13px] ${group === g.id ? "bg-paper-2 font-medium text-ink" : "text-muted hover:text-ink"}`}
              >
                {g.label}
              </button>
            ))}
          </div>
        )}

        {error && !rows.length ? (
          <Empty title="Market data is unavailable" sub="Can’t reach the Jinx server. Try again in a moment." />
        ) : loading && !rows.length ? (
          <div className="space-y-2">{Array.from({ length: 8 }).map((_, i) => <div key={i} className="h-12 animate-pulse rounded-[10px] bg-paper-2" />)}</div>
        ) : !rows.length ? (
          <Empty title="No markets found" sub="Try another search." />
        ) : (
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[13.5px] sm:min-w-[720px]">
                <thead className="text-[12.5px] text-muted">
                  <tr className="border-b border-line">
                    <th className="py-3 pl-4 pr-2 font-normal sm:px-5">Market</th>
                    <Th k="price" label="Price" />
                    {cols.chg && <Th k="change24hPct" label="24h" className="pr-4 sm:pr-3" />}
                    {cols.vol && <Th k="volume24hUsd" label="Volume" className="hidden sm:table-cell" />}
                    {cols.oi && <Th k="openInterestUsd" label="Open interest" className="hidden sm:table-cell" />}
                    {cols.fund && <Th k="fundingHourlyPct" label="Funding / h" className="hidden sm:table-cell" />}
                    {cols.liq && <Th k="liquidityUsd" label="Liquidity" className="hidden sm:table-cell" />}
                    {cols.mcap && <Th k="marketCapUsd" label="Market cap" className="hidden sm:table-cell" />}
                    {cols.lev && <Th k="maxLeverage" label="Max leverage" className="hidden sm:table-cell pr-5" />}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const price = r.price;
                    const chg = r.change24hPct;
                    // A prediction reads as its outcome over its event ("25 bps decrease" / "Fed Decision in December?").
                    const q = r.instrument.kind === "outcome" ? r.instrument.question ?? "" : "";
                    const outcome = q.includes(" · ") ? q.split(" · ").slice(1).join(" · ") : null;
                    const title = r.product === "predictions" ? (outcome ?? r.name ?? r.label) : r.label;
                    const sub = r.product === "predictions" ? (outcome ? r.name : null) : r.name;
                    return (
                    <tr key={r.instrumentKey} onClick={() => openRow(r)} className="group cursor-pointer border-b border-line transition-colors last:border-0 hover:bg-paper-2/60">
                      <td className="max-w-[42vw] py-3 pl-4 pr-2 sm:max-w-[320px] sm:px-5">
                        <div className="flex items-center gap-2.5">
                          <AssetIcon {...instrumentIcon(r.instrument, r.meta)} size={22} />
                          <Link
                            href={`/market?key=${encodeURIComponent(r.instrumentKey)}`}
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              openRow(r);
                            }}
                            className="truncate font-medium text-ink outline-none focus-visible:underline"
                          >
                            {title}
                          </Link>
                          {r.instrument.kind === "outcome" && r.instrument.venue === "polymarket" && <Pill tone="neutral">Polymarket · watch only</Pill>}
                        </div>
                        {sub && <div className="truncate pl-[32px] text-[12px] text-faint">{sub}</div>}
                      </td>
                      <td className="tnum px-2 py-3 text-right sm:px-3">
                        <TickPrice value={price}>{price == null ? "—" : r.product === "predictions" ? `${Math.round(price * 100)}¢` : priceFormatter(r)(price)}</TickPrice>
                      </td>
                      {cols.chg && <td className={`tnum py-3 pl-2 pr-4 text-right sm:px-3 ${!chg ? "text-muted" : chg > 0 ? "text-long" : "text-short"}`}>{fmtPct(chg)}</td>}
                      {cols.vol && <td className="hidden sm:table-cell tnum px-3 py-3 text-right text-ink-2">{fmtCompact(r.volume24hUsd)}</td>}
                      {cols.oi && <td className="hidden sm:table-cell tnum px-3 py-3 text-right text-ink-2">{fmtCompact(r.openInterestUsd)}</td>}
                      {cols.fund && <td className={`hidden sm:table-cell tnum px-3 py-3 text-right ${(r.fundingHourlyPct ?? 0) > -0.00005 ? "text-ink-2" : "text-short"}`}>{r.fundingHourlyPct == null ? "—" : Math.abs(r.fundingHourlyPct) < 0.00005 ? "0.0000%" : fmtPct(r.fundingHourlyPct, 4)}</td>}
                      {cols.liq && <td className="hidden sm:table-cell tnum px-3 py-3 text-right text-ink-2">{fmtCompact(r.liquidityUsd)}</td>}
                      {cols.mcap && <td className="hidden sm:table-cell tnum px-3 py-3 text-right text-ink-2">{fmtCompact(r.marketCapUsd)}</td>}
                      {cols.lev && <td className="hidden sm:table-cell tnum px-5 py-3 text-right text-ink-2">{r.maxLeverage ? `${r.maxLeverage}×` : "—"}</td>}
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        )}
      </div>
    </>
  );
}

export default function MarketsPage() {
  return (
    <Suspense>
      <Markets />
    </Suspense>
  );
}
