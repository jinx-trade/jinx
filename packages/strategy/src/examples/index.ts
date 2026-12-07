import { defineStrategy } from "../validate.ts";
import type { Strategy } from "../strategy.ts";

/**
 * Example strategies for what Jinx trades: perps and prediction markets. They double as few-shot
 * examples for the thesis → graph model. `examples` is what the library offers; the fixtures at the
 * end (a Solana token, Papertrade) only keep the engine's older paths under test.
 *
 * Mint addresses and market ids below are placeholders, not real assets.
 */

export const PUMP_MINT = "PumpExampLeMint11111111111111111111111111111";

/** Perps: a 20× ETH breakout while funding is still cheap (the crowd isn't long yet). */
export const ethBreakout = defineStrategy({
  schemaVersion: 1,
  id: "eth-breakout-20x",
  name: "ETH Breakout 20×",
  thesis: "Open a 20× ETH long if ETH breaks $1,600 while funding stays under 0.01% an hour.",
  tags: ["perps"],
  risk: { maxLeverage: 20 },
  signals: [
    { id: "eth_px", kind: "price", params: { instrument: { kind: "perp", venue: "phoenix", symbol: "ETH" } } },
    { id: "eth_funding", kind: "funding", params: { instrument: { kind: "perp", venue: "phoenix", symbol: "ETH" } } },
  ],
  triggers: [
    {
      id: "breakout",
      when: {
        op: "and",
        args: [
          { op: "gt", left: { ref: "eth_px.price" }, right: { value: 1600 } },
          { op: "lt", left: { ref: "eth_funding.rate_1h_pct" }, right: { value: 0.01 } },
        ],
      },
      maxFires: 1,
    },
  ],
  actions: [
    {
      id: "long_eth",
      type: "open",
      on: ["breakout"],
      instrument: { kind: "perp", venue: "phoenix", symbol: "ETH" },
      side: "long",
      size: { unit: "usd", value: 50 },
      leverage: 20,
      reentry: "never",
      exits: { stopLoss: { positionPct: 20 }, takeProfit: { positionPct: 50 } },
    },
  ],
});

/** Macro: Fed cut odds crossing up while the 2Y falls → buy YES, long BTC and gold. */
export const fedPivot = defineStrategy({
  schemaVersion: 1,
  id: "fed-pivot",
  name: "Fed cut odds",
  thesis: "Bonds are pricing a rate cut before the odds are. When cut odds pass 65% while the 2-year yield falls, buy YES and get long BTC and gold.",
  tags: ["predictions", "perps"],
  signals: [
    { id: "cut_odds", kind: "odds", label: "Fed cut odds", params: { instrument: { kind: "outcome", venue: "jupiter", market: "fomc-dec-2026-cut", outcome: "YES", question: "Fed Decision in December? · 25 bps decrease" } } },
    { id: "us2y", kind: "macro", label: "US 2-year yield", params: { series: "US2Y" } },
    { id: "btc", kind: "price", params: { instrument: { kind: "perp", venue: "phoenix", symbol: "BTC" } } },
  ],
  triggers: [
    {
      id: "pivot",
      when: {
        op: "and",
        args: [
          { op: "crosses_above", left: { ref: "cut_odds.prob" }, right: { value: 0.65 } },
          { op: "lt", left: { ref: "us2y.change_5d" }, right: { value: -0.1 } },
        ],
      },
    },
    { id: "pivot_off", when: { op: "lt", left: { ref: "cut_odds.prob" }, right: { value: 0.4 } } },
  ],
  actions: [
    {
      id: "buy_cut",
      type: "open",
      on: ["pivot"],
      instrument: { kind: "outcome", venue: "jupiter", market: "fomc-dec-2026-cut", outcome: "YES", question: "Fed Decision in December? · 25 bps decrease" },
      side: "long",
      size: { unit: "pct_equity", value: 5 },
      exits: { takeProfit: { prob: 0.9 } },
    },
    {
      id: "long_btc",
      type: "open",
      on: ["pivot"],
      instrument: { kind: "perp", venue: "phoenix", symbol: "BTC" },
      side: "long",
      size: { unit: "pct_equity", value: 8 },
      leverage: 2,
      exits: { takeProfit: { positionPct: 28 }, stopLoss: { positionPct: 10 } },
    },
    {
      id: "long_gold",
      type: "open",
      on: ["pivot"],
      instrument: { kind: "perp", venue: "phoenix", symbol: "GOLD", assetClass: "commodity" },
      side: "long",
      size: { unit: "pct_equity", value: 8 },
      leverage: 3,
      exits: { takeProfit: { positionPct: 18 }, stopLoss: { positionPct: 6 } },
    },
    { id: "exit_all", type: "close", on: ["pivot_off"], target: "all" },
  ],
});

/** Funding: fade a crowded SOL long, re-enter after each close. */
export const crowdedFade = defineStrategy({
  schemaVersion: 1,
  id: "crowded-fade",
  name: "Crowded Fade",
  thesis: "When SOL longs get crowded, with funding high and open interest far above normal, short it with a tight stop.",
  tags: ["perps"],
  signals: [{ id: "sol_funding", kind: "funding", params: { instrument: { kind: "perp", venue: "phoenix", symbol: "SOL" } } }],
  triggers: [
    {
      id: "crowded",
      when: {
        op: "and",
        args: [
          { op: "gt", left: { ref: "sol_funding.rate_8h_pct" }, right: { value: 0.1 } },
          { op: "gt", left: { ref: "sol_funding.oi_zscore_30d" }, right: { value: 2 } },
        ],
      },
      forMinutes: 60,
      cooldownMinutes: 1_440,
    },
    { id: "normalised", when: { op: "lt", left: { ref: "sol_funding.rate_8h_pct" }, right: { value: 0.02 } } },
  ],
  actions: [
    {
      id: "short_sol",
      type: "open",
      on: ["crowded"],
      instrument: { kind: "perp", venue: "phoenix", symbol: "SOL" },
      side: "short",
      size: { unit: "pct_equity", value: 8 },
      leverage: 2,
      reentry: "after_close",
      exits: { takeProfit: { positionPct: 18 }, stopLoss: { positionPct: 8 } },
    },
    { id: "exit_sol", type: "close", on: ["normalised"], target: { instrument: { kind: "perp", venue: "phoenix", symbol: "SOL" } } },
  ],
});

/** Sentiment: the whole market at extreme fear → small, leveraged longs on the majors. */
export const buyThePanic = defineStrategy({
  schemaVersion: 1,
  id: "buy-the-panic",
  name: "Buy the panic",
  thesis: "When the Fear & Greed Index hits 20, the market is scared. Open 20× longs on ETH and BTC with $100 each.",
  tags: ["perps"],
  risk: { maxLeverage: 20 },
  signals: [{ id: "fear_greed", kind: "macro", label: "Crypto Fear & Greed", params: { series: "FEAR_GREED" } }],
  triggers: [{ id: "extreme_fear", when: { op: "lte", left: { ref: "fear_greed.value" }, right: { value: 20 } }, maxFires: 1 }],
  actions: [
    { id: "long_eth", type: "open", on: ["extreme_fear"], instrument: { kind: "perp", venue: "phoenix", symbol: "ETH" }, side: "long", size: { unit: "usd", value: 100 }, leverage: 20, exits: {} },
    { id: "long_btc", type: "open", on: ["extreme_fear"], instrument: { kind: "perp", venue: "phoenix", symbol: "BTC" }, side: "long", size: { unit: "usd", value: 100 }, leverage: 20, exits: {} },
  ],
});

/** A Jupiter prediction market on the 2026-27 NBA champion, the Spurs' YES side. */
const SPURS_TITLE = { kind: "outcome", venue: "jupiter", market: "nba-2027-champion-spurs", outcome: "YES", question: "NBA: 2027 Champion · San Antonio Spurs" } as const;

/** Prediction markets: a strong start to the season, once the title odds start to agree → buy YES. */
export const spursHotStart = defineStrategy({
  schemaVersion: 1,
  id: "spurs-hot-start",
  name: "Back a hot start",
  thesis: "If the Spurs win at least 10 of their first 15 games and their title odds pass 25%, put $1,000 on them winning the NBA title. Sell if the odds drop below 15%.",
  tags: ["predictions"],
  risk: { maxPositionPct: 100, maxTotalExposurePct: 100 },
  signals: [
    { id: "spurs", kind: "sports", label: "Spurs record (NBA)", params: { league: "nba", team: "Spurs" } },
    { id: "title_odds", kind: "odds", label: "Spurs title odds", params: { instrument: SPURS_TITLE } },
  ],
  triggers: [
    {
      id: "hot_start",
      label: "10+ wins in the first 15 games, odds above 25%",
      when: {
        op: "and",
        args: [
          { op: "gte", left: { ref: "spurs.games_played" }, right: { value: 15 } },
          { op: "gte", left: { ref: "spurs.wins" }, right: { value: 10 } },
          { op: "gt", left: { ref: "title_odds.prob" }, right: { value: 0.25 } },
        ],
      },
      maxFires: 1,
    },
    { id: "fade", label: "Odds back under 15%", when: { op: "lt", left: { ref: "title_odds.prob" }, right: { value: 0.15 } } },
  ],
  actions: [
    { id: "buy_yes", type: "open", on: ["hot_start"], instrument: SPURS_TITLE, side: "long", size: { unit: "usd", value: 1000 }, exits: {} },
    { id: "sell_yes", type: "close", on: ["fade"], target: { instrument: SPURS_TITLE } },
  ],
});

/** Weather: a Chicago cold snap (more heating demand) → long crude oil. A fixture: not offered in the library. */
export const coldSnap = defineStrategy({
  schemaVersion: 1,
  id: "cold-snap",
  name: "Cold snap in Chicago",
  thesis: "A colder week in the Midwest means more heating and more demand for oil. Long WTI crude when Chicago's forecast drops 5°C.",
  tags: ["weather", "commodities"],
  signals: [{ id: "chicago", kind: "forecast", params: { source: "weather", series: "temp:Chicago" } }],
  triggers: [{ id: "cold", when: { op: "lte", left: { ref: "chicago.change_7d" }, right: { value: -5 } } }],
  actions: [
    {
      id: "long_oil",
      type: "open",
      on: ["cold"],
      instrument: { kind: "perp", venue: "phoenix", symbol: "WTIOIL", assetClass: "commodity" },
      side: "long",
      size: { unit: "usd", value: 100 },
      leverage: 2,
      exits: { stopLoss: { positionPct: 10 }, takeProfit: { positionPct: 20 } },
    },
  ],
});

/** The sky: long BTC from each new moon to the full moon that follows. A fixture: not offered in the library. */
export const moonCycle = defineStrategy({
  schemaVersion: 1,
  id: "btc-new-moon",
  name: "New moon, full moon",
  thesis: "Long BTC 3× with $50 at every new moon and close at the full moon, with a 10% stop.",
  tags: ["sky", "perps"],
  risk: { maxLeverage: 3 },
  signals: [{ id: "sky", kind: "sky", label: "The moon", params: {} }],
  triggers: [
    { id: "new_moon", label: "New moon", when: { op: "is", ref: "sky.new_moon", value: true }, cooldownMinutes: 1440 },
    { id: "full_moon", label: "Full moon", when: { op: "is", ref: "sky.full_moon", value: true } },
  ],
  actions: [
    { id: "long_btc", type: "open", on: ["new_moon"], instrument: { kind: "perp", venue: "phoenix", symbol: "BTC" }, side: "long", size: { unit: "usd", value: 50 }, leverage: 3, reentry: "after_close", exits: { stopLoss: { pct: 10 } } },
    { id: "close_btc", type: "close", on: ["full_moon"], target: "all" },
  ],
});

export const examples: Strategy[] = [ethBreakout, buyThePanic, spursHotStart, fedPivot, crowdedFade];

/* ---------------- test fixtures (not offered in the library) ---------------- */

/** Solana token: price level + buyers in control + locked liquidity. */
export const pumpMomentum = defineStrategy({
  schemaVersion: 1,
  id: "pump-momentum",
  name: "PUMP dip, buyers in control",
  thesis: "Buy $PUMP when it drops to 0.004 while buyers still outnumber sellers and the liquidity is locked.",
  tags: ["solana", "tokens"],
  signals: [
    { id: "pump_px", kind: "price", params: { instrument: { kind: "token", chain: "solana", mint: PUMP_MINT, symbol: "PUMP" } } },
    { id: "pump_chain", kind: "token_onchain", params: { mint: PUMP_MINT } },
  ],
  triggers: [
    {
      id: "entry",
      label: "Dip with buyers in control",
      when: {
        op: "and",
        args: [
          { op: "lte", left: { ref: "pump_px.price" }, right: { value: 0.004 } },
          { op: "gt", left: { ref: "pump_chain.buy_sell_ratio_1h" }, right: { value: 1.5 } },
          { op: "is", ref: "pump_chain.lp_locked", value: true },
        ],
      },
      forMinutes: 5,
    },
    { id: "dev_dump", when: { op: "gt", left: { ref: "pump_chain.dev_sold_pct" }, right: { value: 20 } } },
    { id: "sellers_take_over", when: { op: "lt", left: { ref: "pump_chain.buy_sell_ratio_1h" }, right: { value: 0.7 } }, forMinutes: 30 },
  ],
  actions: [
    {
      id: "buy_pump",
      type: "open",
      on: ["entry"],
      instrument: { kind: "token", chain: "solana", mint: PUMP_MINT, symbol: "PUMP" },
      side: "long",
      size: { unit: "native", value: 0.5 },
      order: { maxPriceImpactBps: 200 },
      exits: { takeProfit: { pct: 40 }, stopLoss: { pct: 20 }, timeExitHours: 48 },
    },
    { id: "alert_entry", type: "notify", on: ["entry"], channel: "telegram", message: "PUMP entry conditions met: buying 0.5 SOL." },
    { id: "exit_pump", type: "close", on: ["dev_dump", "sellers_take_over"], target: { instrument: { kind: "token", chain: "solana", mint: PUMP_MINT, symbol: "PUMP" } } },
  ],
});

/**
 * Papertrade: farm PAPER hedged, in rounds. A 100× BTC long and a 100× BTC short on Papertrade at
 * once ($10 each, $1,000 positions): they cancel out. A move of about 1% busts one of them, whichever
 * way BTC goes, and its $10 loss earns PAPER; the other is closed at once with about as much gain,
 * less Papertrade's haircut and 2%. Then the next round opens (at most one every 3 minutes). Up to 30
 * rounds, and the day stops after half the budget is spent.
 */
const PT_BTC = { kind: "synth", venue: "papertrade", symbol: "BTC" } as const;
export const farmPaper = defineStrategy({
  schemaVersion: 1,
  id: "farm-paper-btc",
  name: "Farm PAPER, hedged",
  thesis: "Farm PAPER on Papertrade without betting on BTC: a 100× BTC long and a 100× BTC short at once, round after round.",
  tags: ["papertrade", "hedge", "farm"],
  risk: { maxLeverage: 100, maxPositionPct: 100, maxTotalExposurePct: 10_000, maxDailyLossPct: 50 },
  signals: [{ id: "legs", kind: "position", label: "Papertrade BTC legs", params: { instrument: PT_BTC } }],
  triggers: [
    { id: "round", label: "No leg is open", when: { op: "eq", left: { ref: "legs.count" }, right: { value: 0 } }, cooldownMinutes: 3, maxFires: 30 },
    { id: "one_left", label: "One leg is gone", when: { op: "eq", left: { ref: "legs.count" }, right: { value: 1 } } },
  ],
  actions: [
    { id: "pt_long", on: ["round"], type: "open", label: "Long BTC 100×", instrument: PT_BTC, side: "long", size: { unit: "usd", value: 10 }, leverage: 100, reentry: "after_close" },
    { id: "pt_short", on: ["round"], type: "open", label: "Short BTC 100×", instrument: PT_BTC, side: "short", size: { unit: "usd", value: 10 }, leverage: 100, reentry: "after_close" },
    { id: "close_other", on: ["one_left"], type: "close", target: "all" },
  ],
});

