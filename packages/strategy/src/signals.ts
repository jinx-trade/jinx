import { z } from "zod";
import { Instrument, OutcomeInstrument, PerpInstrument, SolanaMint } from "./instruments.ts";

/**
 * Signals: data the strategy watches. Each signal kind declares its params and
 * the typed fields it produces. Triggers reference fields as `signalId.field`.
 *
 * Signals describe *what* to observe, never *where to fetch it*. Providers
 * (Phoenix, Jupiter, Polymarket, X…) are a runtime concern, so a strategy
 * stays portable and forkable.
 */

export type FieldType = "number" | "boolean";

export const Id = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,39}$/, "ids are lowercase snake_case, start with a letter, max 40 chars");

const Handle = z.string().regex(/^@?[A-Za-z0-9_]{1,15}$/, "must be an X handle");

/** Registry: params schema + output fields + description (the description is shown to the LLM). */
export const SIGNAL_KINDS = {
  price: {
    description: "Last price and recent changes for any instrument.",
    params: z.object({ instrument: Instrument }),
    fields: {
      price: "number",
      change_5m_pct: "number",
      change_1h_pct: "number",
      change_24h_pct: "number",
      volume_24h_usd: "number",
    },
  },
  indicator: {
    description:
      "Technical indicators on an instrument's price bars, the same as on a chart: RSI, simple and exponential moving averages, MACD (12, 26, 9), Bollinger Bands (20 bars, 2 standard deviations), ATR, volume against its average, and the highest high and lowest low before the current bar. `interval` is the bar size: a \"4h RSI\" is interval 4h, a \"200-day moving average\" is interval 1d. Like a live chart, the bar still forming counts at the current price, so RSI, the averages, MACD and the bands move with the price; ATR, the highs and lows and the volume ratio use finished bars only. `length` adds the *_n fields for any other period (a 55-day high: interval 1d, length 55, field high_n).",
    params: z.object({
      instrument: Instrument,
      interval: z.enum(["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"]).default("1h").describe("Bar size"),
      length: z.number().int().min(2).max(300).optional().describe("Period for the *_n fields"),
    }),
    fields: {
      price: "number",
      rsi_14: "number",
      sma_20: "number",
      sma_50: "number",
      sma_100: "number",
      sma_200: "number",
      ema_9: "number",
      ema_20: "number",
      ema_21: "number",
      ema_50: "number",
      ema_200: "number",
      macd: "number",
      macd_signal: "number",
      macd_hist: "number",
      bb_upper: "number",
      bb_lower: "number",
      atr_14: "number",
      atr_pct: "number",
      volume_ratio_20: "number",
      high_20: "number",
      low_20: "number",
      rsi_n: "number",
      sma_n: "number",
      ema_n: "number",
      high_n: "number",
      low_n: "number",
      change_n_pct: "number",
    },
  },
  funding: {
    description: "A Phoenix perp's funding rate and open interest, with how open interest has changed over the last hour and day and how unusual it is against the last 30 days.",
    params: z.object({ instrument: PerpInstrument }),
    fields: {
      rate_1h_pct: "number",
      rate_8h_pct: "number",
      apr_pct: "number",
      open_interest_usd: "number",
      oi_zscore_30d: "number",
      oi_change_1h_pct: "number",
      oi_change_24h_pct: "number",
    },
  },
  liquidations: {
    description:
      "Perp liquidations in USD on Binance and Bybit, the biggest perp exchanges (every perp market moves with them): longs and shorts liquidated over the last 5 minutes, hour and day, for one coin or the whole market.",
    params: z.object({ coin: z.string().min(1).max(20).optional().describe("Perp coin, e.g. BTC; omit for the whole market") }),
    fields: {
      long_liq_5m_usd: "number",
      short_liq_5m_usd: "number",
      long_liq_1h_usd: "number",
      short_liq_1h_usd: "number",
      total_liq_1h_usd: "number",
      long_share_1h: "number",
      long_liq_24h_usd: "number",
      short_liq_24h_usd: "number",
      total_liq_24h_usd: "number",
    },
  },
  liquidity: {
    description: "Order book depth and expected price impact.",
    params: z.object({ instrument: Instrument }),
    fields: {
      depth_2pct_usd: "number",
      spread_bps: "number",
      price_impact_bps_1k: "number",
    },
  },
  odds: {
    description: "Prediction market probability for one outcome (0–1), and its change over 24 hours in percentage points (10 = up from 30% to 40%; Polymarket only, unknown for Jupiter markets).",
    params: z.object({ instrument: OutcomeInstrument }),
    fields: {
      prob: "number",
      change_24h_pp: "number",
      volume_24h_usd: "number",
    },
  },
  token_onchain: {
    description:
      "On-chain health and flow for a Solana token: market cap, liquidity, holders, authorities, Jupiter's organic score (0–100: real people rather than bots), who holds it (dev, snipers, insiders, bundlers, % of supply), its risk score (0–10) and rug flag, LP burned %, price moves over 1 min / 5 min / 1 h, and how far it is under its all-time high (ath_drawdown_pct, −80 = 80% under).",
    params: z.object({ mint: SolanaMint }),
    fields: {
      market_cap_usd: "number",
      liquidity_usd: "number",
      holders: "number",
      holders_change_1h_pct: "number",
      buy_sell_ratio_1h: "number",
      top10_holders_pct: "number",
      age_minutes: "number",
      bonding_curve_pct: "number",
      migrated: "boolean",
      mint_authority_revoked: "boolean",
      freeze_authority_revoked: "boolean",
      lp_locked: "boolean",
      dev_sold_pct: "number",
      smart_wallet_buys_1h: "number",
      organic_score: "number",
      dev_pct: "number",
      snipers_pct: "number",
      insiders_pct: "number",
      bundlers_pct: "number",
      risk_score: "number",
      rugged: "boolean",
      lp_burn_pct: "number",
      price_change_1m_pct: "number",
      price_change_5m_pct: "number",
      price_change_1h_pct: "number",
      ath_drawdown_pct: "number",
    },
  },
  social: {
    description: "Social volume and sentiment for cashtags, keywords or accounts. Sentiment is −1 (bearish) to 1 (bullish).",
    params: z
      .object({
        platform: z.enum(["x"]).default("x"),
        cashtags: z.array(z.string().min(1)).default([]),
        keywords: z.array(z.string().min(1)).default([]),
        accounts: z.array(Handle).default([]),
      })
      .refine((p) => p.cashtags.length + p.keywords.length + p.accounts.length > 0, {
        message: "social needs at least one cashtag, keyword or account",
      }),
    fields: {
      mentions_1h: "number",
      mentions_change_1h_pct: "number",
      unique_authors_1h: "number",
      sentiment: "number",
      /** Posts in the last 5 and 15 minutes, and minutes since the newest one (null when none in the hour). */
      mentions_5m: "number",
      mentions_15m: "number",
      minutes_since_mention: "number",
    },
  },
  post_match: {
    description: "Watches specific accounts for a post that semantically matches a claim (and optionally one that contradicts it).",
    params: z.object({
      accounts: z.array(Handle).min(1),
      claim: z.string().min(3).describe("What the post must say, matched semantically"),
      contradiction: z.string().min(3).optional(),
    }),
    fields: {
      matched: "boolean",
      match_score: "number",
      contradicted: "boolean",
      minutes_since_match: "number",
    },
  },
  news: {
    description: "News flow for a query: volume, sentiment and the most relevant headline score.",
    params: z.object({ query: z.string().min(2) }),
    fields: {
      articles_1h: "number",
      sentiment: "number",
      max_relevance: "number",
    },
  },
  forecast: {
    description: "An external forecast or measured series (weather, climate, economics), e.g. NOAA Niño 3.4 anomaly.",
    params: z.object({ source: z.string().min(1), series: z.string().min(1) }),
    fields: {
      value: "number",
      change_7d: "number",
    },
  },
  model: {
    description: "Jinx's own model/ensemble probability for a question, to compare with market odds.",
    params: z.object({ question: z.string().min(5), instrument: OutcomeInstrument.optional() }),
    fields: {
      prob: "number",
      confidence: "number",
    },
  },
  calendar: {
    description: "Time to/since a scheduled event: earnings, the Fed's rate decisions (fomc), US inflation (cpi) and jobs (nfp) reports, the ECB's, Bank of Japan's and Bank of England's rate decisions, or a custom time.",
    params: z.object({
      event: z.enum(["earnings", "fomc", "cpi", "nfp", "ecb", "boj", "boe", "custom"]),
      symbol: z.string().optional(),
      at: z.iso.datetime().optional().describe("Required for custom events"),
    }),
    fields: {
      hours_until: "number",
      hours_since: "number",
    },
  },
  macro: {
    description: "A macro or market-wide series: rates, FX, stock indices, the economy, and crypto-wide data (Fear & Greed, dominance, total market cap, stablecoin supply, TVL, protocol fees) and stablecoin prices (pegs, live). Mostly daily or slower (pegs update every minute); changes are per observation.",
    params: z.object({ series: z.string().min(1) }),
    fields: {
      value: "number",
      change_1d: "number",
      change_5d: "number",
    },
  },
  yield: {
    description:
      "A DeFi yield: one lending market, vault, staking pool or liquidity pool on any chain (Aave, Morpho, Pendle, Kamino, Jito, Marginfi, …) and its APY in percent (base + rewards), deposits in USD and recent changes. Read-only: it can drive alerts or trades elsewhere, not a deposit into the pool. Updates every few minutes to hourly.",
    params: z.object({
      pool: z.string().min(8).max(80).describe("The pool id from a search of product \"yields\""),
      project: z.string().max(60).optional().describe("For display, e.g. kamino-lend"),
      chain: z.string().max(40).optional(),
      symbol: z.string().max(60).optional(),
    }),
    fields: {
      apy: "number",
      apy_base: "number",
      apy_reward: "number",
      tvl_usd: "number",
      apy_change_1d: "number",
      apy_change_7d: "number",
      apy_mean_30d: "number",
    },
  },
  wallet: {
    description:
      "A Solana wallet's trading, for following smart money, insiders or a dev wallet: its buys and sells in the last hour (of one token, or of any token when mint is omitted), SOL spent and received, minutes since its last buy or sell, and how much of the token it still holds.",
    params: z.object({ address: SolanaMint.describe("The wallet to watch"), mint: SolanaMint.optional().describe("Only count trades of this token") }),
    fields: {
      buys_1h: "number",
      sells_1h: "number",
      sol_spent_1h: "number",
      sol_received_1h: "number",
      minutes_since_buy: "number",
      minutes_since_sell: "number",
      token_balance: "number",
    },
  },
  trader: {
    description:
      "Retired: another trading account's position in one coin. Kept so older strategies still load; it has no data source any more.",
    params: z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "an account address (0x…)"), coin: z.string().min(1).describe("Perp symbol, e.g. BTC") }),
    fields: {
      side: "number",
      size_usd: "number",
      leverage: "number",
      entry_price: "number",
      unrealized_pnl_pct: "number",
      minutes_since_change: "number",
      account_value_usd: "number",
    },
  },
  sports: {
    description:
      "A team's regular-season record in a league (ESPN standings): wins, losses, ties or draws, games played, win rate, current streak (+3 = won 3 in a row, −2 = lost 2), league points (soccer and hockey) and standing.",
    params: z.object({
      league: z.enum(["nba", "wnba", "nfl", "mlb", "nhl", "mls", "epl", "laliga", "bundesliga", "seriea", "ligue1"]),
      team: z.string().min(2).describe('Team name, city or abbreviation, e.g. "Spurs", "San Antonio", "SA"'),
    }),
    fields: {
      wins: "number",
      losses: "number",
      ties: "number",
      games_played: "number",
      win_pct: "number",
      streak: "number",
      points: "number",
      rank: "number",
    },
  },
  match: {
    description:
      "One game, live (ESPN): the team's game in play now, else one that just ended, else its next one (or the one on `date` / against `opponent`). Kick-off countdown, score, minute, who scored first, red cards, the result, and the line-ups (out about an hour before kick-off) for a `player` you name. Goals, cards and line-ups are soccer only.",
    params: z.object({
      league: z.enum(["epl", "laliga", "bundesliga", "seriea", "ligue1", "eredivisie", "primeira", "mls", "ucl", "uel", "uecl", "fa_cup", "efl_cup", "world_cup", "nba", "wnba", "ncaab", "nfl", "ncaaf", "mlb", "nhl"]),
      team: z.string().min(2).max(60).describe('The team whose side the fields are from, e.g. "Manchester United"'),
      opponent: z.string().min(2).max(60).optional().describe("Pins the game against this team"),
      date: z.iso.date().optional().describe("Pins the game on this day (YYYY-MM-DD)"),
      player: z.string().min(2).max(60).optional().describe('A player to check the line-ups for, e.g. "Haaland" (either side)'),
    }),
    fields: {
      minutes_to_kickoff: "number",
      live: "boolean",
      finished: "boolean",
      minute: "number",
      half_time: "boolean",
      period: "number",
      team_score: "number",
      opponent_score: "number",
      lead: "number",
      team_scored_first: "boolean",
      opponent_scored_first: "boolean",
      team_red_cards: "number",
      opponent_red_cards: "number",
      won: "boolean",
      drew: "boolean",
      lost: "boolean",
      home: "boolean",
      lineup_known: "boolean",
      player_starting: "boolean",
      player_in_squad: "boolean",
    },
  },
  sky: {
    description:
      "The moon, the sun and the planets, computed exactly (works in backtests): moon phase and age, new / full moon (true for 12 hours either side), supermoon and micromoon (a full moon nearer than 362,000 km / farther than 405,000 km), lunar and solar eclipses, equinoxes and solstices, the sun's and the moon's zodiac sign (tropical, Aries = 1 … Pisces = 12), and whether Mercury, Venus or Mars is retrograde.",
    params: z.object({}),
    fields: {
      moon_age_days: "number",
      moon_illumination: "number",
      waxing: "boolean",
      waning: "boolean",
      new_moon: "boolean",
      full_moon: "boolean",
      hours_to_new_moon: "number",
      hours_since_new_moon: "number",
      hours_to_full_moon: "number",
      hours_since_full_moon: "number",
      moon_distance_km: "number",
      supermoon: "boolean",
      micromoon: "boolean",
      lunar_eclipse: "boolean",
      hours_to_lunar_eclipse: "number",
      hours_since_lunar_eclipse: "number",
      solar_eclipse: "boolean",
      hours_to_solar_eclipse: "number",
      hours_since_solar_eclipse: "number",
      equinox: "boolean",
      solstice: "boolean",
      hours_to_equinox: "number",
      hours_since_equinox: "number",
      hours_to_solstice: "number",
      hours_since_solstice: "number",
      sun_sign: "number",
      moon_sign: "number",
      mercury_retrograde: "boolean",
      venus_retrograde: "boolean",
      mars_retrograde: "boolean",
      hours_to_mercury_retrograde: "number",
    },
  },
  unlock: {
    description:
      "A token's scheduled unlocks (DefiLlama's vesting data): hours until the next cliff unlock (a block of team, investor or other tokens released on one day), its size in tokens and as a percent of what's unlocked now, hours since the last one and its size, and how much of the max supply is unlocked. Updates a few times a day.",
    params: z.object({
      coin: z.string().min(1).max(20).describe('The token\'s ticker, e.g. "ARB", "SUI", "ZRO"'),
      project: z.string().min(2).max(60).optional().describe("DefiLlama emissions project, only when the coin isn't one Jinx knows"),
    }),
    fields: {
      hours_until: "number",
      unlock_tokens: "number",
      unlock_pct: "number",
      hours_since: "number",
      last_unlock_pct: "number",
      unlocked_pct: "number",
    },
  },
  space_weather: {
    description:
      "Space weather from NOAA (live only, not in backtests): the planetary Kp index (0–9; 5+ is a geomagnetic storm), M- and X-class solar flares from the GOES satellites (hours since the last one, 168 when none in the past week), and today's sunspot number.",
    params: z.object({}),
    fields: {
      kp_index: "number",
      geomagnetic_storm: "boolean",
      m_flare_24h: "boolean",
      x_flare_24h: "boolean",
      hours_since_m_flare: "number",
      hours_since_x_flare: "number",
      sunspot_number: "number",
    },
  },
  position: {
    description: "This strategy's own position, for exits like 'close if down 8%'. Omit instrument for the whole strategy.",
    params: z.object({ instrument: Instrument.optional() }),
    fields: {
      open: "boolean",
      count: "number",
      longs: "number",
      shorts: "number",
      size_usd: "number",
      pnl_pct: "number",
      pnl_usd: "number",
      hours_open: "number",
    },
  },
} as const satisfies Record<
  string,
  { description: string; params: z.ZodType; fields: Record<string, FieldType> }
>;

export type SignalKind = keyof typeof SIGNAL_KINDS;
export const SIGNAL_KIND_NAMES = Object.keys(SIGNAL_KINDS) as SignalKind[];

const base = {
  id: Id,
  label: z.string().max(60).optional(),
  maxAgeSeconds: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Values older than this count as unknown; defaults per kind"),
};

export const Signal = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("price"), params: SIGNAL_KINDS.price.params }),
  z.object({ ...base, kind: z.literal("indicator"), params: SIGNAL_KINDS.indicator.params }),
  z.object({ ...base, kind: z.literal("funding"), params: SIGNAL_KINDS.funding.params }),
  z.object({ ...base, kind: z.literal("liquidity"), params: SIGNAL_KINDS.liquidity.params }),
  z.object({ ...base, kind: z.literal("liquidations"), params: SIGNAL_KINDS.liquidations.params }),
  z.object({ ...base, kind: z.literal("odds"), params: SIGNAL_KINDS.odds.params }),
  z.object({ ...base, kind: z.literal("token_onchain"), params: SIGNAL_KINDS.token_onchain.params }),
  z.object({ ...base, kind: z.literal("social"), params: SIGNAL_KINDS.social.params }),
  z.object({ ...base, kind: z.literal("post_match"), params: SIGNAL_KINDS.post_match.params }),
  z.object({ ...base, kind: z.literal("news"), params: SIGNAL_KINDS.news.params }),
  z.object({ ...base, kind: z.literal("forecast"), params: SIGNAL_KINDS.forecast.params }),
  z.object({ ...base, kind: z.literal("model"), params: SIGNAL_KINDS.model.params }),
  z.object({ ...base, kind: z.literal("calendar"), params: SIGNAL_KINDS.calendar.params }),
  z.object({ ...base, kind: z.literal("macro"), params: SIGNAL_KINDS.macro.params }),
  z.object({ ...base, kind: z.literal("yield"), params: SIGNAL_KINDS.yield.params }),
  z.object({ ...base, kind: z.literal("wallet"), params: SIGNAL_KINDS.wallet.params }),
  z.object({ ...base, kind: z.literal("trader"), params: SIGNAL_KINDS.trader.params }),
  z.object({ ...base, kind: z.literal("sports"), params: SIGNAL_KINDS.sports.params }),
  z.object({ ...base, kind: z.literal("match"), params: SIGNAL_KINDS.match.params }),
  z.object({ ...base, kind: z.literal("sky"), params: SIGNAL_KINDS.sky.params }),
  z.object({ ...base, kind: z.literal("space_weather"), params: SIGNAL_KINDS.space_weather.params }),
  z.object({ ...base, kind: z.literal("unlock"), params: SIGNAL_KINDS.unlock.params }),
  z.object({ ...base, kind: z.literal("position"), params: SIGNAL_KINDS.position.params }),
]);
export type Signal = z.infer<typeof Signal>;

/** Default staleness budget per kind, in seconds. */
export const DEFAULT_MAX_AGE: Record<SignalKind, number> = {
  price: 60,
  indicator: 120,
  funding: 900,
  liquidity: 120,
  liquidations: 120,
  odds: 300,
  token_onchain: 120,
  social: 300,
  post_match: 120,
  news: 900,
  forecast: 86_400 * 2,
  model: 3_600,
  calendar: 3_600,
  macro: 3_600,
  yield: 600,
  wallet: 300,
  trader: 120,
  sports: 3_600,
  match: 120,
  sky: 3_600,
  space_weather: 900,
  unlock: 43_200,
  position: 60,
};

export function fieldType(kind: SignalKind, field: string): FieldType | undefined {
  return (SIGNAL_KINDS[kind].fields as Record<string, FieldType>)[field];
}
