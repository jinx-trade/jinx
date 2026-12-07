# Market logos

`<SYMBOL>.webp`: the logo Phoenix publishes for each perp market, from `metadata.logoUri` in
https://perp-api.phoenix.trade/v1/view/exchange/markets (files on phoenixcdn.trade). Rendered
by `scripts/market-logos.mjs` to 96px round WebP; marks drawn on a transparent ground keep it and
get a soft disc of their own colour on the site.

`flags/GB.webp`, `flags/EU.webp`, `flags/JP.webp`: Phoenix's logos for GBPUSD, EURUSD and USDJPY
(the base currency's flag). `flags/US.webp`: the US flag, drawn by the script. FX pairs show the
two flags overlapping.

The symbols that exist are listed in `apps/web/src/components/ui/market-logos.ts`, written by the
same script. Run `node scripts/market-logos.mjs` again when Phoenix lists new markets.

Prediction markets use the event image Jupiter returns with each market (loaded from its own
host), shown as a small rounded square.
