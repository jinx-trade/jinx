import { describe, expect, it } from "vitest";
import { scopeProblems, type Strategy } from "@jinx/strategy";
import type { Catalog, MarketListing } from "@jinx/venues";
import { GenerationError } from "../src/ai/generate.ts";
import { templateStrategy } from "../src/ai/template.ts";

/* Real market names, as Phoenix and Jupiter list them. */
const perp = (symbol: string, price: number, name: string, maxLeverage: number, assetClass = "crypto"): MarketListing =>
  ({ product: "perps", instrument: { kind: "perp", venue: "phoenix", symbol, assetClass }, instrumentKey: `phx:perp:${symbol}`, label: symbol, name, price, maxLeverage, venue: "phoenix" }) as MarketListing;
const outcome = (question: string, price: number, venue = "jupiter", closeTime = "2099-01-01T00:00:00.000Z"): MarketListing =>
  ({ product: "predictions", instrument: { kind: "outcome", venue, market: question, outcome: "YES", question }, instrumentKey: `${venue}:${question}`, label: `${question} · YES`, name: question.split(" · ")[0], price, meta: { closeTime }, venue }) as MarketListing;
const YEAR = new Date().getUTCFullYear();
const PERPS = [perp("BTC", 45_353, "Bitcoin", 40), perp("SOL", 57.42, "Solana", 25), perp("ETH", 1_474, "Ethereum", 25), perp("NVDA", 180, "NVIDIA", 20, "equity"), perp("NEAR", 2, "NEAR Protocol", 10)];
const ODDS = [
  outcome("NBA: 2027 Champion · San Antonio Spurs", 0.265),
  outcome("NBA: 2027 Champion · Boston Celtics", 0.135),
  outcome("Spurs vs. Nets · Spurs", 0.825),
  outcome("Fed Decision in January? · 25 bps decrease", 0.0045, "jupiter", "2098-01-28T00:00:00.000Z"),
  outcome("Fed Decision in January? · 50+ bps decrease", 0.0055, "jupiter", "2098-01-28T00:00:00.000Z"),
  outcome("Fed Decision in January? · No change", 0.145, "jupiter", "2098-01-28T00:00:00.000Z"),
  outcome("Fed Decision in March? · 25 bps decrease", 0.1, "jupiter", "2098-03-28T00:00:00.000Z"),
  outcome("How many Fed rate cuts in 2026? · 0 (0 bps)", 0.99),
  outcome("Fed emergency rate cut before 2027? · Yes", 0.01, "jupiter", "2027-01-01T00:00:00.000Z"),
  outcome(`What price will Bitcoin hit in ${YEAR}? · ↑ 60,000`, 0.2),
  outcome(`What price will Bitcoin hit in ${YEAR}? · ↓ 40,000`, 0.22),
  outcome("Will the ETF pass?", 0.4, "polymarket"),
];
const catalog: Catalog = { list: async (product) => (product === "perps" ? PERPS : product === "predictions" ? ODDS : []) };

const draft = (t: string) => templateStrategy(t, catalog);
const opens = (s: Strategy) => s.actions.flatMap((a) => (a.type === "open" ? [a] : []));
const when = (s: Strategy, id = "entry") => JSON.stringify(s.triggers.find((t) => t.id === id)?.when);

describe("words to strategy without the AI", () => {
  it("keeps the side, leverage, amount, direction, threshold and stop exactly as written", async () => {
    const { strategy: s } = await draft("Long SOL 3x with $100 if it drops 4% in a day. 10% stop.");
    expect(opens(s)).toHaveLength(1);
    expect(opens(s)[0]).toMatchObject({ side: "long", leverage: 3, size: { unit: "usd", value: 100 }, instrument: { symbol: "SOL" } });
    expect(opens(s)[0]!.exits).toEqual({ stopLoss: { positionPct: 10 } });
    expect(s.triggers[0]!.when).toEqual({ op: "lte", left: { ref: "sol_price.change_24h_pct" }, right: { value: -4 } });
    expect(s.risk.maxPositionPct).toBe(100);
  });

  it("adds nothing that wasn't asked for", async () => {
    const { strategy: s } = await draft("long ETH now");
    expect(opens(s)[0]).toMatchObject({ leverage: 1, size: { unit: "pct_equity", value: 100 }, exits: {} });
    expect(s.triggers).toHaveLength(1);
    expect(s.triggers[0]!.maxFires).toBe(1);
  });

  // Every idea the site and the app offer to try, plus common ways to say the same.
  const reads: [string, Partial<Record<"side" | "leverage", unknown>> & { usd?: number }, RegExp, object?][] = [
    ["Long SOL 3x with $100 now. 10% stop.", { side: "long", leverage: 3, usd: 100 }, /sol_price\.price.*"value":0/, { stopLoss: { positionPct: 10 } }],
    ["Open a 20x ETH long with $50 if ETH breaks $1,600 and funding stays under 0.01% an hour. 20% stop.", { side: "long", leverage: 20, usd: 50 }, /"gte".*eth_price\.price.*1600.*"lt".*rate_1h_pct.*0\.01/, { stopLoss: { positionPct: 20 } }],
    ["Short BTC 2x with $100 if it falls 4% in a day and funding turns negative. Take profit at 6%.", { side: "short", leverage: 2, usd: 100 }, /"lte".*change_24h_pct.*-4.*"lt".*rate_1h_pct.*"value":0/, { takeProfit: { positionPct: 6 } }],
    ["Long SOL 3x with $100 if it breaks above its 20-day high", { side: "long", leverage: 3, usd: 100 }, /"gt".*sol_1d\.price.*sol_1d\.high_20/],
    ["Short ETH 2x when funding stays above 0.02% an hour for 8 hours", { side: "short", leverage: 2 }, /"gt".*rate_1h_pct.*0\.02/],
    ["Long BTC 5x with $200 if Fear & Greed drops to 20, 4% stop", { side: "long", leverage: 5, usd: 200 }, /"lte".*fear_greed\.value.*20/, { stopLoss: { positionPct: 4 } }],
    ["Long ETH 5× with $200 if it closes above its 50-day average and funding is under 0.01% an hour.", { side: "long", leverage: 5, usd: 200 }, /"gt".*eth_1d\.price.*sma_50.*"lt".*0\.01/],
    ["Short SOL 2× with $300 if it falls 6% in a day and funding turns positive. Stop at 3%.", { side: "short", leverage: 2, usd: 300 }, /"lte".*-6.*"gt".*rate_1h_pct/, { stopLoss: { positionPct: 3 } }],
    ["Short ETH 2× when it loses 5% in an hour and open interest is rising. Stop at 2%.", { side: "short", leverage: 2 }, /"lte".*change_1h_pct.*-5.*"gt".*oi_change_1h_pct/, { stopLoss: { positionPct: 2 } }],
    ["If BTC funding turns negative while the price holds above $43,500, go long 3× with $500. Stop at 4%.", { side: "long", leverage: 3, usd: 500 }, /"lt".*rate_1h_pct.*"gt".*btc_price\.price.*43500/, { stopLoss: { positionPct: 4 } }],
    ["Long SOL if it drops 6% in a day, take profit at +8%", { side: "long", leverage: 1 }, /-6/, { takeProfit: { positionPct: 8 } }],
    ["Long NVIDIA 2x if it rises 3% in a day, 5% trailing stop", { side: "long", leverage: 2 }, /"gte".*change_24h_pct.*3/, { trailingStopPct: 5 }],
    ["If BTC funding flips negative while it is up on the day, go long 3× with $500.", { side: "long", leverage: 3, usd: 500 }, /"lt".*rate_1h_pct.*"gt".*change_24h_pct.*"value":0/],
    ["long btc 2x if it drops 5% in 3 days", { side: "long", leverage: 2 }, /"lte".*change_n_pct.*-5/],
    ["Long SOL if the 4h RSI is below 30", { side: "long" }, /"lt".*sol_4h\.rsi_14.*30/],
    ["long ETH 20x if it breaks 2600", { side: "long", leverage: 20 }, /"gte".*2600/],
    ["Go long on SOL, 3x, $100, if it dips 8% in 24 hours", { side: "long", leverage: 3, usd: 100 }, /"lte".*-8/],
    ["When ETH hits $1,400 buy it with $200", { side: "long", usd: 200 }, /"lte".*eth_price\.price.*1400/],
    ["Long SOL 3x with $1.5k at $50", { side: "long", leverage: 3, usd: 1500 }, /"lte".*sol_price\.price.*50/],
    ["short SOL if it falls below $50. stop at $60", { side: "short" }, /"lt".*50/, { stopLoss: { price: 60 } }],
  ];
  it.each(reads)("%s", async (text, open, cond, exits) => {
    const { strategy: s } = await draft(text);
    const a = opens(s)[0]!;
    const { usd, ...rest } = open;
    expect(a).toMatchObject(rest);
    expect(a.size).toEqual(usd ? { unit: "usd", value: usd } : { unit: "pct_equity", value: 100 });
    expect(when(s)).toMatch(cond);
    expect(a.exits).toEqual(exits ?? {});
    expect(scopeProblems(s)).toEqual([]);
  });

  it("holds a condition for as long as asked", async () => {
    expect((await draft("Short ETH 2x when funding stays above 0.02% an hour for 8 hours")).strategy.triggers[0]!.forMinutes).toBe(480);
  });

  it("opens both trades when two are asked for, each with its own amount", async () => {
    const { strategy: s } = await draft("If the Fear & Greed index reaches 20, open a 20x long on ETH and a 20x long on BTC with $100 on each.");
    expect(opens(s).map((a) => [a.instrument.kind === "perp" && a.instrument.symbol, a.side, a.leverage, a.size])).toEqual([
      ["ETH", "long", 20, { unit: "usd", value: 100 }],
      ["BTC", "long", 20, { unit: "usd", value: 100 }],
    ]);
    await expect(draft("Long BTC and ETH with $100")).rejects.toThrow(/amount for each trade/);
  });

  const bets: [string, string, string, number | null, RegExp, RegExp | null][] = [
    ["Buy YES on a Fed cut at the next meeting with $50 if the odds drop below 40%. Sell if they pass 70%.", "Fed Decision in January? · 25 bps decrease", "YES", 50, /"lt".*odds\.prob.*0\.4/, /"gt".*odds\.prob.*0\.7/],
    ["If the odds of a Fed cut in March drop under 30%, buy YES with $150. Sell above 45%.", "Fed Decision in March? · 25 bps decrease", "YES", 150, /"lt".*0\.3/, /"gt".*0\.45/],
    ["If the odds of a Fed cut in January fall under 20%, buy NO with $100. Sell when they pass 35%.", "Fed Decision in January? · 25 bps decrease", "NO", 100, /"lt".*0\.2/, /"gt".*0\.35/],
    ["Buy YES on the Spurs winning the NBA title if the odds pass 25%", "NBA: 2027 Champion · San Antonio Spurs", "YES", null, /"gt".*0\.25/, null],
    [`Buy NO on Bitcoin falling to $40,000 this year if the odds pass 45%. Sell under 30%.`, `What price will Bitcoin hit in ${YEAR}? · ↓ 40,000`, "NO", null, /"gt".*0\.45/, /"lt".*0\.3/],
    ["Buy YES on “NBA: 2027 Champion · San Antonio Spurs” with $50 now, stop at 30%", "NBA: 2027 Champion · San Antonio Spurs", "YES", 50, /"value":0/, null],
    ["Buy YES on “Fed Decision in March? · 25 bps decrease” under 40¢, sell at 55¢", "Fed Decision in March? · 25 bps decrease", "YES", null, /"lt".*0\.4/, null],
  ];
  it.each(bets)("%s", async (text, market, side, usd, entry, exit) => {
    const { strategy: s } = await draft(text);
    expect(opens(s)[0]!.instrument).toMatchObject({ kind: "outcome", venue: "jupiter", market, outcome: side });
    if (usd) expect(opens(s)[0]!.size).toEqual({ unit: "usd", value: usd });
    expect(when(s)).toMatch(entry);
    if (exit) expect(when(s, "exit")).toMatch(exit);
    // The odds watched are always the chance of YES, whichever side is bought.
    expect(s.signals.filter((x) => x.kind === "odds").every((x) => (x.params as { instrument: { outcome: string } }).instrument.outcome === "YES")).toBe(true);
  });

  it("reads a hot start with the title odds, and who “them” is", async () => {
    const { strategy: s } = await draft("If the Spurs win at least 10 of their first 15 games and their title odds pass 25%, put $1,000 on them winning the NBA title. Sell if the odds drop below 15%.");
    expect(s.signals.map((x) => x.kind).sort()).toEqual(["odds", "sports"]);
    expect(when(s)).toMatch(/games_played.*15.*wins.*10.*prob.*0\.25/);
    expect(opens(s)[0]).toMatchObject({ size: { unit: "usd", value: 1000 }, instrument: { question: "NBA: 2027 Champion · San Antonio Spurs" } });
    expect(when(s, "exit")).toMatch(/"lt".*0\.15/);
  });

  it("trades a perp on a prediction market's odds", async () => {
    const { strategy: s } = await draft("When the odds of Bitcoin reaching $60,000 this year pass 25%, go long BTC 2× with $300.");
    expect(opens(s)[0]).toMatchObject({ side: "long", leverage: 2, instrument: { symbol: "BTC" } });
    expect(s.signals[0]!.params).toMatchObject({ instrument: { question: `What price will Bitcoin hit in ${YEAR}? · ↑ 60,000` } });
    const pm = await draft("Long BTC 2× if Polymarket's odds for “Will the ETF pass?” (Yes) pass 60%");
    expect(pm.strategy.signals[0]!.params).toMatchObject({ instrument: { venue: "polymarket" } });
  });

  it("makes an alert without a trade", async () => {
    const { strategy: s } = await draft("Alert me if the odds for “Will the ETF pass?” (Yes) move 10 points in a day");
    expect(s.actions.map((a) => a.type)).toEqual(["notify"]);
    expect(when(s)).toMatch(/"gte".*"abs".*change_24h_pp.*10/);
  });

  it("says how it read what was left open", async () => {
    expect((await draft("long btc 2x if it drops 5%")).rationale).toMatch(/over 24 hours/);
    expect((await draft("Buy YES on a Fed cut with $50")).rationale).toMatch(/next Fed meeting.*25 bps move only/);
    expect((await draft("Long SOL 3x with $100 now. 10% stop.")).rationale).toBe("");
  });

  // Anything it can't read in full is refused with the part it didn't get: never a guess.
  const refused: [string, RegExp][] = [
    ["hello world", /couldn’t read “hello world”/],
    ["NVDA rips into earnings", /couldn’t read/],
    ["Ape into $BONK before it rips", /couldn’t read/],
    ["Long SOL 3x with $100 if it breaks above yesterday's high", /yesterday's high/],
    ["Long SOL 3x with $100 if Elon tweets about it", /Elon tweets/],
    ["Long SOL 3x with $100 if it drops 4% in a day and volume doubles", /volume doubles/],
    ["Long SOL with a trailing stop", /trailing stop/],
    ["Long SOL 50x now", /SOL goes up to 25×/],
    ["Long ZZZZ 2x now", /“ZZZZ” isn’t a market on Phoenix/],
    ["Long SOL now. Short BTC now.", /one trade in each strategy/],
    ["Go long 3x if it drops 5% in a day", /which market/],
    ["Buy YES on Real Madrid winning La Liga with $20", /no open market/],
    ["Buy YES on a Fed cut in March with $2", /start at \$5/],
    ["Buy YES on a Fed cut in March if the odds jump 10 points in a day", /Use a level/],
    ["Long SOL now, sell if it drops 5%", /10% stop/],
    ["don't long SOL", /couldn’t read/],
    ["Long SOL unless BTC drops 5%", /unless/],
    ["Long SOL if it is not above $50", /not above/],
    ["Long SOL 3x if it drops 4% in a day but not if funding is negative", /but not/],
    ["Long SOL 3x with $100 every day", /every day/],
    ["Long SOL 3x with $100 now. Take profit at 10% and 20%.", /and 20%/],
    ["If SOL is above $50 and ETH is above $1,000 or BTC is above $40,000, go long SOL", /not both/],
  ];
  it.each(refused)("refuses: %s", async (text, why) => {
    const e = await draft(text).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(GenerationError);
    expect((e as Error).message).toMatch(why);
    expect((e as Error).message).toMatch(/Nothing was created/);
  });
});
