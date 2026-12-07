# Jinx, design notes

Jinx turns a trading rule written in plain English into orders: perps on Phoenix, prediction
markets on Jupiter, on Solana. The look should read like a well-made financial tool, not a
launch page. If a choice could appear on any AI landing page, it is the wrong choice.

## Type

One family: **Archivo** (variable, `wdth` 62 to 125, `wght` 100 to 900), loaded in `layout.tsx`
as `--font-grotesk`. Hierarchy comes from width, not from a second face.

- `.display` headlines: width 116%, weight 520, tracking -0.035em, line-height 1.
- `.wide` subheads and step names: width 112%.
- `.folio` small labels: width 84%, muted. Sentence case, never numbered.
- Body: normal width, 15 to 17px.
- Numbers: tabular figures everywhere (`font-variant-numeric: tabular-nums` on body).
  Archivo keeps commas and periods narrow under `tnum`, which is why it was picked.
- Mono (`ui-monospace`) only for wallet addresses, signatures and keyboard hints.

Do not use: Inter, Geist, Space Grotesk, Syne, Unbounded, Bricolage, JetBrains Mono, IBM Plex,
Space Mono, or any serif display face.

## Colour

- Paper `#F4F2ED`, card `#F9F8F5`, ink `#171613`, ink-2 and muted greys, hairlines `--line`.
- One accent, **rubric** vermilion: `#C4401C` light, `#F0693F` dark. It means exactly two
  things: words that become rules, and the moment an order is placed. Nothing else is rubric.
- Green and red only for gain and loss, long and short.
- Dark mode is its own set of warm darks (`#12110F` ground), not an inversion.
- No gradients, glows, glass, blur, neon or shadows used as decoration.

## Shape and grid

- 12 columns from `sm`, 4 on phones, max width 1320px (`wrap` and `grid` in `landing/Section.tsx`).
- Radius 3px for controls, 4px for cards, 6px for sheets. Nothing pill-shaped except status dots.
- Sections are separated by a full ink rule; inside them, hairlines.
- Section heads: headline left, short lead to the right on desktop. No eyebrows, no numbers.

## Motion

Two signature pieces, both physical and slow:

1. **The hero sheet** (`landing/Manuscript.tsx`): a rule types itself, its phrases underline
   in rubric as Jinx reads them, the rules spring into a list, the market line draws until the
   condition holds, and "Order placed" springs in with the run log. It alternates between a
   Phoenix perps rule and a Jupiter odds rule, using live prices when the API answers.
2. **Live ticks**: prices and odds in the hero dateline and the Markets tables wash briefly
   when they change.

Springs: `{ stiffness: 170, damping: 24 }` in motion, `--ease-spring` in CSS (about 1.5%
overshoot). No reveal-on-scroll, no fade-up on blocks, no parallax, no smooth-scroll library.
Loops run only while visible. With `prefers-reduced-motion` everything shows its finished state.

## Partner logos

Phoenix, Jupiter and Solana use their own published files in `public/partners/`, a light and a
dark version each, switched with `.logo-light` and `.logo-dark`. Never redraw, recolour, crop
or put them in a badge. Sources: solana.com/branding, the Jupiter brand kit on developers.jup.ag,
and the files Phoenix serves on phoenix.trade.

## Copy

- Short, plain, specific. Concrete nouns: funding, odds, stop, wallet, order.
- No em or en dashes in sentences, no exclamation marks, no emoji, no hype words.
- No antithesis couplets ("Not X. Y.") and no dramatic fragments.
- Never claim users, volume, returns or partnerships that do not exist. Illustrations say so.
- The product is perps and prediction markets only. No tokens, launches, swaps, stocks,
  options, lending, liquidity or copy trading.
- The hackathon is mentioned once, quietly, in the hero dateline and the footer.

## Logo

- The mark is a black cat's head drawn as one silhouette on a 48 grid: the sides run straight up
  into the ears, the forehead is flat, the jaw is two quarter circles. Two slit pupils are cut
  through it (even-odd fill) and lean outward 14 degrees. Ink on paper, paper on dark, never rubric,
  never on a gradient, never with an outline or a shadow.
- The wordmark is "Jinx" in Archivo at width 125, weight 680, tracking -0.02em, as outlines.
- In the lockup the mark is 1.24 cap heights tall, centred on the cap height, 0.36 caps from the J.
- App icons and the small favicons put the paper head on an ink square. `favicon.svg` is the bare
  head and follows the browser's light or dark setting.
- Use `Logo`, `LogoMark` and `Wordmark` from `components/ui/Logo.tsx`; they draw in currentColor.

## Assets

- `public/og.png` is rendered from `scripts/og/og.html` with `node scripts/og/render.mjs`.
- Every logo file (favicons, app icons, `public/brand/*.svg`, the share-card lockup in
  `apps/api/assets/brand/`, and `components/ui/logo-paths.ts`) comes from `scripts/brand-assets.mjs`.
- Brand strings live in `src/config/brand.ts`.
