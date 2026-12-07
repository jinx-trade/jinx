# @jinx/web

The landing page and the app for Jinx, an agent that trades perps on Phoenix and prediction
markets on Jupiter, on Solana, from rules written in plain words.
Next.js 16 (App Router, static export) · TypeScript · Tailwind v4 · Motion.

## Run

```bash
npm run dev -w @jinx/web        # http://localhost:3000; the app reads the API at NEXT_PUBLIC_API_URL
npm run build -w @jinx/web      # static site in apps/web/out
```

Sign-in uses Privy (`NEXT_PUBLIC_PRIVY_APP_ID`, `NEXT_PUBLIC_PRIVY_CLIENT_ID`).

## Where things are

| What | Where |
| --- | --- |
| Landing page | `src/app/page.tsx`, `src/components/landing/*` |
| App pages (builder, runs, strategies, markets, leaderboard, wallets, settings) | `src/app/(app)/*` |
| Name, tagline, socials | `src/config/brand.ts` |
| Colours, type, motion | `src/app/globals.css` · `DESIGN.md` |
| Strategy graph renderer | `src/components/graph` |

Everything respects `prefers-reduced-motion`.
