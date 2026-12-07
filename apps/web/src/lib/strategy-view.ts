import {
  clauses,
  explainRule,
  type ClauseCheck,
  type TriggerResult,
  exprRefs,
  instrumentLabel,
  type Action,
  type Level,
  type Signal,
  type Size,
  type Strategy,
} from "@jinx/strategy";
import type { GraphNode, GraphRuntime, GraphSpec, SignalType } from "@/components/graph/types";
import { instrumentIcon, type IconRef } from "./assets";

/**
 * Bridges the real strategy schema (@jinx/strategy) to the visual graph
 * component. Live values (signal readings, trigger states, open positions)
 * from an engine snapshot are optional; without them the graph shows the
 * strategy "armed".
 */

export interface LiveOverlay {
  signalValues?: Record<string, number | boolean | null>;
  triggers?: { id: string; met: boolean }[];
  positions?: { actionId: string; unrealizedPnlPct: number }[];
  /** Action ids that have fired (fills, notifications, closes). */
  firedActions?: string[];
}

const SIGNAL_TYPE: Record<Signal["kind"], SignalType> = {
  price: "price",
  indicator: "price",
  funding: "funding",
  liquidity: "liquidity",
  odds: "odds",
  token_onchain: "onchain",
  social: "social",
  post_match: "social",
  news: "news",
  forecast: "forecast",
  model: "model",
  calendar: "calendar",
  macro: "rates",
  yield: "rates",
  wallet: "onchain",
  trader: "position",
  sports: "sports",
  match: "sports",
  liquidations: "funding",
  sky: "sky",
  space_weather: "sky",
  unlock: "calendar",
  position: "position",
};

const SOURCE: Record<Signal["kind"], string> = {
  price: "Price",
  indicator: "Chart",
  funding: "Funding",
  liquidity: "Liquidity",
  odds: "Odds",
  token_onchain: "On-chain",
  social: "X / social",
  post_match: "X watch",
  news: "Newswire",
  forecast: "Forecast",
  model: "Jinx model",
  calendar: "Calendar",
  macro: "Macro",
  yield: "Yield",
  wallet: "Wallet",
  trader: "Trader",
  sports: "Sports",
  match: "Live match",
  liquidations: "Liquidations",
  sky: "Astronomy",
  space_weather: "NOAA",
  unlock: "Unlocks",
  position: "Position",
};

function fmtNum(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${(v / 1e3).toFixed(1)}k`;
  if (a >= 100) return v.toFixed(1);
  if (a >= 1) return v.toFixed(2);
  if (a === 0) return "0";
  return v.toPrecision(3);
}

/** Readable names for macro series ("FEES:jupiter" → "Jupiter daily fees"). */
const SERIES_LABEL: Record<string, string> = {
  FEAR_GREED: "Crypto Fear & Greed",
  FEAR_AND_GREED: "Crypto Fear & Greed",
  FNG: "Crypto Fear & Greed",
  BTC_DOMINANCE: "Bitcoin dominance (%)",
  ETH_DOMINANCE: "Ether dominance (%)",
  CRYPTO_MCAP: "Total crypto market cap ($B)",
  STABLECOIN_MCAP: "Stablecoin supply ($B)",
  TVL: "DeFi TVL ($B)",
  US3M: "US 3-month yield",
  US1Y: "US 1-year yield",
  US2Y: "US 2-year yield",
  US5Y: "US 5-year yield",
  US10Y: "US 10-year yield",
  US30Y: "US 30-year yield",
  REAL10Y: "US 10-year real yield",
  US10Y_REAL: "US 10-year real yield",
  FEDFUNDS: "Fed funds rate",
  EFFR: "Fed funds rate",
  T10Y2Y: "2s10s yield curve",
  BREAKEVEN10Y: "10-year inflation expectations",
  MORTGAGE30: "30-year mortgage rate",
  HY_SPREAD: "High-yield credit spread",
  SP500: "S&P 500",
  NASDAQ: "Nasdaq",
  VIX: "VIX",
  WTI: "WTI oil",
  BRENT: "Brent oil",
  DXY: "Dollar index",
  USD_BROAD: "Dollar index",
  CPI: "CPI",
  CORE_CPI: "Core CPI",
  CPI_YOY: "Inflation, CPI (% a year)",
  CORE_CPI_YOY: "Core inflation, CPI (% a year)",
  PCE_YOY: "Inflation, PCE (% a year)",
  CORE_PCE_YOY: "Core inflation, PCE (% a year)",
  UNEMPLOYMENT: "Unemployment rate",
  PAYROLLS: "Nonfarm payrolls",
  JOBLESS_CLAIMS: "Jobless claims",
  M2: "M2 money supply",
  FED_BALANCE_SHEET: "Fed balance sheet",
};

export function macroLabel(series: string): string {
  const up = series.trim().toUpperCase();
  if (SERIES_LABEL[up]) return SERIES_LABEL[up]!;
  const [kind, rest] = [up.split(":")[0]!, series.slice(series.indexOf(":") + 1).trim()];
  const name = rest.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  if (kind === "TVL" && up.includes(":")) return `${name} TVL ($B)`;
  if (kind === "FEES") return `${name} daily fees ($M)`;
  if (kind === "REVENUE") return `${name} daily revenue ($M)`;
  if (kind === "FRED") return `FRED ${rest}`;
  if (kind === "PEG") return `${rest.toUpperCase().replace(/^\$/, "")} price ($)`;
  if (kind === "ETF_FLOWS" || kind === "ETF_FLOW") return `${rest.toUpperCase()} ETF flows ($M a day)`;
  if (/^[A-Z]{6}$/.test(up.replace("/", ""))) return `${up.replace("/", "").slice(0, 3)}/${up.replace("/", "").slice(3)}`;
  return series;
}

const BAR_WORD: Record<string, string> = { "1m": "1-min", "5m": "5-min", "15m": "15-min", "30m": "30-min", "1h": "hourly", "4h": "4h", "1d": "daily", "1w": "weekly" };
const EVENT_WORD: Record<string, string> = {
  fomc: "Fed meeting",
  cpi: "inflation report",
  nfp: "US jobs report",
  ecb: "ECB rate decision",
  boj: "Bank of Japan rate decision",
  boe: "Bank of England rate decision",
  custom: "event",
};

function signalTitle(s: Signal): string {
  if (s.label) return s.label;
  if (s.kind === "indicator") return `${instrumentLabel(s.params.instrument)} ${BAR_WORD[s.params.interval] ?? s.params.interval}${s.params.length ? ` · ${s.params.length} bars` : ""}`;
  const p = s.params as Record<string, unknown>;
  if (p.instrument) return instrumentLabel(p.instrument as never);
  if (s.kind === "token_onchain") return `${s.params.mint.slice(0, 4)}…${s.params.mint.slice(-4)}`;
  // A keyword matches any post that contains it; only a quoted one is an exact phrase.
  if (s.kind === "social") return [...s.params.cashtags.map((c) => `$${c}`), ...s.params.keywords.map((k) => (/^".+"$/.test(k.trim()) ? `exactly ${k.trim()}` : `“${k}” anywhere`)), ...s.params.accounts.map((a) => `@${a.replace(/^@/, "")}`)].slice(0, 2).join(" or ") || "Social";
  if (s.kind === "post_match") return s.params.accounts.map((a) => `@${a.replace(/^@/, "")}`).join(", ");
  if (s.kind === "wallet") return `Wallet ${s.params.address.slice(0, 4)}…${s.params.address.slice(-4)}`;
  if (s.kind === "trader") return `Trader ${s.params.address.slice(0, 6)}…${s.params.address.slice(-4)} · ${s.params.coin}`;
  if (s.kind === "forecast") {
    const w = /^(temp|temperature|precip|precipitation|rain)\s*:\s*(.+)$/i.exec(s.params.series);
    if (w) return /^temp/i.test(w[1]!) ? `${w[2]} temperature, next 7 days (°C)` : `${w[2]} rain and snow, next 7 days (mm)`;
    return s.params.series.replaceAll("_", " ");
  }
  if (s.kind === "macro") return macroLabel(s.params.series);
  if (s.kind === "sports") return `${s.params.team} (${s.params.league.toUpperCase()})`;
  if (s.kind === "liquidations") return s.params.coin ? `${s.params.coin} liquidations` : "Liquidations, all coins";
  if (s.kind === "match") return `${s.params.team}${s.params.opponent ? ` vs ${s.params.opponent}` : ", next game"}${s.params.player ? ` · ${s.params.player}` : ""}`;
  if (s.kind === "sky") return "Moon, sun & planets";
  if (s.kind === "space_weather") return "Solar flares & Kp";
  if (s.kind === "unlock") return `${s.params.coin.toUpperCase().replace(/^\$/, "")} token unlocks`;
  if (s.kind === "news") return s.params.query;
  if (s.kind === "model") return s.params.question;
  if (s.kind === "calendar") return `${s.params.symbol ?? ""} ${EVENT_WORD[s.params.event] ?? s.params.event}`.trim();
  return s.id;
}

function sizeLabel(size: Size): string {
  if (size.unit === "supply_pct") return `${size.value}%`;
  if (size.unit === "pct_equity") return `${size.value}%`;
  if (size.unit === "usd") return `$${fmtNum(size.value)}`;
  return `${size.value}`;
}

/**
 * `sign` is the price direction for this exit. A `positionPct` level is about the position, so a stop
 * reads "−20%" and a take-profit "+50%" whichever way the trade goes.
 */
function levelLabel(l: Level | undefined, sign: "+" | "−", kind: "tp" | "sl" = sign === "+" ? "tp" : "sl"): string | undefined {
  if (!l) return undefined;
  if ("pct" in l) return `${sign}${l.pct}%`;
  if ("positionPct" in l) return `${kind === "sl" ? "−" : "+"}${l.positionPct}%`;
  if ("prob" in l) return `${Math.round(l.prob * 100)}¢`;
  if ("mcap" in l) return `$${fmtNum(l.mcap)} market cap`;
  return `$${fmtNum(l.price)}`;
}

function venueOf(a: Action): string {
  if (a.type === "open") {
    const i = a.instrument;
    if (i.kind === "outcome" && i.venue === "jupiter") return "Jupiter";
    if (i.kind === "perp" && i.venue === "phoenix") return "Phoenix";
    // Older strategies: kept readable, no longer traded.
    return "Not traded";
  }
  return "";
}

export function strategyToSpec(s: Strategy, live: LiveOverlay = {}): { spec: GraphSpec; runtime: GraphRuntime } {
  const nodes: GraphNode[] = [];
  const edges: [string, string][] = [];

  // Which fields of each signal the triggers actually use: shown on the node.
  const usedFields = new Map<string, string[]>();
  for (const t of s.triggers)
    for (const { ref } of exprRefs(t.when)) {
      const [sid, field] = ref.split(".") as [string, string];
      const list = usedFields.get(sid) ?? [];
      if (!list.includes(field)) list.push(field);
      usedFields.set(sid, list);
    }

  for (const sig of s.signals) {
    const fields = usedFields.get(sig.id) ?? [];
    const vals = fields.map((f) => [f, live.signalValues?.[`${sig.id}.${f}`]] as const);
    const primary = vals.find(([, v]) => v != null) ?? vals[0];
    const fmt = (f: string, v: number | boolean | null | undefined) =>
      v == null ? `${f.replaceAll("_", " ")} · —` : typeof v === "boolean" ? `${f.replaceAll("_", " ")} · ${v ? "yes" : "no"}` : `${f.replaceAll("_", " ")} ${fmtNum(v)}`;
    const second = vals.find(([f]) => f !== primary?.[0]);
    // A game shows itself: the countdown, the score and minute, or the full-time score.
    if (sig.kind === "match") {
      const g = (f: string) => live.signalValues?.[`${sig.id}.${f}`];
      const us = g("team_score"), them = g("opponent_score"), mins = g("minutes_to_kickoff"), minute = g("minute");
      const score = typeof us === "number" && typeof them === "number" ? `${us}–${them}` : null;
      const value =
        g("finished") === true && score ? `Full time ${score}`
        : g("live") === true && score ? `${score}${typeof minute === "number" ? ` · ${minute}'` : ""}`
        : typeof mins === "number" && mins > 0 ? `Kick-off in ${mins >= 1440 ? `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h` : mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`}`
        : null;
      if (value) {
        nodes.push({ id: sig.id, kind: "signal", type: SIGNAL_TYPE[sig.kind], title: signalTitle(sig), source: SOURCE[sig.kind], value, delta: primary ? fmt(primary[0], primary[1]) : undefined });
        continue;
      }
    }
    // The sky shows itself: the moon's phase and the sun's sign.
    if (sig.kind === "sky") {
      const g = (f: string) => live.signalValues?.[`${sig.id}.${f}`];
      const age = g("moon_age_days"), sun = g("sun_sign");
      if (typeof age === "number") {
        const value = `${moonPhaseName(age)}${typeof sun === "number" ? ` · Sun in ${SIGNS[sun - 1] ?? "?"}` : ""}${g("mercury_retrograde") === true ? " · Mercury retrograde" : ""}`;
        nodes.push({ id: sig.id, kind: "signal", type: SIGNAL_TYPE[sig.kind], title: signalTitle(sig), source: SOURCE[sig.kind], value, delta: primary ? fmt(primary[0], primary[1]) : undefined });
        continue;
      }
    }
    nodes.push({
      id: sig.id,
      kind: "signal",
      type: SIGNAL_TYPE[sig.kind],
      title: signalTitle(sig),
      source: SOURCE[sig.kind],
      value: primary ? fmt(primary[0], primary[1]) : sig.kind,
      delta: second ? fmt(second[0], second[1]) : undefined,
    });
  }

  for (const t of s.triggers) {
    const c = clauses(t.when);
    nodes.push({
      id: t.id,
      kind: "trigger",
      logic: c.logic,
      conditions: c.lines.map((l) => l.replace(/\b([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)/g, (_, _sig, f: string) => f.replaceAll("_", " "))),
      met: live.triggers?.find((x) => x.id === t.id)?.met ?? false,
    });
    for (const sid of new Set(exprRefs(t.when).map((r) => r.ref.split(".")[0]!))) edges.push([sid, t.id]);
  }

  for (const a of s.actions) {
    const pos = live.positions?.find((p) => p.actionId === a.id);
    if (a.type === "open") {
      const longOnly = a.instrument.kind === "token" || a.instrument.kind === "outcome" || a.instrument.kind === "spot";
      const sign = a.side === "long" ? (["+", "−"] as const) : (["−", "+"] as const);
      nodes.push({
        id: a.id,
        kind: "action",
        side: longOnly ? "buy" : a.side,
        asset: a.label ?? instrumentLabel(a.instrument),
        venue: venueOf(a),
        alloc: sizeLabel(a.size) + (a.size.unit === "native" && a.instrument.kind === "token" ? ` ${a.instrument.quote}` : ""),
        lev: a.leverage > 1 ? `${a.leverage}×` : undefined,
        tp: levelLabel(a.exits.takeProfit, sign[0], "tp"),
        sl: levelLabel(a.exits.stopLoss, sign[1], "sl"),
        pnl: pos ? pos.unrealizedPnlPct : undefined,
      });
    } else if (a.type === "close") {
      nodes.push({
        id: a.id,
        kind: "exit",
        title: a.label ?? (a.target === "all" ? "Close all positions" : `Close ${instrumentLabel(a.target.instrument)}`),
        detail: a.fraction < 1 ? `${Math.round(a.fraction * 100)}% of position` : "entire position",
      });
    } else if (a.type === "copy") {
      // Older copy strategies: kept readable, no longer traded.
      nodes.push({ id: a.id, kind: "action", side: "buy", asset: a.label ?? copyWho(a), venue: "Not traded", alloc: sizeLabel(a.size) });
    } else {
      nodes.push({ id: a.id, kind: "exit", title: a.label ?? `Alert · ${a.channel}`, detail: a.message });
    }
    a.on.forEach((tid) => edges.push([tid, a.id]));
  }

  const visible = Object.fromEntries(nodes.map((n) => [n.id, true]));
  const met = Object.fromEntries((live.triggers ?? []).map((t) => [t.id, t.met]));
  const active: Record<string, boolean> = {};
  for (const a of s.actions) {
    if (live.positions?.some((p) => p.actionId === a.id) || live.firedActions?.includes(a.id)) active[a.id] = true;
  }
  return { spec: { nodes, edges }, runtime: { visible, met, active } };
}

/* ------------------------------------------------------------------ */
/* Plain-English reading of a strategy                                  */
/* ------------------------------------------------------------------ */

export interface PlainRule {
  id: string;
  /** "all" = every condition must hold, "any" = one is enough */
  match: "all" | "any";
  when: string[];
  hold?: string;
  then: { text: string; tone: "long" | "short" | "exit" | "alert"; icon?: IconRef }[];
  /** Every top-level condition in words, "do it now" ones included, in the trigger's own order. */
  clauses?: string[];
}

function minutesLabel(m: number): string {
  if (m >= 1440 && m % 1440 === 0) return `${m / 1440} day${m === 1440 ? "" : "s"}`;
  if (m >= 60 && m % 60 === 0) return `${m / 60} hour${m === 60 ? "" : "s"}`;
  return `${m} min`;
}

/** Readable names for signal fields, with the unit their numbers are in. */
const FIELD: Record<string, [name: string, unit?: "%" | "$" | "pp" | "bps" | "h" | "min" | "prob"]> = {
  price: ["price"],
  change_5m_pct: ["5-min change", "%"],
  change_1h_pct: ["1h change", "%"],
  change_24h_pct: ["24h change", "%"],
  change_24h_pp: ["24h change", "pp"],
  change_1d: ["1-day change"],
  change_5d: ["5-day change"],
  change_7d: ["7-day change"],
  rsi_14: ["RSI 14"],
  sma_20: ["20 SMA"],
  sma_50: ["50 SMA"],
  sma_100: ["100 SMA"],
  sma_200: ["200 SMA"],
  ema_9: ["9 EMA"],
  ema_20: ["20 EMA"],
  ema_21: ["21 EMA"],
  ema_50: ["50 EMA"],
  ema_200: ["200 EMA"],
  macd: ["MACD"],
  macd_signal: ["MACD signal line"],
  macd_hist: ["MACD histogram"],
  bb_upper: ["upper Bollinger band"],
  bb_lower: ["lower Bollinger band"],
  atr_14: ["ATR 14"],
  atr_pct: ["ATR", "%"],
  volume_ratio_20: ["volume vs its 20-bar average"],
  high_20: ["20-bar high"],
  low_20: ["20-bar low"],
  rsi_n: ["RSI"],
  sma_n: ["SMA"],
  ema_n: ["EMA"],
  high_n: ["high"],
  low_n: ["low"],
  change_n_pct: ["change", "%"],
  rate_1h_pct: ["hourly funding", "%"],
  rate_8h_pct: ["8h funding", "%"],
  apr_pct: ["funding APR", "%"],
  oi_zscore_30d: ["open interest vs 30-day normal"],
  binance_rate_1h_pct: ["Binance hourly funding", "%"],
  bybit_rate_1h_pct: ["Bybit hourly funding", "%"],
  funding_gap_1h_pct: ["funding gap to Binance/Bybit", "%"],
  buys_1h: ["buys in the last hour"],
  sells_1h: ["sells in the last hour"],
  sol_spent_1h: ["SOL spent in the last hour"],
  sol_received_1h: ["SOL received in the last hour"],
  minutes_since_buy: ["minutes since its last buy"],
  minutes_since_sell: ["minutes since its last sell"],
  token_balance: ["amount held"],
  entry_price: ["entry price"],
  unrealized_pnl_pct: ["profit on the position", "%"],
  minutes_since_change: ["minutes since it last opened, closed or flipped"],
  account_value_usd: ["account value", "$"],
  open_interest_usd: ["open interest", "$"],
  volume_24h_usd: ["24h volume", "$"],
  liquidity_usd: ["liquidity", "$"],
  market_cap_usd: ["market cap", "$"],
  depth_2pct_usd: ["order book depth", "$"],
  spread_bps: ["spread", "bps"],
  price_impact_bps_1k: ["price impact on $1k", "bps"],
  prob: ["probability", "prob"],
  sentiment: ["sentiment"],
  mentions_1h: ["mentions per hour"],
  mentions_5m: ["posts in the last 5 min"],
  mentions_15m: ["posts in the last 15 min"],
  minutes_since_mention: ["minutes since the last post", "min"],
  mentions_change_1h_pct: ["change in mentions", "%"],
  unique_authors_1h: ["people posting per hour"],
  articles_1h: ["articles per hour"],
  max_relevance: ["news relevance"],
  holders: ["holders"],
  holders_change_1h_pct: ["1h holder growth", "%"],
  top10_holders_pct: ["top-10 holders’ share", "%"],
  dev_sold_pct: ["dev wallet sold", "%"],
  buy_sell_ratio_1h: ["buys per sell (1h)"],
  smart_wallet_buys_1h: ["smart-wallet buys per hour"],
  bonding_curve_pct: ["bonding curve progress", "%"],
  age_minutes: ["age", "min"],
  mint_authority_revoked: ["mint authority revoked"],
  freeze_authority_revoked: ["freeze authority revoked"],
  lp_locked: ["liquidity locked"],
  migrated: ["migrated"],
  wins: ["wins"],
  losses: ["losses"],
  ties: ["ties or draws"],
  games_played: ["games played"],
  win_pct: ["win rate", "prob"],
  streak: ["streak (+ wins, − losses in a row)"],
  points: ["league points"],
  rank: ["standing"],
  matched: ["post matched"],
  match_score: ["post match score"],
  minutes_since_match: ["minutes since the post", "min"],
  contradicted: ["contradicted"],
  confidence: ["confidence"],
  hours_until: ["hours until", "h"],
  hours_since: ["hours since", "h"],
  hours_open: ["hours open", "h"],
  open: ["open"],
  pnl_pct: ["profit", "%"],
  pnl_usd: ["profit", "$"],
  size_usd: ["size", "$"],
  value: ["value"],
  moon_age_days: ["days since the new moon"],
  moon_illumination: ["moon lit", "prob"],
  hours_to_new_moon: ["hours to the new moon", "h"],
  hours_since_new_moon: ["hours since the new moon", "h"],
  hours_to_full_moon: ["hours to the full moon", "h"],
  hours_since_full_moon: ["hours since the full moon", "h"],
  moon_distance_km: ["the moon’s distance (km)"],
  hours_to_lunar_eclipse: ["hours to the next lunar eclipse", "h"],
  hours_since_lunar_eclipse: ["hours since the last lunar eclipse", "h"],
  hours_to_solar_eclipse: ["hours to the next solar eclipse", "h"],
  hours_since_solar_eclipse: ["hours since the last solar eclipse", "h"],
  hours_to_equinox: ["hours to the equinox", "h"],
  hours_since_equinox: ["hours since the equinox", "h"],
  hours_to_solstice: ["hours to the solstice", "h"],
  hours_since_solstice: ["hours since the solstice", "h"],
  hours_to_mercury_retrograde: ["hours until Mercury goes retrograde", "h"],
  kp_index: ["Kp index"],
  hours_since_m_flare: ["hours since an M-class flare", "h"],
  hours_since_x_flare: ["hours since an X-class flare", "h"],
  sunspot_number: ["sunspot number"],
};

const SIGNS = ["Aries", "Taurus", "Gemini", "Cancer", "Leo", "Virgo", "Libra", "Scorpio", "Sagittarius", "Capricorn", "Aquarius", "Pisces"];
function moonPhaseName(age: number): string {
  if (age < 1.5 || age >= 28) return "New moon";
  if (age < 6.4) return "Waxing crescent";
  if (age < 8.4) return "First quarter";
  if (age < 13.8) return "Waxing gibbous";
  if (age < 15.8) return "Full moon";
  if (age < 21.1) return "Waning gibbous";
  if (age < 23.1) return "Last quarter";
  return "Waning crescent";
}
/** The sky's true/false fields as sentences: [when true, when false]. */
const SKY_PHRASE: Record<string, [string, string]> = {
  new_moon: ["it’s a new moon", "it isn’t a new moon"],
  full_moon: ["it’s a full moon", "it isn’t a full moon"],
  waxing: ["the moon is waxing", "the moon isn’t waxing"],
  waning: ["the moon is waning", "the moon isn’t waning"],
  supermoon: ["it’s a supermoon", "it isn’t a supermoon"],
  micromoon: ["it’s a micromoon", "it isn’t a micromoon"],
  lunar_eclipse: ["a lunar eclipse is under way", "no lunar eclipse is under way"],
  solar_eclipse: ["a solar eclipse is under way", "no solar eclipse is under way"],
  equinox: ["it’s the equinox", "it isn’t the equinox"],
  solstice: ["it’s the solstice", "it isn’t the solstice"],
  mercury_retrograde: ["Mercury is retrograde", "Mercury isn’t retrograde"],
  venus_retrograde: ["Venus is retrograde", "Venus isn’t retrograde"],
  mars_retrograde: ["Mars is retrograde", "Mars isn’t retrograde"],
  geomagnetic_storm: ["a geomagnetic storm is under way", "there’s no geomagnetic storm"],
  m_flare_24h: ["an M- or X-class solar flare in the last 24 hours", "no M- or X-class solar flare in the last 24 hours"],
  x_flare_24h: ["an X-class solar flare in the last 24 hours", "no X-class solar flare in the last 24 hours"],
};
const SKY_KINDS = new Set(["sky", "space_weather"]);

function withUnit(n: string, unit?: string): string {
  const v = Number(n);
  if (!Number.isFinite(v)) return n;
  if (unit === "%") return `${n}%`;
  if (unit === "prob") return `${Math.round(v * 100)}%`;
  if (unit === "$") return `$${fmtNum(v)}`;
  if (unit === "pp") return `${n} pts`;
  if (unit === "bps") return `${(v / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
  if (unit === "h") return `${n}h`;
  if (unit === "min") return `${n} min`;
  return n;
}

/** Rewrites "px.change_24h_pct ≤ -5" into "BTC 24h change ≤ −5%" using signal titles and field names. */
function humanize(line: string, titles: Map<string, string>, sigs: Map<string, Signal> = new Map()): string {
  const name = (sid: string, f: string) => {
    const t = titles.get(sid);
    // A series' own value reads as its name: "Crypto Fear & Greed ≤ 20", not "… value ≤ 20".
    if (t && f === "value") return t;
    const field = FIELD[f]?.[0] ?? f.replaceAll("_", " ");
    // Sky fields read on their own: "hours to the full moon < 24h", not "Moon, sun & planets hours…".
    if (SKY_KINDS.has(sigs.get(sid)?.kind ?? "")) return field;
    // "RAY price" + "price" reads as "RAY price", not "RAY price price".
    return t ? (t.toLowerCase().endsWith(field.toLowerCase()) ? t : `${t} ${field}`) : field;
  };
  const title = (sid: string) => titles.get(sid) ?? sid;
  const claim = (sid: string) => {
    const sg = sigs.get(sid);
    return sg?.kind === "post_match" ? sg.params.claim.replace(/^(announces|says|posts|tweets)( that)? /i, "").replace(/\.$/, "") : "the claim";
  };
  const contra = (sid: string) => {
    const sg = sigs.get(sid);
    return sg?.kind === "post_match" && sg.params.contradiction ? sg.params.contradiction.replace(/\.$/, "") : "the opposite";
  };
  const isSky = (sid: string) => SKY_KINDS.has(sigs.get(sid)?.kind ?? "");
  return line
    // The sky reads as sentences: "Mercury is retrograde", "the sun is in Scorpio".
    .replace(/\bNOT ([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)\b(?!\s*[<>=≤≥≠])/g, (m, sid: string, f: string) => (isSky(sid) && SKY_PHRASE[f] ? SKY_PHRASE[f]![1] : m))
    .replace(/\b([a-z][a-z0-9_]*)\.(sun|moon)_sign (=|≠) (\d+)\b/g, (m, sid: string, body: string, op: string, n: string) =>
      isSky(sid) && SIGNS[Number(n) - 1] ? `the ${body} ${op === "≠" ? "isn’t" : "is"} in ${SIGNS[Number(n) - 1]}` : m)
    .replace(/\b([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)\b(?!\s*[<>=≤≥≠])/g, (m, sid: string, f: string) => (isSky(sid) && SKY_PHRASE[f] ? SKY_PHRASE[f]![0] : m))
    // Posts on X read as sentences: "@saylor posts that Strategy bought more bitcoin".
    .replace(/\bNOT ([a-z][a-z0-9_]*)\.contradicted\b/g, (_m, sid: string) => `no post from ${title(sid)} ${contra(sid).toLowerCase().startsWith("denies") ? contra(sid) : `says ${contra(sid)}`}`)
    .replace(/\bNOT ([a-z][a-z0-9_]*)\.matched\b/g, (_m, sid: string) => `${title(sid)} hasn’t posted that ${claim(sid)} yet`)
    .replace(/\b([a-z][a-z0-9_]*)\.matched\b(?!\s*[<>=≤≥≠])/g, (_m, sid: string) => `${title(sid)} posts that ${claim(sid)}`)
    .replace(/\b([a-z][a-z0-9_]*)\.minutes_since_match (<|≤) ([\d.]+)/g, (_m, _sid: string, _op: string, n: string) => `the post is under ${n} min old`)
    // Followed wallets and traders: "Wallet 7xKp…9fQe bought in the last hour".
    .replace(/\b([a-z][a-z0-9_]*)\.buys_1h (>|≥) 0\b/g, (_m, sid: string) => `${title(sid)} bought in the last hour`)
    .replace(/\b([a-z][a-z0-9_]*)\.sells_1h (>|≥) 0\b/g, (_m, sid: string) => `${title(sid)} sold in the last hour`)
    .replace(/\b([a-z][a-z0-9_]*)\.minutes_since_buy (<|≤) ([\d.]+)/g, (_m, _sid: string, _op: string, n: string) => `its last buy was under ${n} min ago`)
    .replace(/\b([a-z][a-z0-9_]*)\.minutes_since_sell (<|≤) ([\d.]+)/g, (_m, _sid: string, _op: string, n: string) => `its last sell was under ${n} min ago`)
    .replace(/\b([a-z][a-z0-9_]*)\.minutes_since_change (<|≤) ([\d.]+)/g, (_m, _sid: string, _op: string, n: string) => `they changed it under ${n} min ago`)
    // A followed trader's side reads as a word: "Trader 0x12…ab · BTC is long".
    .replace(/\b([a-z][a-z0-9_]*)\.side (=|≠) (-?1|0)\b/g, (_m, sid: string, op: string, n: string) => `${title(sid)} ${op === "≠" ? "isn’t" : "is"} ${n === "1" ? "long" : n === "0" ? "flat" : "short"}`)
    // Time to/since calendar events read as "in 2–48 hours", "less than 1 hour away".
    .replace(/(-?[\d.]+) ≤ ([a-z][a-z0-9_]*)\.hours_until ≤ (-?[\d.]+)/g, (_m, a: string, sid: string, b: string) => `${title(sid)} is ${a}–${b} hours away`)
    .replace(/([a-z][a-z0-9_]*)\.hours_until ([<≤]) (-?[\d.]+)/g, (_m, sid: string, _op: string, n: string) => `${title(sid)} is less than ${n} hour${n === "1" ? "" : "s"} away`)
    .replace(/([a-z][a-z0-9_]*)\.hours_since ([<≤]) (-?[\d.]+)/g, (_m, sid: string, _op: string, n: string) => `${title(sid)} happened less than ${n} hour${n === "1" ? "" : "s"} ago`)
    .replace(/(-?[\d.]+) ≤ ([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*) ≤ (-?[\d.]+)/g, (_m, a: string, sid: string, f: string, b: string) => `${name(sid, f)} between ${withUnit(a, FIELD[f]?.[1])} and ${withUnit(b, FIELD[f]?.[1])}`)
    .replace(/\b([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)\s*([<>=≤≥≠])\s*(-?[\d.]+)/g, (_m, sid: string, f: string, op: string, n: string) => {
      const unit = FIELD[f]?.[1];
      return `${name(sid, f)} ${op} ${withUnit(n, unit).replace(/^-/, "−")}`;
    })
    .replace(/\b([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*) (crosses above|crosses below) (-?[\d.]+)/g, (_m, sid: string, f: string, op: string, n: string) => {
      return `${name(sid, f)} ${op.replace("crosses", "rises").replace("rises below", "falls below")} ${withUnit(n, FIELD[f]?.[1]).replace(/^-/, "−")}`;
    })
    .replace(/\bNOT ([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)\b(?!\s*[<>=≤≥≠])/g, (_m, sid: string, f: string) => `${name(sid, f)} is false`)
    .replace(/\b([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)\b/g, (m, sid: string, f: string) => (titles.has(sid) || FIELD[f] ? name(sid, f) : m))
    .replace(/\bAND\b/g, "and")
    .replace(/\bOR\b/g, "or")
    .replace(/\bNOT\b/g, "not");
}

function sizePhrase(a: { size: Size }, quote?: string): string {
  const s = a.size;
  if (s.unit === "supply_pct") return `${s.value}% of supply`;
  if (s.unit === "pct_equity") return `${s.value}% of the account`;
  if (s.unit === "usd") return `$${s.value.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  return `${s.value}${quote ? ` ${quote}` : ""}`;
}

function exitPhrase(e: { takeProfit?: Level; stopLoss?: Level; trailingStopPct?: number; trailingFromPct?: number; timeExitHours?: number; takeProfits?: { at: Level; sell: number }[]; breakevenAfterTp?: boolean; buyMore?: { at: Level; add: number }[] }, sign: ["+" | "−", "+" | "−"], leverage = 1): string {
  const parts: string[] = [];
  // "sell if liquidity falls 50%, if the top 10 own over 60%"
  const h = (e as { sellIf?: { liquidityBelowUsd?: number; liquidityDropPct?: number; top10AbovePct?: number; holdersBelow?: number; holdersDropPct?: number; organicBelow?: number } }).sellIf;
  if (h) {
    const why = [
      h.liquidityBelowUsd != null ? `liquidity falls under $${fmtNum(h.liquidityBelowUsd)}` : null,
      h.liquidityDropPct != null ? `liquidity falls ${h.liquidityDropPct}%` : null,
      h.top10AbovePct != null ? `the top 10 own over ${h.top10AbovePct}%` : null,
      h.holdersBelow != null ? `holders fall under ${h.holdersBelow}` : null,
      h.holdersDropPct != null ? `holders fall ${h.holdersDropPct}%` : null,
      h.organicBelow != null ? `organic score falls under ${h.organicBelow}` : null,
    ].filter(Boolean);
    if (why.length) parts.push(`sell if ${why.join(", or ")}`);
  }
  // "buy 1× more at −30%, 2× more at −50%"
  if (e.buyMore?.length) parts.push(`buy ${e.buyMore.map((st) => `${+st.add.toFixed(2)}× more at ${levelLabel(st.at, sign[1], "sl")}`).join(", ")}`);
  // On a leveraged position, say both: what happens to the position, and the price move that means.
  const withPrice = (l: Level | undefined, label: string | undefined, priceSign: "+" | "−") =>
    label && l && "positionPct" in l && leverage > 1 ? `${label} on the position (price ${priceSign}${+(l.positionPct / leverage).toFixed(2)}%)` : label;
  const sl = withPrice(e.stopLoss, levelLabel(e.stopLoss, sign[1], "sl"), sign[1]);
  const tp = withPrice(e.takeProfit, levelLabel(e.takeProfit, sign[0], "tp"), sign[0]);
  if (sl) parts.push(`stop at ${sl}`);
  if (tp) parts.push(`take profit at ${tp}`);
  // "sell 50% at +100%, the rest at +400%"
  if (e.takeProfits?.length) {
    const rungs = e.takeProfits.map((st, i) => {
      const at = withPrice(st.at, levelLabel(st.at, sign[0], "tp"), sign[0]);
      const last = i === e.takeProfits!.length - 1 && i > 0 && Math.abs(e.takeProfits!.reduce((n, x) => n + x.sell, 0) - 1) < 1e-6;
      return `${last ? "the rest" : `${+(st.sell * 100).toFixed(1)}%`} at ${at}`;
    });
    parts.push(`sell ${rungs.join(", ")}`);
    if (e.breakevenAfterTp) parts.push("then stop at break-even");
  }
  if (e.trailingStopPct) parts.push(`trailing stop ${e.trailingStopPct}%${e.trailingFromPct ? ` once up ${e.trailingFromPct}%` : ""}`);
  if (e.timeExitHours) parts.push(`exit after ${minutesLabel(e.timeExitHours * 60)}`);
  return parts.join(", ");
}

/** The rules of a strategy as short sentences: "When … → Buy …". */
export function describeStrategy(s: Strategy): { watches: string[]; watchKinds: { label: string; kind: Signal["kind"] }[]; rules: PlainRule[]; nameOf: (ref: string) => string } {
  // On-chain signals are titled by mint; use the token's name when the strategy trades it.
  const tokenName = (mint: string) => {
    for (const a of s.actions) if (a.type === "open" && a.instrument.kind === "token" && a.instrument.mint === mint) return a.label ?? instrumentLabel(a.instrument);
    return null;
  };
  const titleOf = (sig: Signal) => {
    if (sig.kind === "token_onchain" && !sig.label) {
      const n = tokenName(sig.params.mint);
      if (n) return `${n} on-chain`;
    }
    return signalTitle(sig);
  };
  // Long market questions make sentences unreadable: keep names short.
  const short = (t: string) => {
    let q = t.replace(/^YES · |^NO · /, "");
    if (/^[a-z0-9]+(-[a-z0-9]+)+$/.test(q)) q = q.replaceAll("-", " ");
    return q.length > 34 ? `${q.slice(0, 32).replace(/[\s,:;·-]+\S*$/, "")}…` : q;
  };
  const titles = new Map(s.signals.map((sig) => [sig.id, short(titleOf(sig)).replace(/ on-chain( health)?$/i, "")]));
  const sigById = new Map(s.signals.map((sig) => [sig.id, sig]));
  const watchLabel = (sig: Signal) => {
    const t = short(titleOf(sig));
    if (sig.kind === "price" && !/price/i.test(t)) return `${t} price`;
    if (sig.kind === "funding" && !/funding/i.test(t)) return `${t} funding`;
    if (sig.kind === "odds" && !/odds/i.test(t)) return `${t} odds`;
    return t;
  };
  const watchKinds = s.signals.map((sig) => ({ label: watchLabel(sig), kind: sig.kind })).filter((w, i, all) => all.findIndex((x) => x.label === w.label) === i);
  const watches = [
    ...new Set(
      s.signals.map((sig) => {
        const t = short(titleOf(sig));
        if (sig.kind === "price" && !/price/i.test(t)) return `${t} price`;
        if (sig.kind === "funding" && !/funding/i.test(t)) return `${t} funding`;
        if (sig.kind === "odds" && !/odds/i.test(t)) return `${t} odds`;
        return t;
      }),
    ),
  ];
  const rules: PlainRule[] = s.triggers.map((t) => {
    const c = clauses(t.when);
    const then = s.actions
      .filter((a) => a.type !== "copy" && a.on.includes(t.id))
      .map((a): PlainRule["then"][number] => {
        if (a.type === "open") {
          const inst =
            a.label ??
            (a.instrument.kind === "outcome"
              ? `${a.instrument.outcome} on “${short(a.instrument.question ?? a.instrument.market)}”`
              : instrumentLabel(a.instrument));
          const longOnly = a.instrument.kind === "token" || a.instrument.kind === "outcome" || a.instrument.kind === "spot";
          const verb = longOnly ? "Buy" : a.side === "long" ? "Go long" : "Go short";
          const quote = a.instrument.kind === "token" ? a.instrument.quote : undefined;
          const lev = a.leverage > 1 ? ` at ${a.leverage}×` : "";
          const sign: ["+" | "−", "+" | "−"] = a.side === "long" ? ["+", "−"] : ["−", "+"];
          const ex = exitPhrase(a.exits, sign, a.leverage);
          // A label that already says what to do ("Buy 0.05 SOL of RAY") is used as the whole phrase.
          const said = a.label && /^(buy|sell|go long|go short|long|short)\b/i.test(a.label);
          return {
            // …unless the label already says the leverage ("Long BTC 500×").
            text: said ? `${a.label}${lev && !a.label!.includes(`${a.leverage}×`) ? lev : ""}${ex ? `; ${ex}` : ""}` : `${verb} ${inst} with ${sizePhrase(a, quote)}${lev}${ex ? `; ${ex}` : ""}`,
            tone: a.side === "short" && !longOnly ? "short" : "long",
            icon: instrumentIcon(a.instrument),
          };
        }
        if (a.type === "close") {
          const what = a.target === "all" ? "every position" : instrumentLabel(a.target.instrument);
          return { text: `${a.fraction < 1 ? `Close ${Math.round(a.fraction * 100)}% of` : "Close"} ${what}`, tone: "exit", icon: a.target === "all" ? undefined : instrumentIcon(a.target.instrument) };
        }
        if (a.type === "copy") return { text: copyText(a), tone: "long" };
        return { text: `Send an alert: “${a.message}”`, tone: "alert" };
      });
    // "price > 0" is how a "do it now" order is written: say so instead of showing the comparison.
    const lines = c.lines.filter((l) => !/^[a-z][a-z0-9_]*\.price > 0$/.test(l.trim()));
    return {
      id: t.id,
      match: c.logic === "OR" ? "any" : "all",
      when: lines.length ? lines.map((l) => humanize(l, titles, sigById)) : ["Right away"],
      hold: t.forMinutes ? `for ${minutesLabel(t.forMinutes)}` : undefined,
      then,
      clauses: c.lines.map((l) => (/^[a-z][a-z0-9_]*\.price > 0$/.test(l.trim()) ? "Right away" : humanize(l, titles, sigById))),
    };
  });
  // Older copy strategies follow someone else's trades, not a rule: one plain rule each, kept readable.
  for (const a of s.actions) {
    if (a.type !== "copy") continue;
    const gate = a.on.map((id) => s.triggers.findIndex((t) => t.id === id)).filter((i) => i >= 0).map((i) => `rule ${i + 1} holds`);
    rules.push({
      id: a.id,
      match: "all",
      when: [`${copyWho(a)} trades`, ...gate],
      then: [{ text: copyText(a), tone: "long" }],
    });
    const w = copyWho(a);
    if (!watches.includes(w)) watches.push(w);
    watchKinds.push({ label: w, kind: a.leader.venue === "x" ? "post_match" : a.leader.venue === "solana" || a.leader.venue === "toptraders" ? "wallet" : "trader" });
  }
  return { watches, watchKinds, rules, nameOf: (ref: string) => humanize(ref, titles, sigById) };
}

/* ------------------------------------------------------------------ */
/* Why it hasn't traded                                                 */
/* ------------------------------------------------------------------ */

export interface WaitLine {
  text: string;
  /** "met", "open" (not yet) or "unknown" (no data). */
  state: "met" | "open" | "unknown";
  /** The live reading: "now 38.4 · 8.4 to go". */
  reading?: string;
}

export interface RuleWaitView {
  id: string;
  /** "Rule 2" */
  name: string;
  /** What it does when it fires: "Buy BTC with $500". */
  then: string;
  /** Plain status: "Waiting on 1 of 2 conditions", "Cooling down until 14:20"… */
  status: string;
  /** Something to fix or know, not just waiting. */
  attention: boolean;
  lines: WaitLine[];
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** Exact enough to compare with a rule's number: "80,388", "38.81", "0.0042". */
function fmtExact(v: number): string {
  const a = Math.abs(v);
  const s = a >= 1000 ? Math.round(a).toLocaleString("en-US") : a >= 1 ? String(+a.toFixed(2)) : a === 0 ? "0" : String(+a.toPrecision(3));
  return v < 0 ? `−${s}` : s;
}
function fmtReading(v: number, unit?: string): string {
  if (unit === "%") return `${fmtExact(+v.toFixed(2))}%`;
  if (unit === "prob") return `${Math.round(v * 100)}%`;
  if (unit === "$") return `${v < 0 ? "−" : ""}$${fmtNum(Math.abs(v))}`;
  if (unit === "pp") return `${fmtExact(+v.toFixed(1))} pts`;
  if (unit === "bps") return `${(v / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
  if (unit === "h") return `${fmtExact(+v.toFixed(1))}h`;
  if (unit === "min") return `${Math.round(v)} min`;
  return fmtExact(v);
}
function fmtGap(g: number, unit?: string): string {
  if (unit === "%" || unit === "pp") return `${+g.toFixed(2)} pts`;
  if (unit === "prob") return `${Math.round(g * 100)} pts`;
  return fmtReading(g, unit);
}

/** One reading per condition, the way someone checking a chart would say it. */
function readingOf(c: ClauseCheck): string | undefined {
  const unit = c.ref ? FIELD[c.ref.split(".")[1] ?? ""]?.[1] : undefined;
  if (c.op === "is") return c.now == null ? undefined : c.ok ? undefined : "not yet";
  if (typeof c.now !== "number") return undefined;
  const now = `now ${fmtReading(c.now, unit)}`;
  if (c.op === "between") {
    const [lo, hi] = c.range ?? [null, null];
    if (c.ok || lo == null || hi == null) return now;
    return `${now} · ${fmtGap(c.now < lo ? lo - c.now : c.now - hi, unit)} outside`;
  }
  if (c.target == null) return now;
  if (c.op === "crosses_above" || c.op === "crosses_below") {
    if (c.past) return `${now}, already ${c.op === "crosses_above" ? "above" : "below"}: it fires once it goes back ${c.op === "crosses_above" ? "under" : "over"} and crosses again`;
    return `${now} · ${fmtGap(Math.abs(c.target - c.now), unit)} to go`;
  }
  if (c.ok) return now;
  const gap = c.op === "gt" || c.op === "gte" ? c.target - c.now : c.op === "lt" || c.op === "lte" ? c.now - c.target : null;
  return gap != null && gap > 0 ? `${now} · ${fmtGap(gap, unit)} to go` : now;
}

/**
 * Each rule of a running strategy and what it's waiting for, condition by condition, with the
 * values it reads now. Rules that only alert or exit are included: "why hasn't it sold" is the same
 * question.
 */
export function explainRun(
  s: Strategy,
  snap: { triggers: TriggerResult[]; signalValues: Record<string, number | boolean | null>; positions: { actionId: string }[] },
  fills: { intentKey?: string; reason?: string }[] = [],
  now = Date.now()
): RuleWaitView[] {
  const { rules, nameOf } = describeStrategy(s);
  const lookup = (ref: string) => snap.signalValues[ref] ?? null;
  const holding = new Set(snap.positions.map((p) => p.actionId));
  const actionFires: Record<string, number> = {};
  // An entry's intent key is "<strategy>:<action>:<trigger>:<n>".
  for (const f of fills) {
    const parts = f.intentKey?.split(":") ?? [];
    if (f.reason === "entry" && parts.length >= 4) actionFires[parts[parts.length - 3]!] = (actionFires[parts[parts.length - 3]!] ?? 0) + 1;
  }
  return s.triggers.map((t, i) => {
    const rule = rules.find((r) => r.id === t.id);
    const r = snap.triggers.find((x) => x.id === t.id);
    const ex = explainRule(s, t, r, lookup, now, { holding, actionFires });
    const texts = rule?.clauses ?? [];
    const lines: WaitLine[] = ex.checks
      .filter((c) => texts[c.index] !== "Right away")
      .map((c) => ({ text: texts[c.index] ?? `Condition ${c.index + 1}`, state: c.ok === true ? "met" : c.ok === null ? "unknown" : "open", reading: readingOf(c) }));
    const w = ex.wait;
    const all = lines.length;
    const status =
      w.kind === "conditions"
        ? rule?.match === "any"
          ? "Waiting for any one of these"
          : all <= 1
            ? "Waiting for this"
            : `Waiting on ${w.open} of ${all} conditions`
        : w.kind === "no_data"
          ? `No data yet for ${[...new Set(w.refs.map(nameOf))].slice(0, 2).join(" and ") || "a signal it reads"}`
          : w.kind === "timer"
            ? `All true, for ${Math.floor(w.heldMin)} of the ${minutesLabel(w.needMin)} it has to hold`
            : w.kind === "cooldown"
              ? `Fired recently; it can fire again at ${clock(w.until)}`
              : w.kind === "rearm"
                ? all === 0
                  ? "It ran once, right away. A rule like this doesn’t repeat."
                  : "It already fired while this was true. It fires again once the conditions stop being true and then come back."
                : w.kind === "done"
                  ? `Finished: it has fired ${w.fires} time${w.fires === 1 ? "" : "s"}, the most it’s allowed to`
                  : w.kind === "holding"
                    ? "It’s holding the position this rule opened. It buys again after that one closes."
                    : w.kind === "bought_once"
                      ? "It buys only once, and it already has."
                      : "All true: it acts on this check";
    return {
      id: t.id,
      name: `Rule ${i + 1}`,
      then: rule?.then.map((x) => x.text.split("; ")[0]).join(", then ") ?? "",
      status,
      attention: w.kind === "no_data" || (w.kind === "rearm" && all > 0) || w.kind === "done",
      lines,
    };
  });
}

/** Who an older copy strategy follows: "@account", "Wallet 7xKp…9fQe", "Trader 0x1234…abcd". */
function copyWho(a: Extract<Action, { type: "copy" }>): string {
  const l = a.leader;
  if (l.venue === "x") return `@${l.account}`;
  if (l.venue === "solana") return `Wallet ${l.wallet.slice(0, 4)}…${l.wallet.slice(-4)}`;
  if (l.venue === "hyperliquid") return `Trader ${l.trader.slice(0, 6)}…${l.trader.slice(-4)}`;
  return "A followed list";
}

/** What an older copy strategy does, in one neutral sentence. Jinx no longer trades these. */
function copyText(a: Extract<Action, { type: "copy" }>): string {
  return `Follow ${copyWho(a)} with ${sizeLabel(a.size)} a trade, up to ${a.maxOpen} at once. Jinx no longer trades this kind of strategy.`;
}

/** Words of a sentence, for comparing a title with its thesis ("Buy 0.05 SOL of RAY" ≈ "Buy 0.05 sol of RAY now"). */
const words = (t: string) =>
  t
    .toLowerCase()
    .replace(/[$’'`".,!?:;()]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !["now", "right", "away", "a", "the", "of", "with", "and"].includes(w));

/**
 * The line under a strategy's name on cards. The thesis, unless it just repeats the name (plain
 * orders: "Buy 0.05 SOL of RAY" / "Buy 0.05 sol of RAY now"); then what the strategy does.
 */
export function thesisRepeatsName(s: Strategy): boolean {
  const name = new Set(words(s.name));
  const thesis = words(s.thesis);
  return thesis.length === 0 || thesis.filter((w) => name.has(w)).length / thesis.length >= 0.75;
}

/** A creator's one-line description, unless it only repeats the name. */
export const summaryOf = (e: { summary?: string | null; strategy: Strategy }) =>
  e.summary && e.summary.trim().toLowerCase() !== e.strategy.name.trim().toLowerCase() ? e.summary : null;

/** The line under a strategy's name, starting with a capital ("open a 500x btc long…" reads as typed). */
export function cardLine(s: Strategy): string {
  const t = cardLineRaw(s);
  return t.replace(/^\s*[a-z]/, (c) => c.toUpperCase());
}

function cardLineRaw(s: Strategy): string {
  if (!thesisRepeatsName(s)) return s.thesis;
  const { rules } = describeStrategy(s);
  const r = rules[0];
  if (!r) return s.thesis;
  const once = s.triggers.every((t) => t.maxFires === 1);
  const when = r.when.length === 1 && r.when[0] === "Right away" ? "Right away" : `When ${r.when.join(r.match === "any" ? " or " : " and ")}`;
  const exits = r.then.map((x) => x.text.split("; ")[1]).filter(Boolean)[0];
  return `${when}${once ? ", once" : ""}${exits ? `, with a ${exits.replace(/^stop at /, "stop at ")}` : ", then holds until you change it"}.`;
}
