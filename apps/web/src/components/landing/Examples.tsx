import { InlineAsset } from "../ui/AssetIcon";
import { Section } from "./Section";

/**
 * Example rules, set like an index. The words that become conditions are underlined in rubric.
 * Each opens in the app with the sentence filled in. `{ a }` puts a market's logo before its name.
 */
type Part = string | { r: string } | { a: string };
const EXAMPLES: { parts: Part[]; market: string }[] = [
  {
    parts: ["If ", { a: "BTC" }, { r: "BTC funding flips negative" }, " while ", { r: "it is up on the day" }, ", ", { r: "go long 3× with $500" }, "."],
    market: "Perps on Phoenix",
  },
  {
    parts: ["If ", { r: "the odds of a Fed cut in March drop under 30%" }, ", ", { r: "buy YES with $150" }, ". ", { r: "Sell above 45%" }, "."],
    market: "Predictions on Jupiter",
  },
  {
    parts: ["Short ", { a: "ETH" }, { r: "ETH 2×" }, " when ", { r: "it loses 5% in an hour" }, " and ", { r: "open interest is rising" }, ". ", { r: "Stop at 2%" }, "."],
    market: "Perps on Phoenix",
  },
  {
    parts: ["Buy NO on ", { r: "Bitcoin falling to $40,000 this year" }, " if ", { r: "the odds pass 45%" }, ". ", { r: "Sell under 30%" }, "."],
    market: "Predictions on Jupiter",
  },
  {
    parts: ["When ", { r: "the odds of Bitcoin reaching $60,000 this year pass 25%" }, ", go long ", { a: "BTC" }, { r: "BTC 2× with $300" }, "."],
    market: "Phoenix, using Jupiter odds",
  },
];

const text = (parts: Part[]) => parts.map((p) => (typeof p === "string" ? p : "r" in p ? p.r : "")).join("");

export function Examples() {
  return (
    <Section
      id="examples"
      title="Rules to start from"
      lead="The underlined parts become conditions. Open one in Jinx to see the rules it makes, then change the numbers to yours."
    >
      <ol>
        {EXAMPLES.map((e, i) => {
          return (
            <li key={i}>
              <a
                href={`/new?thesis=${encodeURIComponent(text(e.parts))}`}
                className="group grid grid-cols-1 items-baseline border-b border-line py-7 sm:grid-cols-[minmax(0,1fr)_13rem] sm:gap-x-6 sm:py-8"
              >
                <span className="max-w-[44rem] text-[clamp(1.25rem,2.1vw,1.75rem)] leading-[1.35] tracking-[-0.015em] text-ink">
                  {e.parts.map((p, j) => {
                    if (typeof p === "string") return <span key={j}>{p}</span>;
                    if ("a" in p) return <InlineAsset key={j} symbol={p.a} />;
                    return (
                      <span key={j} className="rule-mark">
                        {p.r}
                      </span>
                    );
                  })}
                </span>
                <span className="mt-4 flex items-center justify-between gap-4 text-[13px] sm:mt-0 sm:flex-col sm:items-end sm:justify-start sm:gap-2">
                  <span className="text-muted">{e.market}</span>
                  <span className="inline-flex items-center gap-2 text-ink underline decoration-line-2 underline-offset-4 group-hover:decoration-ink">
                    Open in Jinx
                  </span>
                </span>
              </a>
            </li>
          );
        })}
      </ol>
    </Section>
  );
}
