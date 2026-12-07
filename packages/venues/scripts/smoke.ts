/**
 * Live smoke test: hits the real public APIs and prints a compact summary.
 *   npm run smoke -w @jinx/venues
 * Exits non-zero if a product catalog is empty or a core quote/signal fails.
 */
import type { Instrument, Signal } from "@jinx/strategy";
import { SIGNAL_KINDS } from "@jinx/strategy";
import { createVenues, type MarketListing, type Product } from "../src/index.ts";

const v = createVenues({ timeoutMs: 20_000 });
const now = Date.now();
const failures: string[] = [];
const fmt = (x: unknown): string => {
  if (x == null) return "null";
  if (typeof x === "number") return Math.abs(x) >= 1000 ? Math.round(x).toLocaleString("en-US") : String(Math.round(x * 10_000) / 10_000);
  return String(x);
};
const t0 = Date.now();

console.log(`\n== Catalog (${new Date(now).toISOString()})`);
const listings: Partial<Record<Product, MarketListing[]>> = {};
for (const p of ["perps", "predictions"] as const) {
  try {
    const rows = await v.catalog.list(p, { limit: 200 });
    listings[p] = rows;
    if (!rows.length) failures.push(`catalog ${p} empty`);
    const top = rows
      .slice(0, 3)
      .map((r) => `${r.label.length > 48 ? r.label.slice(0, 47) + "…" : r.label} @ ${fmt(r.price)} (vol ${fmt(r.volume24hUsd)})`)
      .join(" | ");
    const venues = [...new Set(rows.map((r) => r.venue))].join("+");
    console.log(`${p.padEnd(12)} ${String(rows.length).padStart(3)} rows [${venues}]  ${top}`);
  } catch (e) {
    failures.push(`catalog ${p}: ${(e as Error).message}`);
    console.log(`${p.padEnd(12)} ERROR ${(e as Error).message}`);
  }
}
const search = await v.catalog.list("perps", { search: "nvda", limit: 5 });
console.log(`search "nvda" → ${search.map((r) => `${r.instrumentKey}`).join(", ")}`);

/* ---------------- pick instruments ---------------- */
const pick = (p: Product, f: (r: MarketListing) => boolean = () => true) => listings[p]?.find(f)?.instrument;

const btc: Instrument = { kind: "perp", venue: "phoenix", symbol: "BTC", assetClass: "crypto" };
const nvda = pick("perps", (r) => r.instrumentKey === "phx:perp:NVDA");
const jupOutcome = pick("predictions", (r) => r.venue === "jupiter");
console.log("\n== Quotes (mid | $10k buy fill, impact bps)");
for (const [name, inst] of [
  ["perp BTC", btc],
  ["perp NVDA", nvda],
  ["outcome JUP", jupOutcome],
] as const) {
  if (!inst) {
    console.log(`${name.padEnd(15)} (no instrument)`);
    continue;
  }
  try {
    const size = inst.kind === "outcome" ? 500 : 10_000;
    const [mid, sized] = await Promise.all([v.marketData.getQuote(inst), v.marketData.getQuote(inst, { side: "buy", sizeUsd: size })]);
    console.log(
      `${name.padEnd(15)} ${fmt(mid.price).padStart(12)} | $${size} fill ${fmt(sized.fillPrice)} impact ${fmt(sized.priceImpactBps)}bps${sized.depthExhausted ? " (book exhausted)" : ""}  [${sized.source}]`
    );
  } catch (e) {
    failures.push(`quote ${name}: ${(e as Error).message}`);
    console.log(`${name.padEnd(15)} ERROR ${(e as Error).message}`);
  }
}
const batch = await v.marketData.getQuotes([btc, ...(nvda ? [nvda] : [])]);
console.log(`getQuotes batch → ${[...batch.values()].map((q) => `${q.instrumentKey}=${fmt(q.price)}`).join(", ")}`);

/* ---------------- signals ---------------- */
console.log("\n== Signals");
const sig = (id: string, kind: string, params: unknown) => ({ id, kind, params }) as Signal;
const signals: Signal[] = [
  sig("btc_px", "price", { instrument: btc }),
  ...(nvda ? [sig("nvda_px", "price", { instrument: nvda })] : []),
  sig("sol_funding", "funding", { instrument: { kind: "perp", venue: "phoenix", symbol: "SOL", assetClass: "crypto" } }),
  sig("btc_liq", "liquidity", { instrument: btc }),
  ...(jupOutcome ? [sig("jup_odds", "odds", { instrument: jupOutcome })] : []),
  sig("nino", "forecast", { source: "noaa_cpc", series: "nino34_anomaly" }),
  sig("usdbrl", "macro", { series: "USDBRL" }),
  sig("us2y", "macro", { series: "US2Y" }),
  sig("fomc", "calendar", { event: "fomc" }),
  sig("nvda_er", "calendar", { event: "earnings", symbol: "NVDA" }),
  sig("upgrade", "calendar", { event: "custom", at: "2026-11-20T14:00:00Z" }),
  sig("sol_social", "social", { platform: "x", cashtags: ["SOL"], keywords: [], accounts: [] }),
  sig("claim", "post_match", { accounts: ["@federalreserve"], claim: "rates will be cut in December" }),
  sig("macro_news", "news", { query: "El Niño wheat" }),
  sig("nino_model", "model", { question: "Will NOAA declare El Niño conditions for DJF 2026–27?" }),
  ...(jupOutcome ? [sig("anchored_model", "model", { question: "Will it resolve YES?", instrument: jupOutcome })] : []),
];
const LIVE_REQUIRED = new Set(["btc_px", "sol_funding", "btc_liq", "nino", "usdbrl", "fomc"]);
for (const s of signals) {
  const snap = await v.signals.fetch(s, now);
  const mode = v.signals.modeOf(s.kind);
  const declared = Object.keys(SIGNAL_KINDS[s.kind].fields);
  const fields = snap ? declared.map((f) => `${f}=${fmt(snap.fields[f])}`).join(" ") : "null";
  if (!snap && LIVE_REQUIRED.has(s.id)) failures.push(`signal ${s.id} returned null`);
  const extra = snap ? Object.keys(snap.fields).filter((f) => !declared.includes(f)) : [];
  if (extra.length) failures.push(`signal ${s.id} has undeclared fields ${extra.join(",")}`);
  console.log(`${s.kind.padEnd(13)} ${(mode ?? "-").padEnd(9)} ${s.id.padEnd(14)} ${fields}`);
}

console.log(`\nHTTP: ${JSON.stringify(v.ctx.http.stats)}  elapsed ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (failures.length) {
  console.log(`\nFAILURES (${failures.length}):\n - ${failures.join("\n - ")}`);
  process.exit(1);
}
console.log("\nsmoke OK");
