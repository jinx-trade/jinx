/**
 * Brand config: the name, copy and links used across the site. Change them here.
 */
// TODO: switch to the Jinx domain once one is bought (jinx.trade is a candidate, not owned yet).
// This is still the address the site is served from. Keep in step with apps/api/src/lib/brand.ts.
const url = "https://weft.fi";

export const brand = {
  name: "Jinx",
  tagline: "Trading rules in plain English, run on Solana.",
  description:
    "Write a trading rule in plain English. Jinx checks it with you, replays it on past prices, then runs it from your own wallet: perps on Phoenix, prediction markets on Jupiter, on Solana.",
  url,
  domain: new URL(url).host,
  chain: "Solana",
  /** The hackathon Jinx is entered in. Mentioned quietly in the masthead and footer. */
  hackathon: {
    name: "Perps and Prediction Markets Hackathon",
    /** How the site credits it, in the hero dateline and the footer. */
    line: "Built for the Perps and Prediction Markets Hackathon on Solana",
    url: "https://hackathons.solana.com/hackathons/perps-and-prediction-markets",
    month: "December 2026",
  },
} as const;
