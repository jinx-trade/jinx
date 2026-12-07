import { describe, expect, it } from "vitest";
import { Http } from "../src/http.ts";
import { matchProvider, minuteOf, teamScore } from "../src/signals/match.ts";
import { fixture, mockFetch } from "./helpers.ts";

/** Leeds United 1–1 Manchester United, 18 Oct 2026 (ESPN, trimmed): Mbeumo 35', Calvert-Lewin 51'. */
const BOARD = fixture("espn-epl-scoreboard-20261018.json");
const SUMMARY = fixture("espn-epl-summary-lee-man.json");
const KICKOFF = Date.parse("2026-10-18T13:00Z");
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** The same game in another state: `edit` changes its scoreboard entry, `events` its key events. */
function game(edit: (comp: any) => void, events?: (e: any[]) => any[]) {
  const board = clone(BOARD);
  const ev = board.events.find((e: any) => e.id === "401879260");
  edit(ev.competitions[0]);
  board.events = [ev];
  const sum = clone(SUMMARY);
  if (events) sum.keyEvents = events(sum.keyEvents);
  return { board, sum };
}
const UPTO = (minute: number) => (es: any[]) => es.filter((e) => e.type?.type === "kickoff" || (minuteOf(e.clock?.displayValue) ?? 999) <= minute);

function provider(board: object, sum: object) {
  const f = mockFetch((url) => (url.includes("/scoreboard?dates=20261018") ? board : url.includes("/scoreboard") ? { events: [] } : url.includes("/summary?event=401879260") ? sum : undefined));
  return { f, p: matchProvider(new Http({ fetch: f, retries: 0, sleep: async () => {} })) };
}
const sig = (params: Record<string, unknown>) => ({ id: "m", kind: "match", params: { league: "epl", ...params } }) as never;

describe("live match signal", () => {
  it("reads the match clock", () => {
    expect(minuteOf("35'")).toBe(35);
    expect(minuteOf("45'+2'")).toBe(47);
    expect(minuteOf("90'+5'")).toBe(95);
    expect(minuteOf("")).toBeNull();
  });

  it("knows teams by their names, nicknames and what fans call them", () => {
    const mu = { displayName: "Manchester United", shortDisplayName: "Man United", abbreviation: "MAN" };
    for (const q of ["Manchester United", "Man United", "man utd", "MAN"]) expect(teamScore(mu, q)).toBe(2);
    expect(teamScore(mu, "Manchester")).toBe(1);
    expect(teamScore(mu, "Leeds")).toBe(0);
    expect(teamScore({ displayName: "Tottenham Hotspur", shortDisplayName: "Tottenham", abbreviation: "TOT" }, "Spurs")).toBe(2);
    expect(teamScore({ displayName: "San Antonio Spurs", shortDisplayName: "Spurs", abbreviation: "SA" }, "Spurs")).toBe(2);
  });

  it("reads a finished game from either side: score, who scored first, the result, the line-ups", async () => {
    const { p, f } = provider(BOARD, SUMMARY);
    const now = KICKOFF + 2.5 * 3_600_000;
    const mu = await p.fetch(sig({ team: "Man Utd", opponent: "Leeds", player: "Mbeumo" }), now);
    expect(mu?.fields).toMatchObject({
      live: false, finished: true, team_score: 1, opponent_score: 1, lead: 0,
      team_scored_first: true, opponent_scored_first: false, team_red_cards: 0, opponent_red_cards: 0,
      won: false, drew: true, lost: false, home: false, lineup_known: true, player_starting: true, player_in_squad: true,
    });
    expect(mu?.fields.minutes_to_kickoff).toBe(-150);
    const leeds = await p.fetch(sig({ team: "Leeds United", player: "Mount" }), now);
    expect(leeds?.fields).toMatchObject({ home: true, team_scored_first: false, opponent_scored_first: true, drew: true, player_starting: false, player_in_squad: true });
    const haaland = await p.fetch(sig({ team: "Leeds", player: "Haaland" }), now);
    expect(haaland?.fields).toMatchObject({ player_starting: false, player_in_squad: false });
    expect(f.calls.some((c) => c.url.includes("soccer/eng.1/summary?event=401879260"))).toBe(true);
  });

  it("follows a game in play: Leeds score first, the minute, no result yet", async () => {
    const { board, sum } = game(
      (c) => {
        c.status = { displayClock: "52'", period: 2, type: { state: "in", completed: false, name: "STATUS_SECOND_HALF" } };
        c.competitors.find((x: any) => x.homeAway === "home").score = "1";
        c.competitors.find((x: any) => x.homeAway === "away").score = "0";
      },
      (es) => [es[0], { type: { type: "goal" }, clock: { displayValue: "51'" }, team: { id: "357" }, scoringPlay: true, text: "Goal! Leeds United 1, Manchester United 0. Dominic Calvert-Lewin (Leeds United) right footed shot." }]
    );
    const { p } = provider(board, sum);
    const f = (await p.fetch(sig({ team: "Manchester United", opponent: "Leeds United" }), KICKOFF + 60 * 60_000))?.fields;
    expect(f).toMatchObject({ live: true, finished: false, half_time: false, minute: 52, period: 2, team_score: 0, opponent_score: 1, lead: -1, opponent_scored_first: true, team_scored_first: false, won: null, drew: null, lost: null });
  });

  it("knows when it's half time", async () => {
    const { board, sum } = game((c) => {
      c.status = { displayClock: "45'+2'", period: 1, type: { state: "in", completed: false, name: "STATUS_HALFTIME" } };
      c.competitors.find((x: any) => x.homeAway === "away").score = "1";
      c.competitors.find((x: any) => x.homeAway === "home").score = "0";
    }, UPTO(47));
    const { p } = provider(board, sum);
    expect((await p.fetch(sig({ team: "Leeds United" }), KICKOFF + 50 * 60_000))?.fields).toMatchObject({ half_time: true, lead: -1, home: true });
  });

  it("credits an own goal to the side that got it", async () => {
    const { board, sum } = game(
      (c) => {
        c.status = { displayClock: "20'", period: 1, type: { state: "in" } };
        c.competitors.find((x: any) => x.homeAway === "away").score = "1";
        c.competitors.find((x: any) => x.homeAway === "home").score = "0";
      },
      (es) => [es[0], { type: { type: "own-goal" }, team: { id: "357" }, scoringPlay: true, text: "Own Goal by Ethan Ampadu, Leeds United. Leeds United 0, Manchester United 1." }]
    );
    const { p } = provider(board, sum);
    const f = (await p.fetch(sig({ team: "Manchester United" }), KICKOFF + 25 * 60_000))?.fields;
    expect(f).toMatchObject({ team_scored_first: true, opponent_scored_first: false });
  });

  it("before kick-off: the countdown, nobody has scored, line-ups once they're out", async () => {
    const { board, sum } = game(
      (c) => {
        c.status = { displayClock: "0'", period: 0, type: { state: "pre", completed: false } };
        for (const x of c.competitors) x.score = "0";
      },
      UPTO(-1)
    );
    const { p } = provider(board, sum);
    const f = (await p.fetch(sig({ team: "Leeds United", player: "Calvert-Lewin" }), KICKOFF - 50 * 60_000))?.fields;
    expect(f).toMatchObject({ minutes_to_kickoff: 50, live: false, finished: false, team_score: 0, team_scored_first: false, opponent_scored_first: false, won: null, lineup_known: true, player_starting: true });
    const noLineups = clone(sum);
    noLineups.rosters = [];
    const later = provider(board, noLineups).p;
    expect((await later.fetch(sig({ team: "Leeds", player: "Calvert-Lewin" }), KICKOFF - 50 * 60_000))?.fields).toMatchObject({ lineup_known: false, player_starting: null });
  });

  it("won't guess between teams a loose name fits", async () => {
    const board = clone(BOARD);
    const { p } = provider(board, SUMMARY);
    // "United" fits Leeds United and Manchester United, both playing that day.
    expect(await p.fetch(sig({ team: "United" }), KICKOFF + 3_600_000)).toBeNull();
  });

  it("looks ahead day by day for the next game, and pins a date when given", async () => {
    const { board } = game((c) => {
      c.status = { type: { state: "pre", completed: false } };
      for (const x of c.competitors) x.score = "0";
    });
    const { p, f } = provider(board, SUMMARY);
    // Two days before: yesterday and today are empty, the game is found on the second day ahead.
    const r = await p.fetch(sig({ team: "Leeds United" }), KICKOFF - 2 * 86_400_000);
    expect(r?.fields.minutes_to_kickoff).toBe(2 * 24 * 60);
    expect(r?.fields.lineup_known).toBe(false);
    expect(f.calls.filter((c) => c.url.includes("/summary")).length).toBe(0);
    const pinned = await p.fetch(sig({ team: "Leeds United", date: "2026-10-18" }), KICKOFF - 20 * 86_400_000);
    expect(pinned?.fields.minutes_to_kickoff).toBe(20 * 24 * 60);
    expect(await p.fetch(sig({ team: "Leeds United", date: "2026-10-25" }), KICKOFF)).toBeNull();
  });
});
