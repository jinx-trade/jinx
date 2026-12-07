"use client";
import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { brand } from "@/config/brand";
import { grid, wrap } from "./Section";

const FAQS = [
  {
    q: "What does Jinx do?",
    a: "It trades perpetual futures on Phoenix and prediction markets on Jupiter for you, on Solana. You write what you want in plain words. Jinx turns that into rules you can read, watches the market, and trades when the rules hold.",
  },
  {
    q: "Do I need to know how to trade?",
    a: "You need a view, not a trading background. Jinx writes your view as concrete rules and shows each one in plain words before anything runs. Practise with pretend money first, then start with an amount you choose.",
  },
  {
    q: "Do I need a wallet?",
    a: "No. Sign in with email or Google and Jinx makes you a Solana wallet. If you already have one, you can link it instead.",
  },
  {
    q: "Does Jinx hold my money?",
    a: "No. Your money stays in your own wallet on Solana. Its key is secured by Privy, not held by Jinx, and you can export it to Phantom or another wallet whenever you like. The key Jinx gets can place trades and nothing else: it cannot withdraw or send your money anywhere.",
  },
  {
    q: "What can it trade?",
    a: "Perpetual futures on Phoenix, long or short with leverage, and prediction markets on Jupiter, buying YES or NO on an outcome and selling when the odds move. One rule can use both, like going long BTC when the odds of a Fed cut rise.",
  },
  {
    q: "What can it watch?",
    a: "Prices, funding, open interest, liquidations and order books for perps, and the odds on prediction markets. Also headlines, interest rates, inflation and jobs data, Fed dates, weather forecasts, sports results, and numbers like the Fear and Greed Index.",
  },
  {
    q: "What does it cost?",
    a: `Writing strategies, replays and practice runs are free. When a strategy trades real money, Jinx takes a small fee on each trade, on top of the fees Phoenix or Jupiter charge.`,
  },
  {
    q: "Can it alert me instead of trading?",
    a: "Yes. Any strategy can run as alerts only. Jinx messages you on Telegram when it would have traded, and no money moves.",
  },
  {
    q: "What if Jinx goes down?",
    a: "Your positions stay in your wallet on the venue. New trades, and the stops and targets Jinx watches, wait until Jinx is back.",
  },
  {
    q: "Is this financial advice?",
    a: "No. Jinx runs the rules you write and approve. Trading is risky, and leverage makes losses bigger.",
  },
];

export function FAQ() {
  const [open, setOpen] = useState<number | null>(0);
  return (
    <section id="faq" className="scroll-mt-20 pb-28 sm:pb-36">
      <div className={wrap}>
      <div className={`${grid} border-t border-ink pt-8 sm:pt-10`}>
        <div className="col-span-4 sm:col-span-12 lg:col-span-4">
          <h2 className="display text-[clamp(2rem,3.9vw,3.5rem)] leading-[1.02] text-ink lg:sticky lg:top-28">Questions</h2>
        </div>
        <div className="col-span-4 mt-10 sm:col-span-12 lg:col-span-8 lg:col-start-5 lg:mt-2">
        <ul className="border-t border-line">
          {FAQS.map((f, i) => {
            const isOpen = open === i;
            return (
              <li key={f.q} className="border-b border-line">
                <button onClick={() => setOpen(isOpen ? null : i)} aria-expanded={isOpen} className="flex w-full items-baseline gap-6 py-5 text-left">
                  <span className="text-[18px] leading-[1.35] tracking-[-0.01em] text-ink">{f.q}</span>
                  <span className="relative ml-auto h-3 w-3 shrink-0 self-center text-ink" aria-hidden>
                    <span className="absolute left-0 top-1/2 h-px w-3 bg-current" />
                    <span className={`absolute left-1/2 top-0 h-3 w-px bg-current transition-transform duration-300 ${isOpen ? "scale-y-0" : ""}`} />
                  </span>
                </button>
                <AnimatePresence initial={false}>
                  {isOpen && (
                    <motion.div
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: "auto", opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      transition={{ type: "spring", stiffness: 200, damping: 30 }}
                      className="overflow-hidden"
                    >
                      <p className="max-w-[40rem] pb-6 text-[15.5px] leading-[1.6] text-ink-2">{f.a}</p>
                    </motion.div>
                  )}
                </AnimatePresence>
              </li>
            );
          })}
        </ul>
        </div>
      </div>
      </div>
    </section>
  );
}
