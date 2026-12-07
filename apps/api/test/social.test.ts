import { describe, expect, it, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, SignJWT, type CryptoKey } from "jose";
import type { DeploymentRecord, Engine, EngineEvent, Fill } from "@jinx/engine";
import { createApp } from "../src/app.ts";
import { createAuthenticator } from "../src/lib/auth.ts";
import { Accounts } from "../src/lib/accounts.ts";
import { StrategyLibrary } from "../src/lib/library.ts";
import { Social, usernameProblem } from "../src/lib/social.ts";
import { DEFAULT_PREFS, TradeAlerts } from "../src/lib/trade-alerts.ts";

const SOL = { kind: "perp", venue: "phoenix", symbol: "SOL", assetClass: "crypto" };
const NOW = Date.parse("2026-10-21T12:00:00Z");
const run = (id: string, mode = "live"): DeploymentRecord => ({ id, mode, alertsOnly: undefined, status: "running", strategy: { id: "s", name: "Dip buyer" }, allocationUsd: 100, createdAt: NOW - 86_400_000, updatedAt: 0, intervalSec: 15, caps: {} }) as never;
const fill = (o: Partial<Fill>): Fill => ({ id: Math.random().toString(36).slice(2), deploymentId: "d1", positionId: "p1", instrumentKey: "phx:perp:SOL", side: "buy", qty: 1000, price: 0.1, feeUsd: 0, reason: "entry", ts: NOW - 3_600_000, ...o }) as Fill;

function fakeEngine(runs: DeploymentRecord[], fills: Record<string, Fill[]>, margin: Record<string, number> = {}) {
  return {
    listDeployments: async () => runs,
    getFills: async (id: string) => fills[id] ?? [],
    getEvents: async (id: string, o?: { sinceTs?: number }) =>
      (fills[id] ?? []).filter((f) => f.ts >= (o?.sinceTs ?? 0)).map((f) => ({ id: `e-${f.id}`, deploymentId: id, ts: f.ts, type: "fill", message: "", data: { fill: f, instrument: SOL, marginUsd: margin[f.id] } }) as EngineEvent),
    getSnapshot: async (id: string) => {
      const d = runs.find((r) => r.id === id);
      return d ? { deployment: d, positions: [], unrealizedPnlUsd: 0, equityUsd: 1, cashUsd: 1, realizedPnlUsd: 0, returnPct: 0, triggers: [], signalValues: {}, lastTickAt: null, equityCurve: [] } : null;
    },
  } as unknown as Engine;
}

describe("usernames", () => {
  it("3–20 letters, numbers or _; reserved words never; known traders' names only with their X", () => {
    expect(usernameProblem("ab", null)).toMatch(/3 to 20/);
    expect(usernameProblem("hello world", null)).toMatch(/3 to 20/);
    expect(usernameProblem("jinx", null)).toMatch(/reserved/);
    expect(usernameProblem("blknoiz06", null)).toMatch(/connect that X/);
    expect(usernameProblem("blknoiz06", "blknoiz06")).toBeNull();
    expect(usernameProblem("leo_trades", null)).toBeNull();
  });
});

describe("profiles, follows and the trader board", () => {
  const dir = mkdtempSync(join(tmpdir(), "jinx-social-"));
  const accounts = new Accounts(join(dir, "a.db"));

  it("claims a name once, searches, follows both ways, and deleting a profile removes its follows", () => {
    accounts.saveProfile("u1", { username: "Leo", display: "Leo", bio: "", xHandle: "leo", showResults: true, showDollars: true });
    expect(() => accounts.saveProfile("u2", { username: "leo", display: "x", bio: "", xHandle: null, showResults: true, showDollars: true })).toThrow(/taken/);
    accounts.saveProfile("u2", { username: "dana", display: "Dana", bio: "dips", xHandle: null, showResults: false, showDollars: false });
    expect(accounts.searchProfiles("@le").map((p) => p.username)).toEqual(["leo"]);
    accounts.follow("u2", "u1");
    expect(() => accounts.follow("u1", "u1")).toThrow();
    expect(accounts.followCounts("u1")).toEqual({ followers: 1, following: 0 });
    expect(accounts.followersOf("u1")).toEqual(["u2"]);
    accounts.deleteProfile("u2");
    expect(accounts.followCounts("u1")).toEqual({ followers: 0, following: 0 });
    accounts.saveProfile("u2", { username: "dana", display: "Dana", bio: "dips", xHandle: null, showResults: true, showDollars: false });
  });

  it("stats count the window's trades, money put in and result; the board needs a real stake and hides dollars when asked", async () => {
    accounts.setDeploymentOwner("d1", "u1");
    accounts.setDeploymentOwner("d2", "u2");
    accounts.setDeploymentOwner("d3", "u1");
    const runs = [run("d1"), run("d2"), run("d3", "paper")];
    const b1 = fill({ id: "b1" }), s1 = fill({ id: "s1", reason: "take_profit", side: "sell", realizedPnlUsd: 40, ts: NOW - 1_800_000 });
    const b2 = fill({ id: "b2", deploymentId: "d2" }), s2 = fill({ id: "s2", deploymentId: "d2", reason: "stop_loss", side: "sell", realizedPnlUsd: -5 });
    const old = fill({ id: "old", ts: NOW - 40 * 86_400_000, realizedPnlUsd: 999, reason: "take_profit" });
    const practice = fill({ id: "pr", deploymentId: "d3", reason: "take_profit", realizedPnlUsd: 500 });
    const social = new Social({ accounts, engine: fakeEngine(runs, { d1: [old, b1, s1], d2: [b2, s2], d3: [practice] }, { b1: 100, b2: 60 }), sourceOf: () => null, now: () => NOW });
    const s = await social.stats("u1", 7);
    expect(s).toMatchObject({ pnlUsd: 40, investedUsd: 100, returnPct: 40, trades: 1, closed: 1, won: 1 });
    const board = await social.board(7, "pnl");
    expect(board.map((r) => [r.username, r.stats.pnlUsd])).toEqual([["leo", 40], ["dana", null]]);
    const small = new Social({ accounts, engine: fakeEngine(runs, { d1: [b1, s1] }, { b1: 10 }), sourceOf: () => null, now: () => NOW });
    expect(await small.board(7, "pnl")).toEqual([]);
    const trades = await social.trades("u1");
    expect(trades.map((t) => [t.kind, t.name, t.usd, t.pnlUsd])).toEqual([["sell", "SOL", 100, 40], ["buy", "SOL", 100, null]]);
  });

  it("people you follow: their trades go to your Telegram, with dollars only when they show them", async () => {
    const sent: { to: string; text: string }[] = [];
    let listener: (e: EngineEvent) => void = () => {};
    const engine = { subscribe: (l: never) => ((listener = l), () => {}), getSnapshot: async () => ({ deployment: { mode: "live", strategy: { name: "Dip buyer" } } }), listDeployments: async () => [], getFills: async () => [] } as never;
    const ta = new TradeAlerts({
      engine,
      ownerOf: () => "u1",
      send: async (to, text) => (sent.push({ to, text }), true),
      prefsOf: (id) => ({ ...DEFAULT_PREFS, trades: false, follows: id !== "u9" }),
      followersOf: () => ["u2", "u9"],
      publicTrader: () => ({ username: "leo", showDollars: true }),
    });
    void listener;
    await ta.onEvent({ id: "x1", deploymentId: "d1", ts: 1, type: "fill", message: "", data: { fill: fill({}), instrument: SOL, marginUsd: 25 } } as EngineEvent);
    expect(sent).toEqual([{ to: "u2", text: "@leo went long SOL · $25.00\nin “Dip buyer”" }]);
  });
});

describe("social routes", () => {
  let keys: { publicKey: CryptoKey; privateKey: CryptoKey };
  beforeAll(async () => {
    keys = (await generateKeyPair("ES256")) as typeof keys;
  });
  const token = (sub: string) => new SignJWT({ sid: "s" }).setProtectedHeader({ alg: "ES256", typ: "JWT" }).setSubject(sub).setIssuer("privy.io").setAudience("app").setIssuedAt().setExpirationTime("1h").sign(keys.privateKey);

  it("claim a profile, find it, follow it; the public view never carries the e-mail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinx-social-r-"));
    const accounts = new Accounts(join(dir, "a.db"));
    accounts.touch("did:privy:a", { displayName: "secret@example.com" });
    const app = createApp({
      catalog: { list: async () => [] },
      marketData: { getQuote: async () => ({ instrumentKey: "x", price: 1, ts: 0, source: "t" }) },
      engine: fakeEngine([], {}),
      library: new StrategyLibrary(join(dir, "lib.db")),
      signalModes: {},
      auth: createAuthenticator({ appId: "app", keyResolver: keys.publicKey }),
      accounts,
    });
    const call = async (method: string, path: string, sub?: string, body?: unknown) =>
      app.request(path, { method, headers: { ...(sub ? { authorization: `Bearer ${await token(sub)}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    expect((await call("PUT", "/me/profile", "did:privy:a", { username: "jinx" })).status).toBe(400);
    const put = await call("PUT", "/me/profile", "did:privy:a", { username: "Alpha_1", bio: "dips only", showDollars: false });
    expect(put.status).toBe(200);
    expect((await call("PUT", "/me/profile", "did:privy:b", { username: "alpha_1" })).status).toBe(409);
    const pub = await (await call("GET", "/profiles/@alpha_1")).text();
    expect(pub).toContain("dips only");
    expect(pub).not.toContain("secret@example.com");
    expect(((await (await call("GET", "/profiles?q=alp")).json()) as { profiles: { username: string }[] }).profiles.map((p) => p.username)).toEqual(["alpha_1"]);
    expect((await call("POST", "/profiles/alpha_1/follow")).status).toBe(401);
    expect(await (await call("POST", "/profiles/alpha_1/follow", "did:privy:b")).json()).toEqual({ following: true, followers: 1 });
    const viewed = (await (await call("GET", "/profiles/alpha_1", "did:privy:b")).json()) as { profile: { isFollowing: boolean; followers: number } };
    expect(viewed.profile).toMatchObject({ isFollowing: true, followers: 1 });
    expect(((await (await call("GET", "/me/feed", "did:privy:b")).json()) as { following: number }).following).toBe(1);
    expect(((await (await call("GET", "/leaderboard/traders?days=30")).json()) as { days: number }).days).toBe(30);
    expect(await (await call("DELETE", "/me/profile", "did:privy:a")).json()).toEqual({ profile: null });
    expect((await call("GET", "/profiles/alpha_1")).status).toBe(404);
  });
});
