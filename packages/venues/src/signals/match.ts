import type { Http } from "../http.ts";
import type { SignalProvider } from "../types.ts";
import { defineProvider, type Fields, type SignalOf } from "./common.ts";

/**
 * match: one game, live, from ESPN's public scoreboards and match summaries (no key). The team's
 * game in play now, else one that ended in the last few hours, else its next one in the coming
 * week (or the one on `date`, against `opponent`, when they're given). Soccer games also have
 * who scored first, red cards and the line-ups (out about an hour before kick-off).
 */
export const ESPN_SITE_URL = "https://site.api.espn.com/apis/site/v2/sports";

/** Jinx's league names → ESPN's paths. */
export const MATCH_LEAGUES: Record<string, string> = {
  epl: "soccer/eng.1",
  laliga: "soccer/esp.1",
  bundesliga: "soccer/ger.1",
  seriea: "soccer/ita.1",
  ligue1: "soccer/fra.1",
  eredivisie: "soccer/ned.1",
  primeira: "soccer/por.1",
  mls: "soccer/usa.1",
  ucl: "soccer/uefa.champions",
  uel: "soccer/uefa.europa",
  uecl: "soccer/uefa.europa.conf",
  fa_cup: "soccer/eng.fa",
  efl_cup: "soccer/eng.league_cup",
  world_cup: "soccer/fifa.world",
  nba: "basketball/nba",
  wnba: "basketball/wnba",
  ncaab: "basketball/mens-college-basketball",
  nfl: "football/nfl",
  ncaaf: "football/college-football",
  mlb: "baseball/mlb",
  nhl: "hockey/nhl",
};

interface Team { id?: string; displayName?: string; shortDisplayName?: string; name?: string; location?: string; abbreviation?: string }
interface Competitor { homeAway?: string; score?: string | number; team: Team }
interface Status { displayClock?: string; period?: number; type?: { state?: string; completed?: boolean; name?: string } }
interface Event { id: string; date: string; competitions: { competitors: Competitor[]; status?: Status }[]; status?: Status }
interface KeyEvent { type?: { type?: string }; team?: { id?: string }; scoringPlay?: boolean; text?: string }
interface RosterEntry { starter?: boolean; athlete?: { displayName?: string; shortName?: string; lastName?: string } }
interface Summary {
  keyEvents?: KeyEvent[];
  scoringPlays?: { team?: { id?: string } }[];
  rosters?: { team?: { id?: string }; roster?: RosterEntry[] }[];
}

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** What people call teams that ESPN spells differently. */
const ALIAS: Record<string, string> = {
  "man utd": "manchester united",
  "man u": "manchester united",
  "man city": "manchester city",
  "spurs": "tottenham hotspur",
  "wolves": "wolverhampton wanderers",
  "forest": "nottingham forest",
  "psg": "paris saint germain",
  "bayern": "bayern munich",
  "barca": "barcelona",
  "inter": "internazionale",
  "inter milan": "internazionale",
  "atletico": "atletico madrid",
  "real": "real madrid",
  "juve": "juventus",
  "dortmund": "borussia dortmund",
  "leverkusen": "bayer leverkusen",
};
const namesOf = (t: Team) => [t.displayName, t.shortDisplayName, t.name, t.location, t.abbreviation].filter((x): x is string => !!x).map(norm);
const scoreFor = (names: string[], want: string) =>
  !want ? 0 : names.includes(want) ? 2 : names.some((n) => (want.length >= 4 && n.includes(want)) || (n.length >= 4 && want.includes(n))) ? 1 : 0;
/**
 * 2 for an exact name, 1 for a partial one, 0 for none. The name as written and its alias both
 * count, so "Spurs" is Tottenham in the Premier League and still San Antonio in the NBA.
 */
export function teamScore(t: Team, q: string): number {
  const n = norm(q), names = namesOf(t);
  return Math.max(scoreFor(names, n), n in ALIAS ? scoreFor(names, ALIAS[n]!) : 0);
}

/** "35'" → 35, "90'+5'" → 95, "45'+2'" → 47; null when there's no clock to read. */
export function minuteOf(clock: string | undefined): number | null {
  const m = /^(\d+)'?(?:\s*\+\s*(\d+))?/.exec((clock ?? "").trim());
  return m ? Number(m[1]) + (m[2] ? Number(m[2]) : 0) : null;
}

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
const DAY = 86_400_000;

interface Game { ev: Event; start: number; state: "pre" | "in" | "post"; us: Competitor; them: Competitor; score: number }

/** The games on one league's day where `team` plays (and `opponent`, when given). */
function gamesIn(events: Event[], team: string, opponent?: string): Game[] {
  const out: Game[] = [];
  for (const ev of events) {
    const comp = ev.competitions?.[0];
    if (!comp || comp.competitors.length !== 2) continue;
    const st = comp.status ?? ev.status;
    const state = st?.type?.state === "in" ? "in" : st?.type?.state === "post" ? "post" : "pre";
    for (const [a, b] of [[comp.competitors[0]!, comp.competitors[1]!], [comp.competitors[1]!, comp.competitors[0]!]] as const) {
      const score = teamScore(a.team, team);
      if (!score || (opponent && !teamScore(b.team, opponent))) continue;
      out.push({ ev, start: Date.parse(ev.date), state, us: a, them: b, score });
    }
  }
  return out;
}

/**
 * Which game the signal means: in play, else ended in the last 8 hours, else the next to start.
 * A loose name that fits more than one team ("United") means nothing, so it reads as unknown
 * rather than as a guess.
 */
export function pickGame(all: Game[], now: number): Game | null {
  const best = Math.max(0, ...all.map((g) => g.score));
  const games = all.filter((g) => g.score === best);
  if (!games.length) return null;
  if (best === 1 && new Set(games.map((g) => g.us.team.id ?? g.us.team.displayName)).size > 1) return null;
  const live = games.find((g) => g.state === "in");
  if (live) return live;
  const ended = games.filter((g) => g.state === "post" && g.start <= now && now - g.start < 11 * 3_600_000).sort((a, b) => b.start - a.start)[0];
  if (ended) return ended;
  return games.filter((g) => g.state === "pre" && g.start > now - 3 * 3_600_000).sort((a, b) => a.start - b.start)[0] ?? null;
}

const num = (v: string | number | undefined) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** The fields for one game, from its scoreboard entry and (when fetched) its summary. */
export function matchFields(g: Game, sum: Summary | null, now: number, player?: string): Fields {
  const comp = g.ev.competitions[0]!;
  const st = comp.status ?? g.ev.status;
  const live = g.state === "in", finished = g.state === "post" && st?.type?.completed !== false;
  const started = g.state !== "pre";
  const us = started ? (num(g.us.score) ?? 0) : 0, them = started ? (num(g.them.score) ?? 0) : 0;
  const soccer = !!sum?.keyEvents;
  const usId = g.us.team.id, themId = g.them.team.id;

  // Who scored first: soccer's key events in order (or a sport's scoring plays). A goal is the
  // side whose score went up in the event's own "Leeds United 0, Manchester United 1", so an own
  // goal counts for the side that got it; failing that, the team the event names.
  let first: "us" | "them" | null = null;
  if (sum) {
    const plays = sum.keyEvents ? sum.keyEvents.filter((e) => e.scoringPlay) : (sum.scoringPlays ?? []);
    const e = plays[0] as KeyEvent | undefined;
    if (e) {
      const read = (t: Team) => {
        for (const n of [t.displayName, t.shortDisplayName].filter((x): x is string => !!x)) {
          const m = new RegExp(`${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+(\\d+)`).exec(e.text ?? "");
          if (m) return Number(m[1]);
        }
        return null;
      };
      const a = read(g.us.team), b = read(g.them.team);
      first = a != null && b != null && a + b === 1 ? (a === 1 ? "us" : "them") : e.team?.id === usId ? "us" : e.team?.id === themId ? "them" : null;
    }
  }
  const anyScore = us + them > 0;
  const reds = (id: string | undefined) => (sum?.keyEvents ? sum.keyEvents.filter((e) => /red/.test(e.type?.type ?? "") && e.team?.id === id).length : null);

  // Line-ups: who starts, who is on the bench, for a player you name (any side, so "if Haaland
  // doesn't start" works whichever team it's watched from).
  const rosters = sum?.rosters ?? [];
  const lineupKnown = rosters.some((r) => r.roster?.some((p) => p.starter));
  let starting: boolean | null = null, inSquad: boolean | null = null;
  if (player && lineupKnown) {
    const q = norm(player);
    // The full name, or one whole word of it ("Haaland"), never part of a word.
    const hit = rosters.flatMap((r) => r.roster ?? []).find((p) => [p.athlete?.displayName, p.athlete?.shortName, p.athlete?.lastName].some((n) => n && (norm(n) === q || ` ${norm(n)} `.includes(` ${q} `))));
    starting = !!hit?.starter;
    inSquad = !!hit;
  }

  return {
    minutes_to_kickoff: Math.round((g.start - now) / 60_000),
    live,
    finished,
    minute: live && soccer ? minuteOf(st?.displayClock) : null,
    half_time: live && /HALFTIME/i.test(st?.type?.name ?? ""),
    period: started ? (st?.period ?? null) : null,
    team_score: us,
    opponent_score: them,
    lead: us - them,
    // Unknown (rather than a guess) when both have scored and the order can't be read.
    team_scored_first: !anyScore ? false : first ? first === "us" : us > 0 && them === 0 ? true : them > 0 && us === 0 ? false : null,
    opponent_scored_first: !anyScore ? false : first ? first === "them" : them > 0 && us === 0 ? true : us > 0 && them === 0 ? false : null,
    team_red_cards: soccer ? reds(usId) : null,
    opponent_red_cards: soccer ? reds(themId) : null,
    won: finished ? us > them : null,
    drew: finished ? us === them : null,
    lost: finished ? us < them : null,
    home: g.us.homeAway === "home",
    lineup_known: sum ? lineupKnown : false,
    player_starting: starting,
    player_in_squad: inSquad,
  };
}

export function matchProvider(http: Http, base = ESPN_SITE_URL, onError?: (k: string, e: unknown) => void): SignalProvider {
  return defineProvider(
    ["match"],
    "live",
    async (s: SignalOf<"match">, now) => {
      const path = MATCH_LEAGUES[s.params.league];
      if (!path) return null;
      const board = async (day: number) => {
        const key = dayKey(day);
        // Today's and yesterday's games change by the minute; later days hardly at all.
        const ttlMs = day < now + DAY / 2 ? 20_000 : 10 * 60_000;
        const extra = path.includes("college") ? "&limit=500" : "";
        const r = await http.json<{ events?: Event[] }>(`${base}/${path}/scoreboard?dates=${key}${extra}`, { ttlMs, timeoutMs: 15_000 }).catch(() => ({ events: [] }));
        return gamesIn(r.events ?? [], s.params.team, s.params.opponent);
      };
      let games: Game[];
      if (s.params.date) {
        const d = Date.parse(`${s.params.date}T12:00:00Z`);
        games = (await Promise.all([d - DAY, d, d + DAY].map(board))).flat().filter((g) => {
          // The day in UTC or in US Eastern time (ESPN's own), so a late kick-off still counts.
          const et = new Date(g.start - 4 * 3_600_000).toISOString().slice(0, 10);
          return g.ev.date.slice(0, 10) === s.params.date || et === s.params.date;
        });
      } else {
        games = (await Promise.all([now - DAY, now].map(board))).flat();
        for (let i = 1; i <= 7 && !pickGame(games, now); i++) games.push(...(await board(now + i * DAY)));
      }
      const g = pickGame(games, now);
      if (!g) return null;
      // The summary (goals, cards, line-ups) once the game is near or under way.
      const near = g.state !== "pre" || g.start - now < 3 * 3_600_000;
      const sum = near
        ? await http
            .json<Summary>(`${base}/${path}/summary?event=${encodeURIComponent(g.ev.id)}`, { ttlMs: g.state === "post" ? 5 * 60_000 : 20_000, timeoutMs: 15_000 })
            .catch(() => null)
        : null;
      return matchFields(g, sum, now, s.params.player);
    },
    onError
  );
}
