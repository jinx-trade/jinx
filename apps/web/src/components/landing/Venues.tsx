import { PartnerLogo, type Partner } from "../ui/PartnerLogo";
import { wrap } from "./Section";

const VENUES: { lead: string; logo: Partner; h: number }[] = [
  { lead: "Perps on", logo: "phoenix", h: 17 },
  { lead: "Predictions on", logo: "jupiter", h: 26 },
  { lead: "Built on", logo: "solana", h: 15 },
];

/** Where the orders go, in one line: the venues' own logos, unaltered. */
export function Venues() {
  return (
    <section aria-label="Where Jinx trades" className="pb-28 sm:pb-36">
      <div className={wrap}>
        <ul className="flex flex-col border-y border-line sm:flex-row sm:items-stretch">
          {VENUES.map((v, i) => (
            <li key={v.logo} className={`flex h-16 items-center gap-4 sm:h-20 sm:flex-1 ${i > 0 ? "border-t border-line sm:border-l sm:border-t-0 sm:pl-8" : ""}`}>
              <span className="folio">{v.lead}</span>
              <PartnerLogo name={v.logo} height={v.h} />
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
