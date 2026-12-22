import type { MarketListing } from "@jinx/venues";

/** Three ready-to-run theses for a market, written the way a person would say them. */
export function ideasFor(r: MarketListing): string[] {
  const name = r.label.replace(/^\$/, "").split(":").pop()!;
  if (r.product === "predictions") {
    if (r.instrument.kind === "outcome" && r.instrument.venue === "polymarket") {
      const q = `“${r.name ?? r.label}” (${r.instrument.outcome})`;
      return [
        `Long BTC 2× if Polymarket's odds for ${q} pass 60%`,
        `Alert me if the odds for ${q} move 10 points in a day`,
        `Long ETH 2× if the odds for ${q} jump 15 points in a day, 20% stop`,
      ];
    }
    // "Buy YES on “NBA: 2027 Champion · San Antonio Spurs”": the side, then the market by its full name.
    const side = r.instrument.kind === "outcome" ? r.instrument.outcome : "YES";
    const q = `${side} on “${(r.instrument.kind === "outcome" && r.instrument.question) || r.name || r.label}”`;
    return [
      `Buy ${q} under 40¢, sell at 55¢`,
      `Buy ${q} with $50 now, stop at 30%`,
      `Alert me if the odds for ${`“${(r.instrument.kind === "outcome" && r.instrument.question) || r.name || r.label}”`} pass 60%`,
    ];
  }
  return [
    `Long ${name} 2× if it rises 3% in a day, 5% trailing stop`,
    `Short ${name} when funding stays above 0.02% an hour for 8 hours`,
    `Long ${name} if it drops 6% in a day, take profit at +8%`,
  ];
}

const SUB = "₀₁₂₃₄₅₆₇₈₉";

/**
 * Tiny prices the way DEX screens write them: 0.00000309 → 0.0₅309 (five zeros after the point).
 * Keeps four significant digits and drops trailing zeros.
 */
export function tinyPrice(p: number): string {
  const a = Math.abs(p);
  const sign = p < 0 ? "−" : "";
  if (a >= 0.0001 || a === 0) return sign + a.toPrecision(4).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  const zeros = Math.floor(-Math.log10(a));
  const digits = Math.round(a * 10 ** (zeros + 4)).toString().replace(/0+$/, "") || "0";
  return `${sign}0.0${[...String(zeros)].map((d) => SUB[Number(d)]).join("")}${digits}`;
}

/** Price formatting for a market: cents for outcomes, sensible precision for everything else. */
export function priceFormatter(r: Pick<MarketListing, "product"> | null | undefined): (p: number) => string {
  if (r?.product === "predictions") return (p) => `${(p * 100).toFixed(1)}¢`;
  return (p) => {
    const a = Math.abs(p);
    if (a >= 10_000) return p.toLocaleString("en-US", { maximumFractionDigits: 0 });
    if (a >= 1) return p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: a >= 100 ? 2 : 3 });
    return tinyPrice(p);
  };
}

/** The smallest price step worth showing on a chart axis, so ticks never repeat a label. */
export function chartMinMove(product: string | undefined, maxPrice: number): number {
  if (product === "predictions") return 0.001;
  if (!(maxPrice > 0)) return 0.01;
  return 10 ** (Math.floor(Math.log10(maxPrice)) - 3);
}

const VENUES: Record<string, string> = { phoenix: "Phoenix", jupiter: "Jupiter", polymarket: "Polymarket", solana: "Solana" };
/** "phoenix" → "Phoenix"; unknown venues get a capital first letter. */
export function venueName(v: string | null | undefined): string {
  if (!v) return "";
  return VENUES[v.toLowerCase()] ?? v.replace(/^./, (c) => c.toUpperCase());
}
