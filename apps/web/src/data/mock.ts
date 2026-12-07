/**
 * The landing page's market showcase: one example strategy per row. Every example only uses data
 * Jinx reads live (prices, funding, liquidations, prediction-market odds, rates, sports results).
 */

export interface CompiledLine {
  signal: string;
  trigger: string;
  action: string;
}

export interface ProductMarket {
  venue: string;
  thesis: string;
  graph: CompiledLine;
}

export interface Product {
  id: "perps" | "predictions" | "both" | "alerts";
  name: string;
  venues: string[];
  status: "live" | "soon";
  markets: ProductMarket[];
}

export const products: Product[] = [
  {
    id: "perps",
    name: "Perps",
    venues: ["Phoenix"],
    status: "live",
    markets: [
      {
        venue: "Phoenix, on Solana",
        thesis: "If the Fear & Greed Index hits 20, open a 20× long on ETH and on BTC with $100 each.",
        graph: { signal: "Crypto Fear & Greed Index", trigger: "20 or lower", action: "Long ETH and BTC at 20×, $100 each" },
      },
    ],
  },
  {
    id: "predictions",
    name: "Prediction markets",
    venues: ["Jupiter"],
    status: "live",
    markets: [
      {
        venue: "Jupiter, on Solana",
        thesis: "Bonds are pricing a Fed cut before the odds are.",
        graph: { signal: "2-year yield and the Fed cut odds", trigger: "Yield down 10 bp in 5 days, odds under 70%", action: "Buy YES, up to 70¢" },
      },
    ],
  },
  {
    id: "both",
    name: "Both in one rule",
    venues: ["Phoenix", "Jupiter"],
    status: "live",
    markets: [
      {
        venue: "Odds on Jupiter, the trade on Phoenix",
        thesis: "If the odds of a Fed cut pass 60%, go long BTC 2× with $100.",
        graph: { signal: "Fed cut odds", trigger: "Above 60%", action: "Long BTC at 2× with $100, stop at −10%" },
      },
    ],
  },
  {
    id: "alerts",
    name: "Alerts only",
    venues: ["Telegram"],
    status: "live",
    markets: [
      {
        venue: "Telegram, no money moves",
        thesis: "Tell me when SOL funding stays above 0.02% an hour for 8 hours.",
        graph: { signal: "SOL funding", trigger: "Above 0.02% an hour for 8 hours", action: "Send me a message" },
      },
    ],
  },
];
