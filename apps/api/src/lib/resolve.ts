import type { Strategy } from "@jinx/strategy";
import type { Catalog, MarketListing } from "@jinx/venues";

/**
 * The bundled example strategies use placeholder mints and market ids (they
 * are test fixtures). For the live library we replace those placeholders with
 * real instruments found through the catalog, so seeded strategies produce
 * live signals when deployed. Anything that can't be resolved is left as-is.
 */

const norm = (x: string | undefined) => (x ?? "").replace(/^\$+/, "").toUpperCase();
const words = (x: string) => new Set(x.toLowerCase().match(/[a-z0-9+]+/g)?.filter((w) => w.length > 1 && !["in", "on", "the", "of", "will", "by"].includes(w)) ?? []);
/** How much of the wanted question a listing's label covers (0 to 1). */
const overlap = (want: string, label: string) => {
  const a = words(want);
  const b = words(label);
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return a.size ? n / a.size : 0;
};

async function search(catalog: Catalog, product: Parameters<Catalog["list"]>[0], q: string): Promise<MarketListing[]> {
  try {
    return await catalog.list(product, { search: q, limit: 20 });
  } catch {
    return [];
  }
}

export async function resolvePlaceholders(s: Strategy, catalog: Catalog): Promise<{ strategy: Strategy; replaced: string[] }> {
  let json = JSON.stringify(s);
  const replaced: string[] = [];

  // Placeholder prediction markets: search by question text, prefer YES outcomes.
  const outcomes = new Map<string, { question?: string; outcome: string }>();
  for (const sig of s.signals) {
    const p = sig.params as { instrument?: { kind: string; market: string; outcome: string; question?: string } };
    if (p.instrument?.kind === "outcome") outcomes.set(p.instrument.market, p.instrument);
  }
  for (const a of s.actions) if (a.type === "open" && a.instrument.kind === "outcome") outcomes.set(a.instrument.market, outcomes.get(a.instrument.market) ?? a.instrument);
  for (const [market, info] of outcomes) {
    // A question like "Fed Decision in December? · 25 bps decrease" searches for its event and
    // then picks the listing whose label covers the whole question best.
    const q = info.question ?? market.replace(/-/g, " ");
    const hits = (await search(catalog, "predictions", q.split(" · ")[0]!)).filter((r) => r.instrument.kind === "outcome" && norm(r.instrument.outcome) === norm(info.outcome));
    const best = (venue: string) =>
      hits
        .filter((r) => r.instrument.kind === "outcome" && r.instrument.venue === venue)
        .map((r) => ({ r, score: overlap(q, r.label) }))
        .filter((x) => x.score >= 0.75)
        .sort((x, y) => y.score - x.score)[0]?.r;
    // Jupiter's markets first: they are the ones Jinx can trade. Polymarket odds are watch-only.
    const hit = best("jupiter") ?? best("polymarket");
    if (hit?.instrument.kind === "outcome") {
      const real = hit.instrument;
      json = json.replace(new RegExp(`"market":"${market}","outcome":"${info.outcome}"`, "g"), `"market":"${real.market}","outcome":"${real.outcome}"`);
      json = json.replace(new RegExp(`"venue":"(hyperliquid|jupiter|polymarket)","market":"${real.market}"`, "g"), `"venue":"${real.venue}","market":"${real.market}"`);
      replaced.push(`${market} → ${real.market}`);
    }
  }
  return { strategy: JSON.parse(json) as Strategy, replaced };
}
