"use client";
import { useEffect, useState } from "react";
import { brand } from "@/config/brand";
import { AssetIcon } from "../ui/AssetIcon";
import { Button } from "../ui/Button";
import { Manuscript } from "./Manuscript";
import { fmtPct, fmtUsd, useLive } from "./live";
import { grid, wrap } from "./Section";

/** The masthead line: today's date and a few live Phoenix prices, like the top of a broadsheet. */
function Dateline() {
  const live = useLive();
  const [date, setDate] = useState<string | null>(null);
  useEffect(() => setDate(new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" })), []);
  const pick = ["BTC", "ETH", "SOL"].map((s) => live.perps?.find((p) => p.symbol === s)).filter(Boolean) as NonNullable<typeof live.perps>[number][];
  return (
    <div className="flex h-10 items-center gap-6 overflow-hidden border-b border-line text-[12.5px] text-muted">
      <span className="shrink-0 text-ink-2">{date ?? " "}</span>
      <span className="hidden h-3 w-px bg-line-2 sm:block" aria-hidden />
      <ul className="hidden items-center gap-5 sm:flex">
        {pick.map((p) => (
          <li key={p.symbol} className="tnum flex items-center gap-1.5 whitespace-nowrap">
            <AssetIcon symbol={p.symbol} size={14} className="mr-0.5" />
            <span className="text-ink-2">{p.symbol}</span>
            <span className="text-ink">{fmtUsd(p.price)}</span>
            {p.change != null && <span className={p.change >= 0 ? "text-long" : "text-short"}>{fmtPct(p.change, 1)}</span>}
          </li>
        ))}
      </ul>
      <a href={brand.hackathon.url} target="_blank" rel="noopener noreferrer" className="link-draw ml-auto hidden shrink-0 text-muted hover:text-ink lg:block">
        {brand.hackathon.line}
      </a>
    </div>
  );
}

export function Hero() {
  return (
    <section id="top" className="pt-16">
      <div className={wrap}>
        <Dateline />

        <h1 className="display mt-14 max-w-[13.5em] text-[clamp(2.2rem,6.1vw,6.1rem)] leading-[0.98] text-ink sm:mt-20">
          Write a trading rule in plain English. Jinx runs it on Phoenix and Jupiter.
        </h1>

        <div className={`${grid} mt-14 pb-24 sm:mt-20 sm:pb-32`}>
          <div className="col-span-4 sm:col-span-12 lg:col-span-4">
            <p className="max-w-[30rem] text-[17px] leading-[1.6] text-ink-2 text-pretty">
              Describe a trade the way you would say it. Jinx turns it into rules you can check, replays them on past prices, then runs them from your own wallet: perps on Phoenix, prediction markets on Jupiter. Every order comes with a line saying why.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Button href="/new" size="lg" arrow>
                Write a rule
              </Button>
              <Button href="#method" size="lg" variant="secondary">
                How it works
              </Button>
            </div>
            <p className="mt-5 max-w-[26rem] text-[13.5px] leading-[1.55] text-muted">Sign in with email and Jinx sets up a Solana wallet for you. Practice runs use pretend money.</p>
          </div>
          <div className="col-span-4 mt-14 sm:col-span-12 lg:col-span-8 lg:mt-0">
            <Manuscript />
          </div>
        </div>
      </div>
    </section>
  );
}
