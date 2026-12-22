import { validateStrategy, type Expr, type StrategyInput } from "@jinx/strategy";
import type { Catalog, MarketListing } from "@jinx/venues";
import { GenerationError, type GenerateResult } from "./generate.ts";

/**
 * Words → strategy without a model, used when Claude isn't configured. It reads the way people
 * phrase a rule ("Long SOL 3x with $100 if it drops 4% in a day. 10% stop.") and nothing more:
 * every part of the sentence has to be understood, or the draft is refused with the part that
 * wasn't. It never fills in a side, a size, a leverage or a threshold the person didn't write;
 * where a word leaves something open (a drop with no time given), the rationale says how it was read.
 */

type Row = MarketListing;
type SignalInput = StrategyInput["signals"][number];
type ActionInput = StrategyInput["actions"][number];
type Dir = "up" | "down" | "either";
interface Leg {
  side: "long" | "short";
  leverage: number | null;
  usd: number | null;
  pct: number | null;
  each: boolean;
  /** What it trades, as written; empty when the sentence names the market elsewhere. */
  what: string;
  outcome: "YES" | "NO" | null;
  row?: Row;
}
interface Exits {
  stopLoss?: { positionPct: number } | { price: number };
  takeProfit?: { positionPct: number } | { price: number } | { prob: number };
  trailingStopPct?: number;
  timeExitHours?: number;
}

const EXAMPLE = "“Long SOL 3x with $100 if it drops 4% in a day. 10% stop.”";
/** Refuse, naming the part that couldn't be read. */
function unread(part: string, hint?: string): never {
  const p = part.replace(/\s+/g, " ").replace(/^[\s,.:]+|[\s,.:]+$/g, "");
  throw new GenerationError(`Jinx couldn’t read “${p}”. Nothing was created. ${hint ?? `Say what to trade and when, like ${EXAMPLE}`}`);
}
const refuse = (message: string): never => {
  throw new GenerationError(`${message} Nothing was created.`);
};

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "") || "strategy";
const sid = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "s_$1").slice(0, 30) || "x";
const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 6 });

/* ---------------- reading the text ---------------- */

/** One spelling for everything the patterns look at. Quoted market names become ⟦0⟧, ⟦1⟧… */
function normalize(raw: string): { text: string; quotes: string[] } {
  const quotes: string[] = [];
  const text = raw
    .replace(/[“"]([^”"]{3,})[”"](?:\s*\((?:yes|no)\))?/gi, (_, q: string) => `⟦${quotes.push(q.trim()) - 1}⟧`)
    .replace(/[‘’]/g, "'")
    .replace(/[×✕]/g, "x")
    .replace(/[−–]/g, "-")
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/\$\s?(\d+(?:\.\d+)?)\s?([km])\b/gi, (_, n: string, u: string) => `$${Number(n) * (u.toLowerCase() === "k" ? 1e3 : 1e6)}`)
    .replace(/(\d)\s*(?:percent|per cent|%)/gi, "$1%")
    .replace(/(\d)\s*(?:¢|cents?\b)/gi, "$1¢")
    .replace(/(\d)\s+x\b/gi, "$1x")
    .replace(/\bfear\s*(?:&|and)\s*greed(?:\s+index)?/gi, "FearGreed")
    .replace(/\bat the moment\b|\bplease\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { text, quotes };
}
const N = "(\\d+(?:\\.\\d+)?)";
const re = (s: string) => new RegExp(s, "i");

/** Stops, targets and time limits, wherever they stand in the sentence. Returns what is left. */
function takeExits(sentence: string, ex: Exits): string {
  let s = sentence;
  const take = (pattern: string, use: (m: RegExpMatchArray) => void) => {
    const m = s.match(re(`(?:[,\\s]*\\b(?:with|and|use))?[,\\s]*(?:\\b(?:a|an|my))?\\s*${pattern}`));
    if (!m) return;
    use(m);
    s = `${s.slice(0, m.index)} ${s.slice(m.index! + m[0].length)}`.replace(/\s+/g, " ").trim();
  };
  const level = (m: RegExpMatchArray) => (m[1] != null ? { price: Number(m[1]) } : { positionPct: Number(m[2]) });
  const VAL = `(?:\\$${N}|[-+]?${N}%)`;
  take(`${N}% trailing stop\\b`, (m) => (ex.trailingStopPct = Number(m[1])));
  take(`\\btrail(?:ing)?(?: stop)?(?: (?:at|of|by))? ${N}%`, (m) => (ex.trailingStopPct = Number(m[1])));
  take(`${N}% (?:stop(?:[- ]?loss)?|sl)\\b`, (m) => (ex.stopLoss = { positionPct: Number(m[1]) }));
  take(`\\b(?:stop(?:[- ]?loss)?|sl)(?: (?:at|of|is))? ${VAL}`, (m) => (ex.stopLoss = level(m)));
  take(`${N}% (?:take[- ]?profit|tp|target)\\b`, (m) => (ex.takeProfit = { positionPct: Number(m[1]) }));
  take(`\\b(?:take[- ]?profit|tp|target)(?: (?:at|of|is))? ${VAL}`, (m) => (ex.takeProfit = level(m)));
  take(`\\b(?:sell|close|exit|get out)(?: (?:it|them|everything))? after ${N} (hours?|days?)\\b`, (m) => (ex.timeExitHours = Number(m[1]) * (/day/i.test(m[2]!) ? 24 : 1)));
  take(`\\bhold (?:it |them )?for ${N} (hours?|days?)\\b`, (m) => (ex.timeExitHours = Number(m[1]) * (/day/i.test(m[2]!) ? 24 : 1)));
  return s;
}

/* ---------------- markets ---------------- */

const PERP_NAMES: Record<string, string> = {
  bitcoin: "BTC", ether: "ETH", ethereum: "ETH", solana: "SOL", dogecoin: "DOGE", oil: "WTIOIL", wti: "WTIOIL", crude: "WTIOIL", "crude oil": "WTIOIL",
  euro: "EURUSD", pound: "GBPUSD", yen: "USDJPY", pepe: "KPEPE", bonk: "KBONK", shib: "KSHIB", google: "GOOGL", tesla: "TSLA", nvidia: "NVDA", apple: "AAPL",
};
/** The perp these words name, exactly: never a market that merely contains one of them. */
function perpNamed(words: string, perps: Row[]): Row | undefined {
  const w = words.toLowerCase().replace(/^\s*(?:the\s+)?(?:price of\s+)?\$?/, "").replace(/(?:'s)?(?:\s+(?:perps?|perpetual|price|stock))?\s*$/, "").trim();
  if (!w) return undefined;
  const label = (r: Row) => r.label.toUpperCase();
  const by = (f: (r: Row) => boolean) => perps.find(f);
  const alias = PERP_NAMES[w];
  return by((r) => label(r) === w.toUpperCase()) ?? (alias ? by((r) => label(r) === alias) : undefined) ?? by((r) => (r.name ?? "").toLowerCase() === w);
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const SMALL = new Set("the a an of on in at to that for will is be being it its their they them and or by this next meeting year yes no market markets odds chance chances probability winning win wins won happening happens reaching reaches reach hitting hits hit falling falls fall rising rises rate rates interest".split(" "));
const SAME: Record<string, string> = { title: "champion", championship: "champion", champions: "champion", btc: "bitcoin", eth: "ethereum", sol: "solana", cuts: "cut", hikes: "hike" };
const terms = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/↑/g, " up ")
    .replace(/↓/g, " down ")
    .replace(/[^a-z0-9.+]+/g, " ")
    .split(" ")
    .map((w) => w.replace(/^\.+|\.+$/g, ""))
    .map((w) => SAME[w] ?? w)
    .filter((w) => w && !SMALL.has(w));

interface Reader {
  catalog: Catalog;
  perps: Row[];
  quotes: string[];
  whole: string;
  signals: Map<string, SignalInput>;
  notes: string[];
  /** What "it", "the price" or "the odds" stands for. */
  it?: Row;
  team?: string;
}

/** The open market these words are about, or a refusal. `trade`: it has to be one Jinx can buy (Jupiter). */
async function outcomeFor(words: string, r: Reader, trade: boolean): Promise<Row> {
  const quoted = words.match(/⟦(\d+)⟧/);
  let text = quoted ? r.quotes[Number(quoted[1])]! : words.trim();
  if (!quoted && r.team) text = text.replace(/\b(?:them|they)\b/i, r.team);
  const fed = !quoted && /\b(?:fed|fomc)\b/i.test(text);
  const now = new Date();
  const queries: string[] = [text];
  let need = terms(text);
  let nearest = false;
  if (fed) {
    const move = /\b(?:cuts?|lowers?|decrease)\b/i.test(text) ? "decrease" : /\b(?:hikes?|raises?|increase)\b/i.test(text) ? "increase" : /\b(?:holds?|no change|pause)\b/i.test(text) ? "change" : null;
    if (!move) unread(words, "Say whether the Fed cuts, hikes or holds, and at which meeting.");
    const month = MONTHS.find((m) => re(`\\b${m}\\b`).test(text));
    nearest = !month;
    if (!month) r.notes.push("Took the next Fed meeting.");
    need = ["fed", ...(month ? [month] : [])];
    queries.unshift(month ? `fed decision ${month}` : "fed decision", "fed");
    const rows = await searchAll(queries, r, trade);
    // The rate decision itself, in the words the market uses ("25 bps decrease"); a plain yes/no "Fed cuts in …?" also counts.
    const hits = rows.filter((x) => {
      const t = terms(questionOf(x));
      const says = t.includes(move!) || (move === "decrease" && t.includes("cut")) || (move === "increase" && t.includes("hike"));
      return says && /^fed (?:decision|cuts?|hikes?|holds?) in \w+\?/i.test(questionOf(x)) && need.every((n) => t.includes(n)) && !/\b50/.test(questionOf(x));
    });
    const pick = nearest ? hits.sort((a, b) => closes(a) - closes(b)).find((x) => closes(x) > now.getTime()) ?? hits[0] : hits[0];
    if (!pick) refuse(`Jinx found no open market for “${text}”.`);
    if (/\d+ bps/.test(questionOf(pick!))) r.notes.push(`This is the market for a ${/\d+ bps/.exec(questionOf(pick!))![0]} move only.`);
    return pick!;
  }
  if (!quoted) {
    // "Bitcoin reaching $60,000 this year": Jupiter lists these as one event with a level per market.
    const level = text.match(/^(?:that\s+)?(\w+)\s+(reach\w*|hit\w*|ris\w+ to|get\w* to|fall\w* to|drop\w* to|fall\w* under|drop\w* under)\s+\$?(\d+(?:\.\d+)?)\s*(?:this year|in (\d{4}))?$/i);
    if (level) {
      const coin = SAME[level[1]!.toLowerCase()] ?? level[1]!.toLowerCase();
      const year = level[4] ?? String(now.getUTCFullYear());
      need = [coin, year, /fall|drop/i.test(level[2]!) ? "down" : "up", level[3]!];
      queries.unshift(`What price will ${coin} hit in ${year}`);
    } else {
      queries.push(need.join(" "), text.replace(/\bchampionship\b|\btitle\b/gi, "champion"));
      if (/this year/i.test(text)) need.push(String(now.getUTCFullYear()));
    }
  }
  if (!need.length) unread(words);
  const rows = await searchAll(queries, r, trade);
  const exact = rows.find((x) => questionOf(x).toLowerCase() === text.toLowerCase() || (x.name ?? "").toLowerCase() === text.toLowerCase());
  if (exact) return exact;
  const scored = rows
    .map((x) => ({ x, t: terms(questionOf(x)) }))
    .filter(({ t }) => need.every((n) => t.includes(n)))
    .sort((a, b) => a.t.length - b.t.length);
  if (!scored.length) refuse(`Jinx found no open market for “${text}”.`);
  const best = scored.filter((s) => s.t.length === scored[0]!.t.length);
  if (best.length > 1) refuse(`“${text}” could be ${best.slice(0, 2).map((b) => `“${questionOf(b.x)}”`).join(" or ")}. Put the market’s name in quotes.`);
  return scored[0]!.x;
}
const questionOf = (r: Row) => (r.instrument.kind === "outcome" ? (r.instrument.question ?? r.name ?? r.label) : r.label);
const closes = (r: Row) => (typeof r.meta?.closeTime === "string" ? Date.parse(r.meta.closeTime) : Infinity);
async function searchAll(queries: string[], r: Reader, trade: boolean): Promise<Row[]> {
  const seen = new Map<string, Row>();
  const lists = await Promise.all([...new Set(queries.map((q) => q.trim()).filter(Boolean))].map((search) => r.catalog.list("predictions", { search, limit: 60 }).catch(() => [])));
  for (const row of lists.flat())
    if (row.instrument.kind === "outcome" && row.instrument.outcome.toUpperCase() === "YES" && !(trade && row.instrument.venue === "polymarket") && !seen.has(row.instrumentKey)) seen.set(row.instrumentKey, row);
  return [...seen.values()];
}

/* ---------------- conditions ---------------- */

function signal(r: Reader, kind: string, params: Record<string, unknown>, name: string, label?: string): string {
  const key = JSON.stringify([kind, params]);
  const had = r.signals.get(key);
  if (had) return had.id;
  let id = sid(name);
  for (let i = 2; [...r.signals.values()].some((s) => s.id === id); i++) id = `${sid(name)}_${i}`;
  r.signals.set(key, { id, kind, params, ...(label ? { label: label.slice(0, 60) } : {}) } as SignalInput);
  return id;
}
const cmp = (op: "gt" | "gte" | "lt" | "lte" | "crosses_above" | "crosses_below", ref: string, value: number | string): Expr =>
  ({ op, left: { ref }, right: typeof value === "string" ? { ref: value } : { value } }) as Expr;

const DROP = "drops?|dropped|falls?|fell|dips?|loses?|lost|is down|goes down|crashes|dumps?|slides?|sinks?|declines?|slips?";
const RISE = "rises?|rose|gains?|jumps?|climbs?|pumps?|rallies|is up|goes up|adds?";
const MOVE = "is|are|goes|go|gets?|stays?|holds?|remains?|trades?|closes?|breaks?|cross(?:es)?|push(?:es)?|moves?|turns?|breaks? out";
/** "breaks above", "stays under", "falls to", "hits": the comparison words before a number. */
const COMPARE = `(?:(?:${MOVE}|${RISE}|${DROP}) )?(?:back )?(?:above|over|past|through|below|under|beneath|to)|pass(?:es)?|tops?|exceeds?|hits?|reach(?:es)?|touch(?:es)?|breaks?|cross(?:es)?|loses?|is at least|is at most`;
function reading(words: string): { dir: Dir; op: "gt" | "gte" | "lt" | "lte" | null; cross: boolean } {
  const w = words.toLowerCase();
  const cross = /^cross/.test(w);
  if (/above|over|past|through|pass|top|exceed/.test(w)) return { dir: "up", op: "gt", cross };
  if (/below|under|beneath|^loses?$/.test(w)) return { dir: "down", op: "lt", cross };
  if (/at least/.test(w)) return { dir: "up", op: "gte", cross };
  if (/at most/.test(w)) return { dir: "down", op: "lte", cross };
  if (/ to$/.test(w) && re(`^(?:${DROP}) `).test(w)) return { dir: "down", op: "lte", cross };
  if (/ to$/.test(w) && re(`^(?:${RISE}) `).test(w)) return { dir: "up", op: "gte", cross };
  return { dir: "either", op: null, cross };
}
/** "hits $140": from below or from above, decided by where the price is now. */
function towards(words: string, now: number | null | undefined, level: number, part: string): Expr["op"] & ("gt" | "gte" | "lt" | "lte" | "crosses_above" | "crosses_below") {
  const c = reading(words);
  if (c.op) return c.cross ? (c.dir === "up" ? "crosses_above" : "crosses_below") : c.op;
  if (now == null) unread(part, "Say “above” or “below” that level.");
  return now! <= level ? "gte" : "lte";
}

const PRONOUN = /^(?:it|its|they|their|the|this|that|price|the price|its price|the market)?$/i;
function perpOf(words: string, r: Reader, part: string): Row {
  const w = words.trim();
  if (PRONOUN.test(w)) {
    if (r.it?.instrument.kind === "perp") return r.it;
    unread(part, "Say which market you mean, like SOL or BTC.");
  }
  const row = perpNamed(w, r.perps);
  if (!row) unread(part);
  r.it ??= row;
  return row!;
}
const barOf = (unit: string) => (/^h|hour/i.test(unit) ? "1h" : /week/i.test(unit) ? "1w" : "1d");

/** One condition, understood in full or refused. */
async function atom(raw: string, r: Reader): Promise<{ when: Expr; forMinutes?: number }> {
  let s = raw.trim().replace(/^(?:if|when|once|that)\s+/i, "");
  let forMinutes: number | undefined;
  const held = s.match(re(`\\s+for (?:at least )?${N} ?(minutes?|mins?|hours?|h|days?)$`));
  if (held) {
    forMinutes = Number(held[1]) * (/^m/i.test(held[2]!) ? 1 : /^h/i.test(held[2]!) ? 60 : 1440);
    s = s.slice(0, held.index);
  }
  const done = (when: Expr) => ({ when, ...(forMinutes != null ? { forMinutes } : {}) });
  let m: RegExpMatchArray | null;

  // Fear & Greed
  if ((m = s.match(re(`^(?:the )?(?:crypto )?FearGreed (${COMPARE}) ${N}$`)))) {
    const id = signal(r, "macro", { series: "FEAR_GREED" }, "fear_greed", "Crypto Fear & Greed");
    const level = Number(m[2]);
    return done(cmp(towards(m[1]!, level <= 50 ? 100 : 0, level, raw), `${id}.value`, level));
  }

  // A team's start to the season
  if ((m = s.match(/^(?:the )?(.+?) wins? (?:at least )?(\d+) of (?:their|its) first (\d+)(?: games)?$/i))) {
    const league = r.whole.match(/\b(nba|wnba|nfl|mlb|nhl|mls)\b/i)?.[1]?.toLowerCase();
    if (!league) unread(raw, "Say which league, like NBA or NFL.");
    r.team = m[1]!;
    const id = signal(r, "sports", { league, team: m[1]! }, m[1]!, `${m[1]!} record (${league!.toUpperCase()})`);
    return done({ op: "and", args: [cmp("gte", `${id}.games_played`, Number(m[3])), cmp("gte", `${id}.wins`, Number(m[2]))] });
  }

  // Funding
  if ((m = s.match(/^(.*?)(?:'s)?\s*\bfunding(?: rate)? (.+)$/i))) {
    const row = perpOf(m[1]!, r, raw);
    const id = signal(r, "funding", { instrument: row.instrument }, `${row.label}_funding`);
    const rest = m[2]!;
    const sign = rest.match(/^(?:turns|flips|goes|is|gets|stays) (negative|positive)$/i);
    if (sign) return done(cmp(/neg/i.test(sign[1]!) ? "lt" : "gt", `${id}.rate_1h_pct`, 0));
    if (/^(?:is|gets) crowded$/i.test(rest)) {
      r.notes.push("Read “crowded” as funding above 0.1% per 8 hours with open interest far above its 30-day normal.");
      return done({ op: "and", args: [cmp("gt", `${id}.rate_8h_pct`, 0.1), cmp("gt", `${id}.oi_zscore_30d`, 2)] });
    }
    const lv = rest.match(re(`^(${COMPARE}) (-?\\d+(?:\\.\\d+)?)%(?: ?(an hour|per hour|hourly|/ ?h|a day|per 8 ?h(?:ours)?|every 8 hours))?$`));
    if (!lv || /day/i.test(lv[3] ?? "")) unread(raw, "Give funding per hour, like “funding is above 0.01% an hour”.");
    if (!lv![3]) r.notes.push("Read the funding rate as per hour.");
    const op = reading(lv![1]!).op;
    if (!op) unread(raw, "Say “above” or “below” that rate.");
    return done(cmp(op!, `${id}.${/8/.test(lv![3] ?? "") ? "rate_8h_pct" : "rate_1h_pct"}`, Number(lv![2])));
  }

  // Open interest
  if ((m = s.match(/^(.*?)(?:'s)?\s*\bopen interest (.+)$/i))) {
    const row = perpOf(m[1]!, r, raw);
    const id = signal(r, "funding", { instrument: row.instrument }, `${row.label}_funding`);
    const bare = m[2]!.match(/^(?:is )?(rising|rises|climbing|up|falling|falls|dropping|down)(?: (?:in|over) (?:an|the last) hour)?$/i);
    if (bare) {
      r.notes.push("Open interest is measured over the last hour.");
      return done(cmp(/ris|climb|up/i.test(bare[1]!) ? "gt" : "lt", `${id}.oi_change_1h_pct`, 0));
    }
    const by = m[2]!.match(re(`^(${RISE}|${DROP}) (?:by |more than |at least )?${N}% (?:in|over) (?:an?|the last) (hour|day)$`));
    if (!by) unread(raw);
    const up = re(`^(?:${RISE})$`).test(by![1]!);
    return done(cmp(up ? "gte" : "lte", `${id}.oi_change_${/hour/i.test(by![3]!) ? "1h" : "24h"}_pct`, (up ? 1 : -1) * Number(by![2])));
  }

  // RSI
  if ((m = s.match(/^(.*?)(?:'s)?\s*\b(?:(1m|5m|15m|30m|1h|4h|1d|1w|hourly|daily|weekly)[- ]?)?RSI (.+)$/i))) {
    const row = perpOf(m[1]!.replace(/\b(?:the|its)\b/gi, ""), r, raw);
    const bar = { hourly: "1h", daily: "1d", weekly: "1w" }[m[2]?.toLowerCase() ?? ""] ?? m[2]?.toLowerCase() ?? "1h";
    if (!m[2]) r.notes.push("Read RSI on the 1-hour chart.");
    const id = signal(r, "indicator", { instrument: row.instrument, interval: bar }, `${row.label}_${bar}`);
    const lv = m[3]!.match(re(`^(${COMPARE}) ${N}$`));
    if (!lv) unread(raw, "Give RSI a level, like “RSI is below 30”.");
    const level = Number(lv![2]);
    return done(cmp(towards(lv![1]!, level <= 50 ? 100 : 0, level, raw), `${id}.rsi_14`, level));
  }

  // Moving averages, highs and lows
  if ((m = s.match(re(`^(.*?)\\s*\\b(${COMPARE}) (?:its |the )?(\\d+)[- ](day|hour|week) (?:(simple|exponential) )?(moving average|average|sma|ema|ma|high|low)$`)))) {
    const row = perpOf(m[1]!, r, raw);
    const n = Number(m[3]);
    if (n < 2 || n > 300) unread(raw);
    const what = m[6]!.toLowerCase();
    const field = what === "high" ? "high" : what === "low" ? "low" : what === "ema" || /exp/i.test(m[5] ?? "") ? "ema" : "sma";
    const ready = { sma: [20, 50, 100, 200], ema: [9, 20, 21, 50, 200], high: [20], low: [20] }[field]!.includes(n);
    const id = signal(r, "indicator", { instrument: row.instrument, interval: barOf(m[4]!), ...(ready ? {} : { length: n }) }, `${row.label}_${barOf(m[4]!)}`);
    const c = reading(m[2]!);
    const op = c.op ?? (field === "high" ? "gt" : field === "low" ? "lt" : null);
    if (!op) unread(raw, "Say “above” or “below” that average.");
    return done(cmp(c.cross ? (op!.startsWith("g") ? "crosses_above" : "crosses_below") : op!, `${id}.price`, `${id}.${field}_${ready ? n : "n"}`));
  }

  // Odds: the chance of YES, or a price in cents
  const oddsMove = s.match(re(`^(.+?) (${RISE}|${DROP}|moves?) (?:by |more than |at least )?${N} ?(?:points|pp|¢) in a day$`));
  const oddsLevel = s.match(re(`^(.+?) (${COMPARE}) ${N}(%|¢)$`));
  const od = oddsMove ?? oddsLevel;
  if (od) {
    const row = await oddsSubject(od[1]!, r, raw);
    if (row) {
      // Jupiter publishes no 24-hour change, so a rule on it would never fire.
      if (oddsMove && row.instrument.kind === "outcome" && row.instrument.venue !== "polymarket") unread(raw, "Jupiter doesn’t publish how odds moved over a day. Use a level, like “if the odds pass 60%”.");
      const id = signal(r, "odds", { instrument: row.instrument }, "odds", questionOf(row));
      if (oddsMove) {
        const v = Number(oddsMove[3]);
        if (/^move/i.test(oddsMove[2]!)) return done({ op: "gte", left: { op: "abs", arg: { ref: `${id}.change_24h_pp` } }, right: { value: v } });
        const up = re(`^(?:${RISE})$`).test(oddsMove[2]!);
        return done(cmp(up ? "gte" : "lte", `${id}.change_24h_pp`, up ? v : -v));
      }
      const p = Number(oddsLevel![3]) / 100;
      if (p <= 0 || p >= 1) unread(raw, "Odds are between 1% and 99%.");
      return done(cmp(towards(oddsLevel![2]!, row.price, p, raw), `${id}.prob`, +p.toFixed(4)));
    }
  }

  // Price moves: "drops 4% in a day"
  if ((m = s.match(re(`^(.*?)\\s*\\b(${DROP}|${RISE}) (?:by |more than |at least |over )?${N}%(?: (?:in|over|within|on) (?:(?:a|an|one|the|the last|the past) )?(?:(\\d+) ?)?(minutes?|mins?|m|hours?|h|days?|d|weeks?))?$`)))) {
    const row = perpOf(m[1]!, r, raw);
    const up = !re(`^(?:${DROP})$`).test(m[2]!);
    const v = (up ? 1 : -1) * Number(m[3]);
    const n = Number(m[4] ?? 1), u = (m[5] ?? "").toLowerCase();
    if (!u) r.notes.push(`Read “${m[2]} ${m[3]}%” as over 24 hours.`);
    const hours = !u ? 24 : u.startsWith("m") ? n / 60 : u.startsWith("h") ? n : u.startsWith("d") ? n * 24 : n * 168;
    const field = hours === 24 ? "change_24h_pct" : hours === 1 ? "change_1h_pct" : Math.abs(hours - 5 / 60) < 1e-9 ? "change_5m_pct" : null;
    if (field) return done(cmp(up ? "gte" : "lte", `${signal(r, "price", { instrument: row.instrument }, `${row.label}_price`)}.${field}`, v));
    const daily = hours % 24 === 0;
    const length = daily ? hours / 24 : hours;
    if (!Number.isInteger(length) || length < 2 || length > 300) unread(raw, "Use 5 minutes, or a number of hours, days or weeks.");
    const id = signal(r, "indicator", { instrument: row.instrument, interval: daily ? "1d" : "1h", length }, `${row.label}_${length}${daily ? "d" : "h"}`);
    return done(cmp(up ? "gte" : "lte", `${id}.change_n_pct`, v));
  }
  if ((m = s.match(/^(.*?)\s*\bis (up|down) (?:on the day|today)$/i))) {
    const row = perpOf(m[1]!, r, raw);
    return done(cmp(/up/i.test(m[2]!) ? "gt" : "lt", `${signal(r, "price", { instrument: row.instrument }, `${row.label}_price`)}.change_24h_pct`, 0));
  }

  // Price levels: "breaks $1,600", "falls to 140"
  if ((m = s.match(re(`^(.*?)\\s*\\b(${COMPARE}) \\$?${N}$`)))) {
    const row = perpOf(m[1]!, r, raw);
    return done(cmp(towards(m[2]!, row.price, Number(m[3]), raw), `${signal(r, "price", { instrument: row.instrument }, `${row.label}_price`)}.price`, Number(m[3])));
  }
  return unread(raw);
}

/** The market an odds phrase is about, or null when it isn't about odds at all. */
async function oddsSubject(words: string, r: Reader, part: string): Promise<Row | null> {
  const w = words.trim();
  const named = w.match(/^(?:the |polymarket's |jupiter's )*(?:odds|chances?|probability) (?:of|for|that|on) (.+)$/i) ?? w.match(/^(?:the )?(.+?)(?:'s)? odds$/i);
  if (named && !/^(?:the|their|its|title|their title|the title)$/i.test(named[1]!)) {
    const row = await outcomeFor(named[1]!, r, false);
    r.it ??= row;
    return row;
  }
  if (/^(?:the |their |its )?(?:title )?(?:odds|chances?)$|^(?:they|it|yes|the price|price)$/i.test(w)) {
    if (r.it?.instrument.kind === "outcome") return r.it;
    if (/odds|chance/i.test(w)) unread(part, "Say which market’s odds you mean.");
  }
  return null;
}

/** "A and B", "A while B" or "A or B". */
async function condition(text: string, r: Reader): Promise<{ when: Expr; forMinutes?: number }> {
  const parts = text.split(/\s*,?\s+(?:and|while|as long as)\s+/i);
  const either = text.split(/\s*,?\s+or\s+/i);
  if (parts.length > 1 && either.length > 1) unread(text, "Use either “and” or “or” in one rule, not both.");
  const list = either.length > 1 ? either : parts;
  const atoms = [];
  for (const p of list) atoms.push(await atom(p, r));
  if (atoms.length === 1) return atoms[0]!;
  if (atoms.some((a) => a.forMinutes != null)) unread(text, "A rule with “for 8 hours” can only have one condition here.");
  const op = either.length > 1 ? "or" : "and";
  return { when: { op, args: atoms.flatMap((a) => (a.when.op === op ? (a.when as { args: Expr[] }).args : [a.when])) } as Expr };
}

/* ---------------- trades ---------------- */

const VERB = "(?:then )?(?:go (?:long|short)|(?:open|take|enter) (?:an? )?(?:\\d|long|short)|buy|long|short|put \\$|bet \\$)";

function parseLegs(text: string): { legs: Leg[]; under: string | null } {
  let t = text.trim().replace(/^then\s+/i, "").replace(/[,\s]*\b(?:right now|right away|now|at market)\b/gi, " ").replace(/\s+/g, " ").trim();
  let usd: number | null = null, pct: number | null = null, each = false;
  const each1 = t.match(re(`[,\\s]*(?:with )?\\$${N} (?:on |in |for )?each$`));
  if (each1) {
    usd = Number(each1[1]);
    each = true;
    t = t.slice(0, each1.index).trim();
  }

  const outcome = (yes: "YES" | "NO", rest: string): { legs: Leg[]; under: string | null } => {
    let what = rest.trim();
    if (usd == null) what = what.replace(re(`(?:^|\\s+)(?:with|for) \\$${N}\\b`), (_, n: string) => ((usd = Number(n)), " ")).trim();
    const lim = what.match(re(`^(.*?)\\s*(?:at |for )?\\b((?:under|below|above|over) ${N}¢)$`));
    if (lim) what = lim[1]!;
    what = what.replace(/^on\s+/i, "").trim();
    return { legs: [{ side: "long", leverage: null, usd, pct, each: false, what, outcome: yes }], under: lim ? lim[2]! : null };
  };
  const yn = t.match(/^buy (yes|no)\b(.*)$/i);
  if (yn) return outcome(yn[1]!.toUpperCase() as "YES" | "NO", yn[2]!);
  const put = t.match(re(`^(?:put|bet) \\$${N} on (.+)$`));
  if (put) {
    usd = Number(put[1]);
    return outcome("YES", put[2]!);
  }

  const legs: Leg[] = [];
  // A comma only starts a new trade when a side follows it: "long SOL, 3x, $100" is one trade.
  for (const piece of t.replace(/\s*,\s*(?!(?:an? )?(?:go )?(?:long|short|buy)\b)/gi, " ").split(/\s*,?\s+and\s+|\s*,\s*/i)) {
    let p = ` ${piece} `;
    const cut = (pattern: string) => {
      const m = p.match(re(pattern));
      if (m) p = `${p.slice(0, m.index)} ${p.slice(m.index! + m[0].length)}`;
      return m;
    };
    const share = cut(`(?:with |using )?${N}% of (?:my |the )?(?:account|budget|money|balance)\\b`);
    const money = cut(`(?:with |for )?\\$${N}(?: of margin)?(?: of\\b)?(?= )`);
    const lev = cut(`(?:at |with )?${N}x(?: leverage)?\\b`);
    const side = cut("\\b(?:go )?(long|short)\\b") ?? cut("\\b(buy)\\b");
    const what = p.replace(/\b(?:open|take|enter|an?|on|the|position|in|of|with|it|them)\b/gi, " ").replace(/\s+/g, " ").trim();
    const prev = legs.at(-1);
    if (!side && !prev) unread(text);
    legs.push({
      side: side ? (/short/i.test(side[1]!) ? "short" : "long") : prev!.side,
      leverage: lev ? Number(lev[1]) : side ? null : prev!.leverage,
      usd: money ? Number(money[1]) : usd,
      pct: share ? Number(share[1]) : pct,
      each: each || Boolean(money),
      what,
      outcome: null,
    });
  }
  // "Long BTC and ETH with $100": $100 each, or together? Never guessed.
  if (legs.length > 1 && legs.some((l) => l.usd != null) && legs.some((l) => l.usd == null)) refuse("Say the amount for each trade, like “with $100 on each”.");
  return { legs, under: null };
}

/** "Sell if they pass 70%", "sell above 45%", "sell at 55¢", "close when funding turns positive". */
async function closing(tail: string, r: Reader, ex: Exits, held: Leg[]): Promise<{ when: Expr; forMinutes?: number } | null> {
  const outcome = held.length === 1 && held[0]!.outcome != null;
  const at = tail.match(re(`^(?:at|for) ${N}¢$`));
  if (at && outcome) {
    ex.takeProfit = { prob: Number(at[1]) / 100 };
    return null;
  }
  const bare = tail.match(re(`^((?:back )?(?:above|over|under|below)) ${N}(%|¢)$`));
  if (bare && outcome) return condition(`the odds ${bare[1]} ${bare[2]}${bare[3]}`, r);
  const cond = tail.match(/^(?:if|when|once|as soon as)\s+(.+)$/i);
  if (!cond) unread(`sell ${tail}`);
  if (!outcome && re(`^(?:it|the price) (?:${DROP}|${RISE}) (?:by )?${N}%$`).test(cond![1]!)) unread(tail, "For a stop or a target, write “10% stop” or “take profit at 10%”.");
  return condition(cond![1]!, r);
}

/* ---------------- the whole sentence ---------------- */

export async function templateStrategy(thesis: string, catalog: Catalog): Promise<GenerateResult> {
  const { text, quotes } = normalize(thesis);
  if (!text) unread(thesis || " ");
  const r: Reader = { catalog, perps: await catalog.list("perps", { limit: 1_000 }), quotes, whole: text, signals: new Map(), notes: [] };
  const exits: Exits = {};
  let entry: string | null = null;
  const sells: string[] = [];

  for (const sentence of text.split(/[.!?;]+\s+|[.!?;]+$|\n+/).filter((s) => s.trim())) {
    let s = takeExits(sentence, exits);
    const sell = s.match(/(?:^|,\s*(?:and |then )?|\s+and |\s+then )(?:sell|close|exit|get out)\b(?: (?:it|them|everything|all|the position|the trade))?\s+(.+)$/i);
    if (sell) {
      sells.push(sell[1]!.trim());
      s = s.slice(0, sell.index).trim();
    }
    s = s.replace(/^[\s,]+|[\s,]+$/g, "");
    if (!s) continue;
    if (entry) unread(s, re(`^${VERB}`).test(s) ? "Put one trade in each strategy." : undefined);
    entry = s;
  }
  if (!entry) return unread(text);

  // An alert, no trade
  const alert = entry.match(/^(?:alert|tell|notify|ping|message) me (?:if|when|once) (.+)$/i);
  if (alert) {
    if (sells.length || Object.keys(exits).length) unread(text, "An alert has nothing to sell.");
    const c = await condition(alert[1]!, r);
    return finish(thesis, r, `Alert: ${thesis.replace(/^\s*\w+ me (?:if|when|once) /i, "")}`, [{ id: "entry", ...c, cooldownMinutes: 240 }], [{ id: "alert", type: "notify", on: ["entry"], message: thesis.trim().slice(0, 280) }], 1);
  }

  // "If …, go long …" or "Long … if …"
  let trade: string, cond: string | null;
  const lead = entry.match(/^(?:if|when|once|whenever|as soon as)\s+(.+)$/i);
  if (lead) {
    const m = lead[1]!.match(re(`^(.+?)(?:,\\s*|\\s+then\\s+)(${VERB}.*)$`)) ?? lead[1]!.match(re(`^(.+?)\\s+(${VERB}.*)$`));
    if (!m) return unread(entry);
    [trade, cond] = [m[2]!, m[1]!];
  } else {
    const m = entry.match(/^(.+?),?\s+(?:if|when|once|whenever|as soon as)\s+(.+)$/i);
    [trade, cond] = m ? [m[1]!, m[2]!] : [entry, null];
  }
  if (!re(`^${VERB}`).test(trade.trim())) return unread(trade);

  // "Long SOL at $50": when it gets there.
  const limit = trade.match(re(`^(.+?)\\s+at \\$${N}$`));
  if (limit) trade = limit[1]!;
  const { legs, under } = parseLegs(trade);
  if (limit && (legs.length > 1 || legs[0]!.outcome)) unread(entry);
  // The markets the trade names come first, so "it" in the condition has something to point at…
  const team = cond?.match(/^(?:the )?(.+?) wins? (?:at least )?\d+ of /i)?.[1];
  if (team) r.team = team;
  for (const l of legs) {
    if (!l.what) continue;
    l.row = l.outcome ? await outcomeFor(l.what, r, true) : perpNamed(l.what, r.perps);
    // A known market with words left over is a sentence half read; anything else is a market that isn't there.
    if (!l.row && l.what.split(" ").length > 1 && l.what.split(" ").some((w) => perpNamed(w, r.perps))) unread(trade);
    if (!l.row) refuse(`“${l.what}” isn’t a market on Phoenix.`);
    r.it ??= l.row;
  }
  const when = [cond, under ? `the odds are ${under}` : null, limit ? `it hits $${limit[2]}` : null].filter(Boolean).join(" and ");
  const c = when ? await condition(when, r) : null;
  // …and a trade that names none ("go long 3x") is in the one market the condition is about.
  for (const l of legs) {
    if (l.row) continue;
    if (!r.it || (r.it.instrument.kind === "outcome") !== (l.outcome != null)) unread(trade, "Say which market to trade, like SOL or BTC.");
    if (l.outcome && r.it!.instrument.kind === "outcome" && r.it!.instrument.venue === "polymarket") refuse("That market is watch only: it isn’t open on Jupiter.");
    l.row = r.it;
  }

  const first = legs[0]!.row!;
  const entryTrigger = c
    ? { id: "entry", ...c }
    : { id: "entry", label: "Right away", when: first.instrument.kind === "outcome" ? cmp("gt", `${signal(r, "odds", { instrument: first.instrument }, "odds", questionOf(first))}.prob`, 0) : cmp("gt", `${signal(r, "price", { instrument: first.instrument }, `${first.label}_price`)}.price`, 0), maxFires: 1 };

  const closers = [];
  for (const s of sells) {
    const x = await closing(s, r, exits, legs);
    if (x) closers.push({ id: closers.length ? `exit_${closers.length + 1}` : "exit", ...x });
  }

  let maxLeverage = 1;
  const actions: ActionInput[] = legs.map((l, i) => {
    const row = l.row!;
    const lev = l.leverage ?? 1;
    if (lev < 1) unread(trade);
    if (row.maxLeverage && lev > row.maxLeverage) refuse(`${row.label} goes up to ${row.maxLeverage}× on Phoenix, not ${lev}×.`);
    if (l.outcome && l.usd != null && l.usd < 5) refuse("Prediction market orders start at $5.");
    maxLeverage = Math.max(maxLeverage, lev);
    return {
      id: legs.length > 1 ? `open_${i + 1}` : "open",
      type: "open",
      on: ["entry"],
      instrument: l.outcome && row.instrument.kind === "outcome" ? { ...row.instrument, outcome: l.outcome } : row.instrument,
      side: l.side,
      // No amount written: the budget picked at the start, shared between the trades.
      size: l.usd != null ? { unit: "usd", value: l.usd } : { unit: "pct_equity", value: l.pct ?? Math.floor(10_000 / legs.length) / 100 },
      ...(l.outcome ? { order: { type: "market", maxSlippageBps: 500 } } : { leverage: lev }),
      exits,
    } as ActionInput;
  });
  if (closers.length) actions.push({ id: "close", type: "close", on: closers.map((x) => x.id), target: "all" });

  const name = legs.map((l) => (l.outcome ? `${l.outcome} on ${questionOf(l.row!)}` : `${l.side === "long" ? "Long" : "Short"} ${l.row!.label}${l.leverage && l.leverage > 1 ? ` ${fmt(l.leverage)}×` : ""}`)).join(", ");
  return finish(thesis, r, name, [entryTrigger, ...closers], actions, maxLeverage);
}

function finish(thesis: string, r: Reader, name: string, triggers: StrategyInput["triggers"], actions: ActionInput[], maxLeverage: number): GenerateResult {
  const v = validateStrategy({
    schemaVersion: 1,
    id: slug(name).padEnd(2, "x"),
    name: name.length > 80 ? `${name.slice(0, 79).trimEnd()}…` : name,
    thesis,
    signals: [...r.signals.values()],
    triggers,
    actions,
    risk: { maxPositionPct: 100, maxLeverage: Math.max(5, maxLeverage) },
  });
  if (!v.ok) throw new GenerationError(`Jinx couldn’t turn that into a strategy: ${v.errors.map((e) => e.message).join("; ")}. Nothing was created.`);
  return { strategy: v.strategy, warnings: v.warnings, rationale: [...new Set(r.notes)].join(" "), source: "template", notes: [] };
}
