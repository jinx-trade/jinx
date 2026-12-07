import { Logo } from "../ui/Logo";
import { PartnerLogo } from "../ui/PartnerLogo";
import { brand } from "@/config/brand";
import { grid, wrap } from "./Section";

const cols: [string, [string, string][]][] = [
  ["Product", [["Open the app", "/home"], ["New strategy", "/new"], ["Markets", "/markets"], ["Strategies", "/strategies"]]],
  ["On this page", [["How it works", "#method"], ["Examples", "#examples"], ["Safety", "#safety"], ["Questions", "#faq"]]],
  ["Legal", [["Terms", "/terms"], ["Privacy", "/privacy"], ["Risks", "/risk"]]],
];

export function Footer() {
  return (
    <footer className="bg-paper-2/60">
      <div className={`${wrap} pb-10 pt-16`}>
        <div className={`${grid} gap-y-12`}>
          <div className="col-span-4 sm:col-span-12 lg:col-span-4">
            <Logo />
            <p className="mt-4 max-w-[19rem] text-[14px] leading-[1.6] text-ink-2">Trading rules in plain English, run for you on Phoenix and Jupiter.</p>
          </div>
          {cols.map(([h, links]) => (
            <div key={h} className="col-span-2 sm:col-span-3 lg:col-span-2">
              <p className="text-[12.5px] text-muted">{h}</p>
              <ul className="mt-4 space-y-2.5">
                {links.map(([l, href]) => (
                  <li key={l}>
                    <a href={href} className="link-draw text-[14px] text-ink-2 hover:text-ink">
                      {l}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="mt-20 flex flex-wrap items-center gap-x-10 gap-y-5 border-t border-line pt-7">
          <span className="flex items-center gap-3 text-[12.5px] text-muted">
            Perps on <PartnerLogo name="phoenix" height={13} />
          </span>
          <span className="flex items-center gap-3 text-[12.5px] text-muted">
            Predictions on <PartnerLogo name="jupiter" height={20} />
          </span>
          <span className="flex items-center gap-3 text-[12.5px] text-muted">
            Built on <PartnerLogo name="solana" height={11} />
          </span>
        </div>

        <div className="mt-8 grid gap-4 text-[12.5px] leading-[1.6] text-muted sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-10">
          <p className="max-w-[48rem]">
            Not financial advice. Perpetual futures with leverage and prediction markets carry a high risk of loss. Examples on this page are illustrations, not results. Jinx is independent and not affiliated with Phoenix, Jupiter or the Solana Foundation.
          </p>
          <div className="sm:text-right">
            <p>
              <a href={brand.hackathon.url} target="_blank" rel="noopener noreferrer" className="underline decoration-line-2 underline-offset-4 hover:text-ink hover:decoration-ink">
                {brand.hackathon.line}
              </a>
              , {brand.hackathon.month}
            </p>
            <p className="mt-1">&copy; {new Date().getFullYear()} {brand.name}</p>
          </div>
        </div>
      </div>
    </footer>
  );
}
