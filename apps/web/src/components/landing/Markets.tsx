"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AssetIcon } from "../ui/AssetIcon";
import { PartnerLogo } from "../ui/PartnerLogo";
import { Section, grid } from "./Section";
import { fmtCents, fmtPct, fmtUsd, useLive, type OddsRow, type PerpRow } from "./live";

/** The two markets Jinx trades, each with what is on it right now (live from the Jinx API). */
export function Markets() {
  const live = useLive();
  return (
    <Section
      id="markets"
      title="Where Jinx trades"
      lead="The markets Jinx can trade, at the prices it trades at."
    >
      <div className={`${grid} gap-y-20`}>
        <Column
          logo={<PartnerLogo name="phoenix" height={18} />}
          title="Perpetual futures"
          body="Long or short with leverage. Rules can use price, funding and open interest, and the stop goes on with the order."
          example="Long ETH 5× with $200 if it closes above its 50-day average and funding is under 0.01% an hour."
          className="col-span-4 sm:col-span-6 lg:col-span-5"
        >
          <PerpTable rows={live.perps} failed={live.failed} />
        </Column>
        <Column
          logo={<PartnerLogo name="jupiter" height={26} />}
          title="Prediction markets"
          body="Buy YES or NO on an outcome and sell when the odds move. Fed decisions, crypto prices, elections, sport."
          example="If the odds of a Fed cut in January fall under 20%, buy NO with $100. Sell when they pass 35%."
          className="col-span-4 sm:col-span-6 lg:col-span-6 lg:col-start-7"
        >
          <OddsTable rows={live.predictions} failed={live.failed} />
        </Column>
      </div>
    </Section>
  );
}

function Column({ logo, title, body, example, children, className }: { logo: ReactNode; title: string; body: string; example: string; children: ReactNode; className: string }) {
  return (
    <div className={`flex flex-col ${className}`}>
      <div className="flex items-center justify-between gap-6">
        <h3 className="wide text-[24px] font-medium leading-[1.15] text-ink">{title}</h3>
        {logo}
      </div>
      <p className="mt-3 max-w-[30rem] text-[15px] leading-[1.55] text-ink-2">{body}</p>
      <div className="mb-10 mt-8">{children}</div>
      <div className="mt-auto border-l-2 border-rubric pl-4">
        <p className="folio">A rule you could write</p>
        <p className="mt-1.5 max-w-[30rem] text-[17px] leading-[1.45] tracking-[-0.01em] text-ink">&ldquo;{example}&rdquo;</p>
      </div>
    </div>
  );
}

/** Only says something when there is nothing to show. */
function Status({ live, failed }: { live: boolean; failed: boolean }) {
  if (live || !failed) return null;
  return <span className="text-[12.5px] text-muted">Prices load when the app is online</span>;
}

/** A number that washes green or red for a moment when it changes. */
function Tick({ value, children }: { value: number; children: ReactNode }) {
  const prev = useRef(value);
  const [cls, setCls] = useState("");
  useEffect(() => {
    if (value === prev.current) return;
    setCls(value > prev.current ? "tick-up" : "tick-down");
    prev.current = value;
    const id = setTimeout(() => setCls(""), 1400);
    return () => clearTimeout(id);
  }, [value]);
  return <span className={`-mx-1 rounded-[2px] px-1 ${cls}`}>{children}</span>;
}

const PERP_FALLBACK = ["BTC", "ETH", "SOL", "ZEC", "NVDA", "GOLD"];

function PerpTable({ rows, failed }: { rows: PerpRow[] | null; failed: boolean }) {
  const list = rows?.slice(0, 6);
  return (
    <div>
      <div className="flex items-center justify-between border-b border-ink pb-2.5">
        <span className="text-[12.5px] text-ink">On Phoenix</span>
        <Status live={!!list} failed={failed} />
      </div>
      <table className="w-full text-[14px]">
        <thead>
          <tr className="text-left text-[12px] text-muted">
            <th className="py-2.5 font-normal">Market</th>
            <th className="py-2.5 text-right font-normal">Price</th>
            <th className="py-2.5 text-right font-normal">24h</th>
            <th className="hidden py-2.5 text-right font-normal sm:table-cell">Funding / h</th>
          </tr>
        </thead>
        <tbody className="tnum">
          {(list ?? PERP_FALLBACK.map(() => null as PerpRow | null)).map((r, i) => (
            <tr key={r?.symbol ?? PERP_FALLBACK[i]} className="border-t border-line">
              <td className="py-3">
                <span className="flex items-center gap-2.5">
                  <AssetIcon symbol={r?.symbol ?? PERP_FALLBACK[i]!} size={18} />
                  <span className="text-ink">{r?.symbol ?? PERP_FALLBACK[i]}</span>
                  {r && <span className="truncate text-muted">{r.name}</span>}
                </span>
              </td>
              <td className="py-3 text-right text-ink">{r ? <Tick value={r.price}>{fmtUsd(r.price)}</Tick> : <Dash />}</td>
              <td className={`py-3 text-right ${r?.change == null ? "text-muted" : r.change >= 0 ? "text-long" : "text-short"}`}>{r?.change != null ? fmtPct(r.change, 1) : <Dash />}</td>
              <td className="hidden py-3 text-right text-ink-2 sm:table-cell">{r?.fundingHourly != null ? fmtPct(r.fundingHourly, 4) : <Dash />}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OddsTable({ rows, failed }: { rows: OddsRow[] | null; failed: boolean }) {
  const list = rows?.slice(0, 6);
  return (
    <div>
      <div className="flex items-center justify-between border-b border-ink pb-2.5">
        <span className="text-[12.5px] text-ink">On Jupiter</span>
        <Status live={!!list} failed={failed} />
      </div>
      <table className="w-full table-fixed text-[14px]">
        <thead>
          <tr className="text-left text-[12px] text-muted">
            <th className="py-2.5 font-normal">Question</th>
            <th className="w-[4.5rem] py-2.5 text-right font-normal">YES</th>
          </tr>
        </thead>
        <tbody className="tnum">
          {list
            ? list.map((r) => (
                <tr key={r.key} className="border-t border-line align-baseline">
                  <td className="py-3 pr-4">
                    <span className="flex items-start gap-2.5">
                      <AssetIcon symbol="OUTCOME" src={r.image} shape="square" size={28} className="mt-px" />
                      <span className="min-w-0">
                        <span className="line-clamp-1 text-ink">{r.question}</span>
                        {r.outcome && <span className="mt-0.5 block truncate text-[12.5px] text-muted">{r.outcome}</span>}
                      </span>
                    </span>
                  </td>
                  <td className="py-3 text-right text-ink">
                    <Tick value={r.yes}>{fmtCents(r.yes)}</Tick>
                  </td>
                </tr>
              ))
            : Array.from({ length: 6 }, (_, i) => (
                <tr key={i} className="border-t border-line">
                  <td className="py-3">
                    <span className="block h-[10px] w-3/5 bg-paper-2" />
                  </td>
                  <td className="py-3 text-right">
                    <Dash />
                  </td>
                </tr>
              ))}
        </tbody>
      </table>
    </div>
  );
}

function Dash() {
  return <span className="text-faint">&mdash;</span>;
}
