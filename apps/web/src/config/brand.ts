/**
 * Brand config: the name, copy and links used across the site. Change them here.
 */
// The address the site is served from: NEXT_PUBLIC_SITE_URL at build time, else the public demo.
// Set it once Jinx has its own domain. The API's twin is JINX_APP_URL (apps/api/src/lib/brand.ts).
const url = (process.env.NEXT_PUBLIC_SITE_URL?.trim() || "https://jinx-eight.vercel.app").replace(/\/$/, "");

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
