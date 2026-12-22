/**
 * Brand config: the name, copy and links used across the site. Change them here.
 */
// The address the site is served from: NEXT_PUBLIC_SITE_URL at build time, else the public demo.
// Set it once Jinx has its own domain. The API's twin is JINX_APP_URL (apps/api/src/lib/brand.ts).
const url = (process.env.NEXT_PUBLIC_SITE_URL?.trim() || "https://jinx-eight.vercel.app").replace(/\/$/, "");

// The practice demo (same switch as IS_GUEST in lib/auth.tsx) has no wallets, so links to it don't promise them.
const practice = process.env.NEXT_PUBLIC_GUESTS === "1" && !process.env.NEXT_PUBLIC_PRIVY_APP_ID;

export const brand = {
  name: "Jinx",
  tagline: practice ? "Practice trading rules in plain English." : "Trading rules in plain English, run on Solana.",
  /** The link preview, rendered by scripts/og/render.mjs. */
  ogImage: practice ? "/og-practice.png" : "/og.png",
  description: practice
    ? "Write a trading rule in plain English. Jinx replays it on past prices and runs it with pretend money at real prices: perps on Phoenix, prediction markets on Jupiter."
    : "Write a trading rule in plain English. Jinx checks it with you, replays it on past prices, then runs it from your own wallet: perps on Phoenix, prediction markets on Jupiter, on Solana.",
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
