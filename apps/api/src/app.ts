import { Hono } from "hono";
import { resultCard, resultPage, sharePage, strategyCard, tradesOf, type ResultCard } from "./lib/share.ts";
import { closedTrades, filmData, type ClosedTrade } from "./lib/film.ts";
import { fingerprint, type LibraryEntry } from "./lib/library.ts";
import { keepPublished, runSource, StrategyStatsService, type StrategyStats } from "./lib/strategy-stats.ts";
import { readFileSync as readFileSyncFs } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { clampQuery, connectionCap, rateLimit } from "./lib/ratelimit.ts";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { examples } from "@jinx/strategy/examples";
import { RiskCaps, clauses, explainRule, instrumentKey as keyOf, scopeProblems, toGraph, validateStrategy, type Instrument, type Strategy } from "@jinx/strategy";
import { Instrument as InstrumentSchema } from "@jinx/strategy";
import { INTERVAL_MS, type CandleInterval, type Catalog, type MarketData, type Product } from "@jinx/venues";
import type { Engine, EngineEvent } from "@jinx/engine";
import type { StrategyLibrary } from "./lib/library.ts";
import { aiStatus, generateStrategy, GenerationError, hasCredentials } from "./ai/generate.ts";
import { handleRpc } from "./mcp/server.ts";
import { INSTRUCTIONS as MCP_INSTRUCTIONS, TOOLS as MCP_TOOLS, type McpCtx, type RunView } from "./mcp/tools.ts";
import { runBacktest, type BacktestDeps } from "./backtest/run.ts";
import { REVIEW_EVERY_MS, type AutopilotStore, type Autopilot, type Review, type Sleeve, type SleeveBacktest } from "./autopilot/store.ts";
import { planAutopilot, sleeveThesis } from "./autopilot/plan.ts";
import { reviewAutopilot, type SleeveReport } from "./autopilot/review.ts";
import type { Notifier } from "./lib/alerts.ts";
import { AuthError, LOCAL_USER, isGuest, type AuthUser, type Authenticator } from "./lib/auth.ts";
import type { TelegramBot } from "./lib/telegram.ts";
import type { Accounts } from "./lib/accounts.ts";
import { checkRpcUrl, type UserRpcStore } from "./lib/user-rpc.ts";
import { alertPrefsOf } from "./lib/trade-alerts.ts";
import { Social, avatarOf, usernameProblem } from "./lib/social.ts";
import { PublicKey } from "@solana/web3.js";
import { tradesSolana, type SolanaLive } from "./live/solana.ts";
import { phoenixRunKey, tradesPhoenix, type PhoenixLive } from "./live/phoenix.ts";
import type { SolanaWithdrawals } from "./live/solana-withdraw.ts";
import { parseInstruction, withExits, type Step } from "./lib/instructions.ts";
import { SITE_URL } from "./lib/brand.ts";

/** Chart ranges and the bar size each one uses (about 60–370 bars). */
export const CHART_RANGES = ["1H", "1D", "1W", "1M", "1Y"] as const;
const CHART_SPEC: Record<(typeof CHART_RANGES)[number], { interval: CandleInterval; spanMs: number }> = {
  "1H": { interval: "1m", spanMs: 3_600_000 },
  "1D": { interval: "5m", spanMs: 86_400_000 },
  "1W": { interval: "1h", spanMs: 7 * 86_400_000 },
  "1M": { interval: "4h", spanMs: 30 * 86_400_000 },
  "1Y": { interval: "1d", spanMs: 365 * 86_400_000 },
};

/** Bar sizes a chart can ask for. */
export const CHART_INTERVALS = ["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"] as const;

export interface AppDeps {
  /** The public website, for share links and previews. Default SITE_URL in lib/brand.ts */
  siteUrl?: string;
  /** Account-wide limits over every live run, and the stop-everything button. */
  accountLimits?: import("./lib/limits.ts").AccountLimitsService;
  /** Trade films: one closed trade as a short video, rendered on the server. */
  films?: import("./lib/film.ts").FilmService;
  catalog: Catalog;
  marketData: MarketData;
  engine: Engine;
  library: StrategyLibrary;
  /** "live" | "simulated" per signal kind, from the venues providers. */
  signalModes: Record<string, "live" | "simulated">;
  notifier?: Notifier;
  /** History provider (+ token facts, calendar) for POST /backtest. Absent: 501. */
  backtest?: BacktestDeps;
  /** Privy auth. Absent or disabled: local mode, every request is the "local" user. */
  auth?: Authenticator;
  accounts?: Accounts;
  /** AI generations per user per UTC day when auth is enabled (cost control). */
  aiDailyLimit?: number;
  /** Drafts per day for visitors without an account (per hashed IP), and for all of them together. */
  anonAiDailyLimit?: number;
  anonAiDailyTotal?: number;
  /**
   * Paper (simulated) runs. Off on the hosted service: Jinx trades with real money only, and
   * simulated trading is limited to backtests and alerts-only runs. Local development keeps it.
   */
  allowPaper?: boolean;
  /** Practice money per user (pretend dollars on the paper engine, real prices); null or 0: practice is off. */
  practiceBudgetUsd?: number | null;
  /** Live trading on Solana: the user's own Privy wallet, Jinx as a limited signer. Absent: paper only. */
  solana?: SolanaLive;
  /** Live Phoenix perps from the same Solana wallet (registration, USDC deposits, readiness). */
  phoenix?: PhoenixLive;
  /** Users' own Solana RPCs (kept sealed): their orders go out through them too. */
  userRpc?: UserRpcStore;
  /** Checks an RPC URL before it's saved (default: the real check; tests pass their own). */
  checkRpc?: (url: string) => Promise<{ url: string; host: string; latencyMs: number }>;
  /** Jinx's owners (operator views). */
  isAdmin?: (userId: string) => boolean;
  /** Autopilots: goal-driven portfolios Jinx builds, runs and reviews weekly. Absent: off. */
  autopilots?: AutopilotStore | null;
  /** Withdrawals from users' Jinx Solana wallets (signed by the user's own wallet). */
  solanaWithdrawals?: SolanaWithdrawals;
  /** Per-user Telegram alerts (TELEGRAM_BOT_TOKEN). */
  telegram?: TelegramBot;
  /** Web origins allowed by CORS (WEB_ORIGINS). Absent: any origin (local development). */
  webOrigins?: string[];
  /** Ceiling on one user's open live allocation across all runs, USD. */
  liveMaxTotalUsd?: number;
  /**
   * In-process calls as a given user (the X bot starting a run someone tweeted): the request carries
   * this key and the user id. Random per boot, never leaves the process.
   */
  internalKey?: string;
}

const PRODUCTS = ["perps", "predictions"] as const;

/** Plain names for signal kinds in messages. */
const SIGNAL_NAMES: Record<string, string> = { social: "social sentiment", news: "news", post_match: "match results", model: "model forecasts" };

/** An idea to draft: words, a picture (a chart, a screenshot of a call), or both. */
const IdeaBody = z
  .object({
    thesis: z.string().max(2_000).default(""),
    images: z
      .array(z.object({ mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]), data: z.string().min(16).max(2_700_000).regex(/^[A-Za-z0-9+/=]+$/) }))
      .max(2)
      .optional(),
  })
  .refine((b) => b.thesis.trim().length >= 3 || (b.images?.length ?? 0) > 0, { message: "Describe the idea or add a picture" });

const DeployBody = z.object({
  mode: z.enum(["paper", "live"]).default("paper"),
  /** Live only: the user typed this to confirm real-money trading. */
  confirm: z.string().optional(),
  strategy: z.unknown().optional(),
  strategyId: z.string().optional(),
  allocationUsd: z.number().positive().max(10_000_000).default(10_000),
  caps: RiskCaps.optional(),
  intervalSec: z.number().int().min(5).max(3_600).optional(),
  /** Watch only: every trade becomes an alert. Paper engine; never live. */
  alertsOnly: z.boolean().optional(),
  /** Where it was started from: a library id, or "run:<id>" / "shared:<id>" for a copy of a run. */
  source: z.string().max(120).optional(),
});

const BacktestBody = z.object({
  strategy: z.unknown().optional(),
  strategyId: z.string().optional(),
  days: z.number().int().min(1).max(90).default(30),
  allocationUsd: z.number().positive().max(10_000_000).default(10_000),
  interval: z.enum(["1h", "15m"]).default("1h"),
});

export function createApp(deps: AppDeps) {
  const { catalog, marketData, engine, library, accounts } = deps;
  const authEnabled = !!deps.auth?.enabled;
  const aiDailyLimit = deps.aiDailyLimit ?? 30;
  const aiLimitFor = async (_userId: string) => aiDailyLimit;
  const allowPaper = deps.allowPaper ?? !authEnabled;
  const practiceBudget = deps.practiceBudgetUsd && deps.practiceBudgetUsd > 0 ? deps.practiceBudgetUsd : null;
  /** At most this many practice runs going at once per person. */
  const PRACTICE_MAX_RUNS = 5;
  const isPractice = (d: { mode: string; alertsOnly?: boolean }) => d.mode === "paper" && !d.alertsOnly;
  /** A user's practice money in use: the budgets of their running or paused practice runs. */
  const practiceUse = async (userId: string) => {
    const mine = accounts ? accounts.deploymentsOf(userId) : new Set<string>();
    let usedUsd = 0, running = 0;
    for (const d of await engine.listDeployments())
      if (isPractice(d) && mine.has(d.id) && (d.status === "running" || d.status === "paused")) (usedUsd += d.allocationUsd), running++;
    return { usedUsd, running };
  };
  const app = new Hono();

  /** The signed-in user, LOCAL_USER in local mode, or null for anonymous requests. */
  const internalKey = deps.internalKey ? Buffer.from(deps.internalKey) : null;

  // Operator tool: what runs with real money right now (no user ids or wallets, a short hash per person).
  app.get("/internal/live-runs", async (c) => {
    const ik = Buffer.from(c.req.header("x-jinx-internal") ?? "");
    if (!internalKey || ik.length !== internalKey.length || !timingSafeEqual(ik, internalKey)) return c.json({ error: "not found" }, 404);
    const who = (id: string | null | undefined) => (id ? createHash("sha256").update(id).digest("hex").slice(0, 6) : "?");
    const rows = [];
    for (const d of await engine.listDeployments()) {
      if (d.mode !== "live") continue;
      const snap = await engine.getSnapshot(d.id).catch(() => null);
      const fills = await engine.getFills(d.id).catch(() => []);
      const kinds = [...new Set(d.strategy.actions.flatMap((a) => (a.type === "open" ? [`${a.instrument.kind}:${(a.instrument as { symbol?: string }).symbol ?? ""}`] : a.type === "copy" ? [`copy:${a.leader.venue}`] : [])))];
      rows.push({
        name: d.strategy.name, status: d.status, person: who(accounts?.deploymentOwner(d.id)), createdAt: d.createdAt, allocationUsd: d.allocationUsd,
        markets: kinds, fills: fills.length, volumeUsd: Math.round(fills.reduce((n, f) => n + f.qty * f.price, 0)), feesUsd: fills.reduce((n, f) => n + (f.feeUsd ?? 0), 0), builderUsd: fills.reduce((n, f) => n + ((f as { builderFeeUsd?: number }).builderFeeUsd ?? 0), 0),
        equityUsd: snap?.equityUsd ?? null, realizedPnlUsd: snap?.realizedPnlUsd ?? null, unrealizedPnlUsd: snap?.unrealizedPnlUsd ?? null, openPositions: snap?.positions.length ?? 0,
        id: d.id,
        // For running ones: what it has been saying lately, and where its triggers stand.
        ...(d.status === "running" && c.req.query("detail")
          ? {
              events: (await engine.getEvents(d.id, { limit: 12 }).catch(() => [])).map((e) => `${new Date(e.ts).toISOString().slice(5, 16)} ${e.type}: ${e.message.slice(0, 220)}`),
              triggers: snap?.triggers?.map((t) => ({ id: t.id, fired: t.fired, held: (t as { held?: string }).held ?? null })) ?? [],
              signals: snap?.signalValues ?? {},
              strategy: c.req.query("detail") === "full" ? d.strategy : undefined,
              fillLog: c.req.query("detail") === "full" ? fills.map((f) => `${new Date(f.ts).toISOString().slice(5, 19)} ${f.side} ${f.reason} qty ${f.qty} @ ${f.price} pnl ${(f.realizedPnlUsd ?? 0).toFixed(2)}`) : undefined,
            }
          : {}),
      });
    }
    return c.json({ runs: rows.sort((a, b) => b.createdAt - a.createdAt) });
  });

  // Operator switch: pause Jinx. Stops every running or paused run (live and practice) without closing
  // anything (positions stay in people's own wallets) and stops autopilots, so nothing trades until
  // someone starts it again.
  app.post("/internal/stop-all", async (c) => {
    const ik = Buffer.from(c.req.header("x-jinx-internal") ?? "");
    if (!internalKey || ik.length !== internalKey.length || !timingSafeEqual(ik, internalKey)) return c.json({ error: "not found" }, 404);
    const stopped: { id: string; mode: string; name: string }[] = [];
    const failed: { id: string; error: string }[] = [];
    for (const d of await engine.listDeployments()) {
      if (d.status !== "running" && d.status !== "paused") continue;
      try {
        await engine.stop(d.id);
        stopped.push({ id: d.id, mode: d.mode, name: d.strategy.name });
      } catch (e) {
        failed.push({ id: d.id, error: (e as Error).message });
      }
    }
    let autopilotsStopped = 0;
    for (const a of autopilots?.due(Number.MAX_SAFE_INTEGER) ?? []) {
      a.status = "stopped";
      a.nextReviewAt = undefined;
      autopilots!.put(a);
      autopilotsStopped++;
    }
    return c.json({ stopped: stopped.length, live: stopped.filter((x) => x.mode === "live").length, failed, autopilotsStopped });
  });

  // Operator repair: a live run whose first round placed nothing (an order-id bug, since fixed) gets
  // that rule re-armed. Only for running live runs that have never filled anything and hold nothing.
  app.post("/internal/runs/:id/rearm", async (c) => {
    const ik = Buffer.from(c.req.header("x-jinx-internal") ?? "");
    if (!internalKey || ik.length !== internalKey.length || !timingSafeEqual(ik, internalKey)) return c.json({ error: "not found" }, 404);
    const id = c.req.param("id");
    const { trigger } = z.object({ trigger: z.string().min(1).max(64) }).parse(await c.req.json());
    const snap = await engine.getSnapshot(id);
    if (!snap) return c.json({ error: "no such run" }, 404);
    if (snap.deployment.mode !== "live" || snap.deployment.status !== "running") return c.json({ error: "only running live runs" }, 409);
    if (snap.positions.length || (await engine.getFills(id)).length) return c.json({ error: "this run has traded; not touching it" }, 409);
    if (!snap.deployment.strategy.triggers.some((t) => t.id === trigger)) return c.json({ error: "no such rule" }, 400);
    if (!engine.rearmTrigger) return c.json({ error: "not supported" }, 501);
    await engine.rearmTrigger(id, trigger, "Jinx is retrying this run's first round: its orders never reached the venue because of a bug on our side, now fixed.");
    return c.json({ ok: true, id, trigger });
  });

  // Operator analysis: every run, anonymised (a hashed person, never a name or address): what it was
  // asked to do, what it trades and watches, and how it went (fills, refusals, where it stands).
  app.get("/internal/ai-usage", (c) => {
    const ik = Buffer.from(c.req.header("x-jinx-internal") ?? "");
    if (!internalKey || ik.length !== internalKey.length || !timingSafeEqual(ik, internalKey)) return c.json({ error: "not found" }, 404);
    return c.json(accounts?.aiUsage() ?? null);
  });

  app.get("/internal/runs-digest", async (c) => {
    const ik = Buffer.from(c.req.header("x-jinx-internal") ?? "");
    if (!internalKey || ik.length !== internalKey.length || !timingSafeEqual(ik, internalKey)) return c.json({ error: "not found" }, 404);
    const who = (id: string | null | undefined) => (id ? createHash("sha256").update(id).digest("hex").slice(0, 6) : "?");
    const rows = [];
    for (const d of await engine.listDeployments()) {
      const [fills, events] = await Promise.all([engine.getFills(d.id).catch(() => []), engine.getEvents(d.id, { limit: 200 }).catch(() => [])]);
      const refusals = events.filter((e) => e.type === "rejected").map((e) => e.message.replace(/0x[0-9a-fA-F]{8,}|[1-9A-HJ-NP-Za-km-z]{32,44}/g, "…").slice(0, 200));
      const st = d.strategy;
      rows.push({
        person: who(accounts?.deploymentOwner(d.id)),
        mode: d.alertsOnly ? "alerts" : d.mode === "live" ? "live" : "practice",
        status: d.status,
        createdAt: d.createdAt,
        template: st.id,
        name: st.name,
        thesis: st.thesis.replace(/0x[0-9a-fA-F]{8,}|[1-9A-HJ-NP-Za-km-z]{32,44}/g, "…").slice(0, 400),
        signals: st.signals.map((g) => g.kind),
        actions: st.actions.map((a) => (a.type === "open" ? `open:${a.instrument.kind}${(a as { leverage?: number }).leverage && (a as { leverage?: number }).leverage! > 1 ? `:${(a as { leverage?: number }).leverage}x` : ""}` : a.type === "copy" ? `copy:${a.leader.venue}` : a.type)),
        allocationUsd: d.allocationUsd,
        fills: fills.length,
        refusals: refusals.length,
        lastRefusals: [...new Set(refusals)].slice(0, 3),
        finished: events.some((e) => /^Finished/.test(e.message)),
      });
    }
    return c.json({ runs: rows.sort((a, b) => a.createdAt - b.createdAt) });
  });

  const optionalUser = async (c: Context): Promise<AuthUser | null> => {
    const ik = c.req.header("x-jinx-internal");
    if (internalKey && ik) {
      const got = Buffer.from(ik);
      const as = c.req.header("x-jinx-as");
      if (got.length === internalKey.length && timingSafeEqual(got, internalKey) && as) return { id: as };
      throw new HTTPException(401, { message: "bad internal key" });
    }
    if (!authEnabled) return LOCAL_USER;
    const header = c.req.header("authorization");
    // Query-string tokens only for the event stream (EventSource can't send headers); never elsewhere.
    const token = header?.startsWith("Bearer ") ? header.slice(7) : c.req.path === "/events/stream" ? c.req.query("token") : undefined;
    if (!token) return null;
    try {
      const user = await deps.auth!.verify(token);
      accounts?.touch(user.id);
      return user;
    } catch (e) {
      if (e instanceof AuthError) throw new HTTPException(401, { message: e.message });
      throw e;
    }
  };
  const requireUser = async (c: Context): Promise<AuthUser> => {
    const u = await optionalUser(c);
    if (!u) throw new HTTPException(401, { message: "sign in required" });
    return u;
  };
  /** Owner check. Unowned records (seeded before auth) are only editable in local mode. */
  const assertOwner = (owner: string | null | undefined, user: AuthUser) => {
    if (!authEnabled) return;
    if (owner !== user.id) throw new HTTPException(403, { message: "not yours" });
  };
  const checkAiQuota = async (user: AuthUser) => {
    if (!authEnabled || !accounts) return;
    const limit = await aiLimitFor(user.id);
    if (accounts.aiUsedToday(user.id) >= limit)
      throw new HTTPException(429, { message: `daily AI limit reached (${limit} strategies per day)` });
    accounts.recordAiUse(user.id);
  };

  // Visitors may draft and test before they sign up. They are counted per hashed IP (the address
  // itself is never stored), with a ceiling for all of them together so AI spend stays bounded.
  const anonSalt = (() => {
    const k = "anon-salt";
    const v = accounts?.kvGet(k);
    if (v) return v;
    const s = randomBytes(16).toString("hex");
    accounts?.kvSet(k, s);
    return s;
  })();
  const visitorKey = (c: Context) => {
    const ip = (c.req.header("x-forwarded-for") ?? "").split(",")[0]!.trim() || c.req.header("x-real-ip") || "unknown";
    return createHash("sha256").update(`${anonSalt}:${ip}`).digest("hex").slice(0, 24);
  };
  /** Signed-in users use their own quota; visitors a smaller one. `kind` keeps AI and backtests apart. */
  // Guests (a demo without sign-in) can make a new id at will, so they are counted per address too.
  const allowVisitor = async (c: Context, kind: "ai" | "backtest") => {
    const user = await optionalUser(c);
    if (user && !isGuest(user)) {
      if (kind === "ai") await checkAiQuota(user);
      return user;
    }
    if (!authEnabled || !accounts) return user;
    const guests = Boolean(deps.auth?.guests);
    const perVisitor = kind === "ai" ? (deps.anonAiDailyLimit ?? 5) : 20;
    const total = kind === "ai" ? (deps.anonAiDailyTotal ?? 400) : 3_000;
    const me = `anon:${kind}:${visitorKey(c)}`;
    const all = `anon:${kind}:*`;
    if (accounts.aiUsedToday(me) >= perVisitor)
      throw new HTTPException(429, {
        message: guests
          ? kind === "ai" ? `You’ve drafted ${perVisitor} strategies today on this demo. Come back tomorrow.` : "That’s all the tests for today on this demo. Come back tomorrow."
          : kind === "ai" ? `You’ve drafted ${perVisitor} strategies today without an account. Sign in, it’s free, to keep going.` : "Sign in to run more tests today.",
      });
    if (accounts.aiUsedToday(all) >= total) throw new HTTPException(429, { message: guests ? "Lots of people are drafting right now. Try again later." : "Lots of people are drafting right now. Sign in to keep going." });
    accounts.recordAiUse(me);
    accounts.recordAiUse(all);
    return user;
  };
  /**
   * A draft that came to nothing doesn't count against the visitor. The ceiling for everyone together
   * still counts it when Claude is switched on, since the attempt cost money. Requests per minute are
   * limited either way.
   */
  const drafting = async <T>(c: Context, run: () => Promise<T>): Promise<T> => {
    const signedIn = await optionalUser(c).catch(() => null);
    try {
      return await run();
    } catch (e) {
      if (e instanceof GenerationError && accounts && authEnabled && (!signedIn || isGuest(signedIn))) {
        accounts.refundAiUse(`anon:ai:${visitorKey(c)}`);
        if (!hasCredentials()) accounts.refundAiUse("anon:ai:*");
      }
      throw e;
    }
  };

  const origins = deps.webOrigins;
  app.use(
    "*",
    cors({
      origin: (o) => (!origins ? (o ?? "*") : o && origins.includes(o) ? o : origins[0]!),
      allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    }),
  );
  app.use("*", secureHeaders({ crossOriginResourcePolicy: false }));
  const smallBodies = bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: "request too large" }, 413) });
  // A drafted idea can come with up to two pictures (charts, screenshots), shrunk by the browser first.
  const ideaBodies = bodyLimit({ maxSize: 6_000_000, onError: (c) => c.json({ error: "The pictures are too large. Try a smaller screenshot." }, 413) });
  app.use("*", (c, next) => (c.req.path === "/ai/generate" || c.req.path === "/ai/generate/stream" ? ideaBodies(c, next) : smallBodies(c, next)));
  app.use("*", rateLimit("general", 300));
  app.use("/quote", rateLimit("quotes", 40));
  app.use("/markets/*", rateLimit("markets", 90));
  app.use("/market", rateLimit("markets", 60));
  app.use("/chart", rateLimit("charts", 60));
  app.use("/backtest", rateLimit("backtests", 6));
  app.use("/ai/*", rateLimit("drafting", 12));
  app.use("/strategies/validate", rateLimit("validation", 30));
  app.use("/events/stream", rateLimit("streams", 20));
  const streams = connectionCap(6);

  /** Live runs are private: only their owner sees positions, fills and events. */
  const canView = async (c: Context, id: string): Promise<boolean> => {
    const snap = await engine.getSnapshot(id);
    if (!snap || !authEnabled || (snap.deployment.mode !== "live" && !isPractice(snap.deployment))) return true;
    const user = await optionalUser(c);
    return !!user && accounts?.deploymentOwner(id) === user.id;
  };
  /** Strategies are shared anonymously: no name, email or wallet is stored or shown with them. */
  const authorFor = (_user: AuthUser, _fallback: unknown) => "";
  const pub = <T extends { author?: string }>(e: T) => {
    const { author: _drop, ...rest } = e;
    return rest;
  };
  /* ---------------- Creators: published strategies, who made them, how they're used ---------------- */

  /**
   * Best results first: up with real money (pooled, else the creator's own shared run), then up in
   * practice, then the ones that are down; no result last.
   */
  const resultScore = (st: StrategyStats | undefined | null) => {
    const real = st?.live.median ?? st?.creator?.returnPct ?? null, prac = st?.practice.median ?? null;
    if (real != null && real > 0) return 2e6 + real;
    if (prac != null && prac > 0) return 1e6 + prac;
    if (real != null) return real;
    return prac != null ? prac - 1e3 : -1e9;
  };

  const strategyStats = new StrategyStatsService({ engine, library, accounts });
  const EXAMPLE_IDS = new Set(examples.map((x) => x.id));
  /**
   * Who made it, as shown: the creator's X handle if they chose to show it, else just "a Jinx creator".
   * Jinx's own strategies look like anyone else's: it never says Jinx made them.
   */
  const creatorView = (e: LibraryEntry): { name: string; handle: string | null; official: boolean; profile: { username: string; avatar: string | null; verified: boolean } | null } => {
    const owner = accounts?.strategyOwner(e.id) ?? null;
    // Shown only when they published it under their name; a Jinx profile wins over the bare X handle.
    const prof = owner && e.showHandle ? (accounts?.profileOf(owner) ?? null) : null;
    if (prof) return { name: `@${prof.username}`, handle: prof.xHandle, official: false, profile: { username: prof.username, avatar: avatarOf(prof), verified: !!prof.xHandle } };
    const x = owner && e.showHandle ? accounts?.kvGet(`x:user:${owner}`) : null;
    const handle = x ? ((JSON.parse(x) as { username?: string }).username ?? null) : null;
    return { name: handle ? `@${handle}` : "A Jinx creator", handle, official: false, profile: null };
  };
  const entryView = (e: LibraryEntry, stats?: StrategyStats) => {
    const { author: _a, fingerprint: _f, ...rest } = e;
    return { ...rest, creator: creatorView(e), stats: stats ?? null };
  };
  /** The library entry a new run comes from: the one it was started from, else a published one doing the same. */
  const sourceOf = (source: string | undefined, strategy: Strategy): LibraryEntry | null => {
    let id: string | null = null;
    if (source && /^(run|shared):/.test(source)) {
      const run = source.replace(/^(run|shared):/, "");
      id = accounts?.kvGet(`run_source:${run}`) ?? null;
    } else if (source) id = source;
    const e = id ? library.get(id) : null;
    if (e) return e;
    try {
      const fp = fingerprint(strategy);
      return library.byFingerprint(fp)[0] ?? null;
    } catch {
      return null;
    }
  };
  // The boot that added publishing: keep public what people saved, ran and wrote readably, and Jinx's
  // own examples. Everything else becomes private to its owner (who can publish it).
  if (library.addedPublishing)
    void strategyStats.all().then((stats) => {
      let kept = 0;
      for (const e of library.list()) {
        const owner = accounts?.strategyOwner(e.id) ?? null;
        if ((!owner && EXAMPLE_IDS.has(e.id) && !e.forkedFrom) || keepPublished(e, owner, stats.get(e.id))) {
          library.publish(e.id, {});
          kept++;
        }
      }
      strategyStats.touch();
      console.log(`  strategies: publishing added; ${kept} kept public`);
    });
  // Second pass (once): of what that kept public, only what other people have run stays public;
  // a creator's own tests go back to private (they can publish them themselves).
  if (accounts && !accounts.kvGet("lib:publish-v2"))
    void strategyStats.all().then((stats) => {
      let hidden = 0;
      for (const e of library.published()) {
        if (!accounts.strategyOwner(e.id) && EXAMPLE_IDS.has(e.id)) continue;
        if (e.summary || e.showHandle) continue; // published on purpose
        if ((stats.get(e.id)?.people ?? 0) < 2) {
          library.unpublish(e.id);
          hidden++;
        }
      }
      accounts.kvSet("lib:publish-v2", String(Date.now()));
      strategyStats.touch();
      console.log(`  strategies: ${hidden} single-person strategies made private`);
    });

  // One live deployment at a time per user, so caps and overlap checks can't race.
  const liveLocks = new Map<string, Promise<unknown>>();
  const withLiveLock = <T,>(userId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = liveLocks.get(userId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    liveLocks.set(userId, run.catch(() => undefined));
    return run;
  };

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    const issues = (err as { issues?: unknown }).issues;
    if (issues) return c.json({ error: err.message, issues }, 400);
    console.error(err);
    return c.json({ error: "Something went wrong on our side. Please try again." }, 500);
  });

  /* ---------------- Share links (link previews) ---------------- */

  // <site>/s/<id> and <site>/og/strategy/<id>.png are rewritten here by the website.
  const site = (deps.siteUrl ?? SITE_URL).replace(/\/$/, "");
  const cards = new Map<string, { at: number; png: Buffer }>();
  app.get("/share/:id", (c) => {
    const e = library.get(c.req.param("id"));
    if (!e) return c.redirect(`${site}/strategies`, 302);
    c.header("cache-control", "public, max-age=300");
    return c.html(sharePage(e.strategy, e.id, site));
  });
  app.get("/og/strategy/:file", async (c) => {
    const id = c.req.param("file").replace(/\.png$/, "");
    const e = library.get(id);
    if (!e) return c.redirect(`${site}/og.png`, 302);
    let hit = cards.get(id);
    if (!hit || hit.at !== e.updatedAt) {
      hit = { at: e.updatedAt, png: await strategyCard(e.strategy) };
      cards.set(id, hit);
      if (cards.size > 500) cards.delete(cards.keys().next().value!);
    }
    return c.body(new Uint8Array(hit.png), 200, { "content-type": "image/png", "cache-control": "public, max-age=3600" });
  });

  /* ---------------- Result cards: a run's outcome, shared by its owner ---------------- */

  // <site>/r/<id> and <site>/og/result/<id>.png are rewritten here by the website.
  const readResult = (id: string): ResultCard | null => {
    if (!/^[a-z0-9]{6,24}$/.test(id)) return null;
    const raw = accounts?.kvGet(`result:${id}`);
    return raw ? (JSON.parse(raw) as ResultCard) : null;
  };
  // Catalog listings by market key, for logos and names (cached per process).
  const listings = new Map<string, Promise<Awaited<ReturnType<NonNullable<typeof catalog.find>>> | null>>();
  const listing = (i: Instrument | string) => {
    const k = typeof i === "string" ? i : keyOf(i);
    if (!listings.has(k)) listings.set(k, catalog.find ? catalog.find(k).catch(() => null) : Promise.resolve(null));
    if (listings.size > 2_000) listings.delete(listings.keys().next().value!);
    return listings.get(k)!;
  };
  /** A card's or film's logos: what it traded and where, when every instrument shares them. */
  const logoRefsFor = async (tradedInstruments: Instrument[]): Promise<string[]> => {
    const coin = (sym: string | undefined) => (sym ? `coin:${sym.replace(/^\$/, "").split(/[/-]/)[0]!.toUpperCase().slice(0, 16)}` : null);
    const asset = async (i: Instrument): Promise<string | null> => {
      switch (i.kind) {
        case "perp": case "synth": case "spot": return coin(i.symbol);
        case "token": return ((await listing(i))?.meta?.icon as string | null | undefined) ?? coin(i.symbol);
        case "outcome": {
          const l = await listing(i);
          return (l?.meta?.image as string | null | undefined) ?? (await catalog.outcomeImage?.(i.question ?? l?.name ?? "")) ?? null;
        }
      }
    };
    const venue = async (i: Instrument): Promise<string | null> => {
      switch (i.kind) {
        case "perp": return i.venue === "phoenix" ? "venue:phoenix" : null;
        case "spot": case "synth": return null;
        case "token": return "venue:solana";
        case "outcome": {
          if (i.venue !== "jupiter") return `venue:${i.venue}`;
          const p = String((await listing(i))?.meta?.provider ?? "").toLowerCase();
          return p === "polymarket" ? "venue:polymarket" : p === "kalshi" ? "venue:kalshi" : "venue:jupiter";
        }
      }
    };
    const one = async (f: (i: Instrument) => Promise<string | null>) => {
      const all = await Promise.all(tradedInstruments.map((i) => f(i).catch(() => null)));
      return all.length && all.every((x) => x && x === all[0]) ? all[0]! : null;
    };
    // Only what the whole run shares: one coin, one venue.
    const [a, v] = await Promise.all([one(asset), one(venue)]);
    return [...new Set([a, v].filter((x): x is string => x != null))];
  };
  /** Owner: freeze this run's result (percent only) into a card with its own link. */
  app.post("/deployments/:id/card", async (c) => {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const snap = await engine.getSnapshot(id);
    if (!snap) return c.json({ error: "not found" }, 404);
    assertOwner(accounts?.deploymentOwner(id), user);
    if (!accounts) return c.json({ error: "sharing needs the account store" }, 503);
    const d = snap.deployment;
    if (d.alertsOnly) return c.json({ error: "alerts-only runs don’t trade, so there’s no result to share" }, 400);
    // The owner chooses whether the card shows amounts (what went in, what it made); off by default.
    const { showAmounts } = z.object({ showAmounts: z.boolean().default(false) }).parse(await c.req.json().catch(() => ({})));
    const fills = await engine.getFills(id);
    const pnl = snap.realizedPnlUsd + snap.unrealizedPnlUsd;
    const openMargin = snap.positions.reduce((n, p) => n + p.sizeUsd, 0);
    const invested = snap.investedUsd ?? (openMargin > 0 ? openMargin : null);
    if (!invested || !(invested > 0) || !fills.length) return c.json({ error: "nothing has traded yet" }, 400);
    // The same return the run page shows: profit over what went in. The curve is scaled to match.
    const eq = snap.equityCurve;
    const step = Math.max(1, Math.ceil(eq.length / 60));
    const curve = eq.filter((_, i) => i % step === 0 || i === eq.length - 1).map(([, v]) => ((v - eq[0]![1]) / invested) * 100);
    // What a trader shows: one trade's side, entry, exit (or now) and how long it was held; or, for
    // a run of many trades, how many and how many won.
    const tradeSummary = async (): Promise<Pick<ResultCard, "trade" | "summary">> => {
      const entries = fills.filter((f) => f.reason === "entry");
      if (!entries.length) return {};
      const avg = (fs: typeof fills) => fs.reduce((n, f) => n + f.qty * f.price, 0) / Math.max(1e-12, fs.reduce((n, f) => n + f.qty, 0));
      const posIds = [...new Set(entries.map((f) => f.positionId))];
      if (posIds.length === 1) {
        const pid = posIds[0]!;
        const ins = entries.filter((f) => f.positionId === pid), outs = fills.filter((f) => f.positionId === pid && f.reason !== "entry");
        const open = snap.positions.find((p) => p.id === pid);
        const act = d.strategy.actions.find((a) => a.type === "open" && keyOf(a.instrument) === ins[0]!.instrumentKey) as { instrument: Instrument; leverage?: number } | undefined;
        const i = act?.instrument;
        // A prediction market: the outcome it holds and the question, priced in odds.
        const outcome = i?.kind === "outcome" ? { symbol: i.outcome.toUpperCase().slice(0, 12), market: i.question ?? (await listing(i))?.name ?? "a prediction market", odds: true } : null;
        const symbol = (i && "symbol" in i && i.symbol ? i.symbol : ins[0]!.instrumentKey.split(":").pop() ?? "").replace(/\/.*$/, "").slice(0, 12);
        return {
          trade: {
            side: ins[0]!.side === "buy" ? "long" : "short",
            symbol,
            ...outcome,
            leverage: open?.leverage ?? act?.leverage ?? 1,
            entry: avg(ins),
            exit: open ? open.markPrice : outs.length ? avg(outs) : null,
            open: Boolean(open),
            heldMs: (open ? Date.now() : Math.max(...outs.map((f) => f.ts), ins[0]!.ts)) - ins[0]!.ts,
          },
        };
      }
      const byPos = new Map<string, number>();
      for (const f of fills) if (f.reason !== "entry" && f.realizedPnlUsd != null) byPos.set(f.positionId, (byPos.get(f.positionId) ?? 0) + f.realizedPnlUsd);
      return { summary: { trades: posIds.length, won: [...byPos.values()].filter((v) => v > 0).length, closed: byPos.size, periodMs: Date.now() - entries[0]!.ts } };
    };
    // The card's logos: what it traded (the coin, or a prediction market's own picture) and where.
    const tradedInstruments = [...new Map(d.strategy.actions.flatMap((a): Instrument[] => (a.type === "open" ? [a.instrument] : [])).filter((i) => fills.some((f) => f.instrumentKey === keyOf(i))).map((i) => [keyOf(i), i])).values()];
    const logoRefs = () => logoRefsFor(tradedInstruments);
    const card: ResultCard = {
      id: randomBytes(8).toString("hex").replace(/[^a-z0-9]/g, "").slice(0, 12),
      deploymentId: id,
      createdAt: Date.now(),
      practice: d.mode !== "live",
      name: d.strategy.name,
      thesis: d.strategy.thesis,
      markets: (tradesOf(d.strategy).length ? tradesOf(d.strategy) : [...new Set(fills.map((f) => f.instrumentKey.split(":").pop()!.slice(0, 12)))].slice(0, 4)).map((m) => m.replace(/\s\d+(\.\d+)?×$/, "")),
      leverage: Math.max(1, ...d.strategy.actions.map((a) => (a.type === "open" || a.type === "copy" ? ((a as { leverage?: number }).leverage ?? 1) : 1))),
      amounts: showAmounts ? { investedUsd: invested, pnlUsd: pnl } : null,
      ...(await tradeSummary()),
      logos: await logoRefs().catch(() => []),
      returnPct: (pnl / invested) * 100,
      curve: [...curve.slice(0, -1), (pnl / invested) * 100],
      since: d.createdAt,
      trades: fills.length,
      strategy: d.strategy,
    };
    accounts.kvSet(`result:${card.id}`, JSON.stringify(card));
    return c.json({ id: card.id, url: `${site}/r/${card.id}`, image: `${site}/og/result/${card.id}.png`, receipt: `${site}/og/result/${card.id}.receipt.png`, returnPct: card.returnPct, practice: card.practice, amounts: Boolean(card.amounts) });
  });
  /* ---------------- Trade films: one closed trade as a short video, made by its owner ---------------- */

  const filmTrades = async (id: string) => {
    const [fills, events] = await Promise.all([engine.getFills(id), engine.getEvents(id, { limit: 5_000 })]);
    return { trades: closedTrades(fills, events), events };
  };
  const filmInstrument = async (t: ClosedTrade, st: Strategy): Promise<Instrument | null> => {
    if (t.instrument) return t.instrument;
    const a = st.actions.find((x) => x.type === "open" && keyOf(x.instrument) === t.instrumentKey);
    if (a?.type === "open") return a.instrument;
    return ((await listing(t.instrumentKey))?.instrument as Instrument | undefined) ?? null;
  };
  /** Owner: the run's closed trades, newest first, to pick one to film. */
  app.get("/deployments/:id/film-trades", async (c) => {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const snap = await engine.getSnapshot(id);
    if (!snap) return c.json({ error: "not found" }, 404);
    assertOwner(accounts?.deploymentOwner(id), user);
    const { trades } = await filmTrades(id);
    return c.json({
      trades: trades.slice(0, 50).map((t) => ({
        positionId: t.positionId,
        side: t.side,
        market: t.instrumentKey.split(":").pop()!.slice(0, 24),
        leverage: t.leverage,
        pct: t.marginUsd > 0 ? (t.netUsd / t.marginUsd) * 100 : 0,
        closedAt: t.exitAt,
      })),
    });
  });
  /** Owner: make a film of one closed trade (the latest by default). Renders in the background. */
  app.post("/deployments/:id/film", async (c) => {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const snap = await engine.getSnapshot(id);
    if (!snap) return c.json({ error: "not found" }, 404);
    assertOwner(accounts?.deploymentOwner(id), user);
    if (!deps.films) return c.json({ error: "films aren’t set up on this server" }, 503);
    const body = z
      .object({ positionId: z.string().max(80).optional(), showAmounts: z.boolean().default(false), rules: z.record(z.string().max(60), z.string().max(240)).optional() })
      .parse(await c.req.json().catch(() => ({})));
    const d = snap.deployment;
    const { trades, events } = await filmTrades(id);
    const t = body.positionId ? trades.find((x) => x.positionId === body.positionId) : trades[0];
    if (!t) return c.json({ error: "There’s no closed trade to film yet. A film is made once a trade has closed." }, 400);
    const i = await filmInstrument(t, d.strategy);
    if (!i) return c.json({ error: "couldn’t find the market this trade was on" }, 400);
    if (!["perp", "synth", "spot", "token", "outcome"].includes(i.kind)) return c.json({ error: "Films are for trades." }, 400);
    // The same trade with the same choice is made once.
    const again = `film:${id}:${t.positionId}:${body.showAmounts ? 1 : 0}`;
    const prev = accounts?.kvGet(again);
    const prevStatus = prev ? deps.films.status(prev) : null;
    if (prev && prevStatus && prevStatus.status !== "failed") return c.json({ id: prev, ...prevStatus });
    const data = await filmData({
      trade: t,
      instrument: i,
      strategy: d.strategy,
      practice: d.mode !== "live",
      events,
      showAmounts: body.showAmounts,
      rules: body.rules,
      logos: await logoRefsFor([i]).catch(() => []),
      history: deps.backtest?.history,
      marketName: (await listing(i))?.name ?? null,
    });
    const fid = deps.films.enqueue(data);
    accounts?.kvSet(again, fid);
    return c.json({ id: fid, status: "queued" });
  });
  /** Operator: film the latest closed trade of a run (amounts hidden), to check films render on this server. */
  app.post("/internal/film-test", async (c) => {
    const ik = Buffer.from(c.req.header("x-jinx-internal") ?? "");
    if (!internalKey || ik.length !== internalKey.length || !timingSafeEqual(ik, internalKey)) return c.json({ error: "not found" }, 404);
    if (!deps.films) return c.json({ error: "films aren’t set up" }, 503);
    const q = z.object({ deploymentId: z.string().max(80).optional(), win: z.boolean().default(false), live: z.boolean().default(false) }).parse(await c.req.json().catch(() => ({})));
    const want = q.deploymentId;
    // The best winning trade when asked for one (live runs first when asked), else the run's latest.
    const runs = (await engine.listDeployments()).filter((d) => (want ? d.id === want : !d.alertsOnly && (!q.live || d.mode === "live")));
    let best: { d: (typeof runs)[number]; t: ClosedTrade; events: EngineEvent[]; pct: number } | null = null;
    for (const d of runs) {
      const { trades, events } = await filmTrades(d.id);
      for (const t of q.win ? trades : trades.slice(0, 1)) {
        const pct = t.marginUsd > 0 ? (t.netUsd / t.marginUsd) * 100 : 0;
        if (q.win && !(pct > 0)) continue;
        const i = await filmInstrument(t, d.strategy);
        if (!i || !["perp", "synth", "spot", "token", "outcome"].includes(i.kind)) continue;
        if (!best || (q.win && pct > best.pct && pct < 500)) best = { d, t, events, pct };
        if (!q.win) break;
      }
      if (best && !q.win) break;
    }
    for (const { d, t, events } of best ? [best] : []) {
      const i = (await filmInstrument(t, d.strategy))!;
      const data = await filmData({ trade: t, instrument: i, strategy: d.strategy, practice: d.mode !== "live", events, showAmounts: false, logos: await logoRefsFor([i]).catch(() => []), history: deps.backtest?.history, marketName: (await listing(i))?.name ?? null });
      return c.json({ id: deps.films.enqueue(data), market: t.instrumentKey, pct: t.marginUsd > 0 ? (t.netUsd / t.marginUsd) * 100 : 0, live: d.mode === "live", strategy: d.strategy.name });
    }
    return c.json({ error: "no run with a closed trade to film" }, 404);
  });
  /** A film's status (/films/<id>) or the video itself (/films/<id>.mp4, with byte ranges for Safari). */
  app.get("/films/:file", (c) => {
    const m = /^([a-f0-9]{12})(\.mp4)?$/.exec(c.req.param("file"));
    if (!m || !deps.films) return c.json({ error: "not found" }, 404);
    if (!m[2]) {
      const st = deps.films.status(m[1]!);
      return st ? c.json({ ...st, video: st.status === "done" ? `/films/${m[1]}.mp4` : null }) : c.json({ error: "not found" }, 404);
    }
    const path = deps.films.file(m[1]!);
    if (!path) return c.json({ error: "not found" }, 404);
    const buf = readFileSyncFs(path);
    const headers: Record<string, string> = { "content-type": "video/mp4", "accept-ranges": "bytes", "cache-control": "public, max-age=86400", "content-disposition": `inline; filename="jinx-trade-${m[1]}.mp4"` };
    const range = /^bytes=(\d*)-(\d*)$/.exec(c.req.header("range") ?? "");
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, buf.length - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(buf.length - 1, Number(range[2])) : buf.length - 1;
      if (start >= buf.length || start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${buf.length}` } });
      return new Response(buf.subarray(start, end + 1), { status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end}/${buf.length}`, "content-length": String(end - start + 1) } });
    }
    return new Response(buf, { headers: { ...headers, "content-length": String(buf.length) } });
  });

  app.get("/result/:id", (c) => {
    const r = readResult(c.req.param("id"));
    if (!r) return c.redirect(`${site}/strategies`, 302);
    c.header("cache-control", "public, max-age=3600");
    return c.html(resultPage(r, site));
  });
  /** A shared result's strategy, so whoever opens the link can run it themselves. */
  app.get("/results/:id", (c) => {
    const r = readResult(c.req.param("id"));
    return r ? c.json({ id: r.id, name: r.name, practice: r.practice, returnPct: r.returnPct, strategy: r.strategy }) : c.json({ error: "not found" }, 404);
  });
  const resultPngs = new Map<string, Buffer>();
  app.get("/og/result/:file", async (c) => {
    // <id>.png is the Print card (and the link preview); <id>.receipt.png the Receipt.
    const file = c.req.param("file");
    const style = file.endsWith(".receipt.png") ? "receipt" : "print";
    const id = file.replace(/(\.receipt)?\.png$/, "");
    const r = readResult(id);
    if (!r) return c.redirect(`${site}/og.png`, 302);
    const ck = `${id}:${style}`;
    let png = resultPngs.get(ck);
    if (!png) {
      png = await resultCard(r, style);
      resultPngs.set(ck, png);
      if (resultPngs.size > 500) resultPngs.delete(resultPngs.keys().next().value!);
    }
    return c.body(new Uint8Array(png), 200, { "content-type": "image/png", "cache-control": "public, max-age=86400, immutable" });
  });

  /* ---------------- Drafts: strategies the X bot wrote for someone who tagged the product account ---------------- */

  // <site>/d/<id> and <site>/og/draft/<id>.png are rewritten here by the website.
  type Draft = { id: string; strategy: Strategy; thesis: string; tweetId: string; author: string; at: number };
  const readDraft = (id: string): Draft | null => {
    if (!/^[a-z0-9]{6,24}$/.test(id)) return null;
    const raw = accounts?.kvGet(`draft:${id}`);
    return raw ? (JSON.parse(raw) as Draft) : null;
  };
  app.get("/draft/:id", (c) => {
    const d = readDraft(c.req.param("id"));
    if (!d) return c.redirect(`${site}/new`, 302);
    c.header("cache-control", "public, max-age=3600");
    return c.html(sharePage(d.strategy, d.id, site, { href: `${site}/new?from=${encodeURIComponent(`draft:${d.id}`)}`, image: `${site}/og/draft/${d.id}.png`, path: "d" }));
  });
  app.get("/drafts/:id", (c) => {
    const d = readDraft(c.req.param("id"));
    return d ? c.json({ id: d.id, thesis: d.thesis, strategy: d.strategy }) : c.json({ error: "not found" }, 404);
  });
  const draftPngs = new Map<string, Buffer>();
  app.get("/og/draft/:file", async (c) => {
    const id = c.req.param("file").replace(/\.png$/, "");
    const d = readDraft(id);
    if (!d) return c.redirect(`${site}/og.png`, 302);
    let png = draftPngs.get(id);
    if (!png) {
      png = await strategyCard(d.strategy);
      draftPngs.set(id, png);
      if (draftPngs.size > 500) draftPngs.delete(draftPngs.keys().next().value!);
    }
    return c.body(new Uint8Array(png), 200, { "content-type": "image/png", "cache-control": "public, max-age=86400, immutable" });
  });

  /* ---------------- Account limits and the stop button ---------------- */

  app.get("/account/limits", async (c) => {
    const user = await requireUser(c);
    if (!deps.accountLimits) return c.json({ error: "limits aren’t available on this server" }, 503);
    return c.json(await deps.accountLimits.usage(user.id));
  });
  app.put("/account/limits", async (c) => {
    const user = await requireUser(c);
    if (!deps.accountLimits) return c.json({ error: "limits aren’t available on this server" }, 503);
    try {
      return c.json(await deps.accountLimits.set(user.id, await c.req.json()));
    } catch (e) {
      return c.json({ error: e instanceof z.ZodError ? "those limits don’t look right" : (e as Error).message }, 422);
    }
  });
  app.delete("/account/limits", async (c) => {
    const user = await requireUser(c);
    if (!deps.accountLimits) return c.json({ error: "limits aren’t available on this server" }, 503);
    deps.accountLimits.clear(user.id);
    return c.json(await deps.accountLimits.usage(user.id));
  });
  /** Stop everything: every live run closes what it holds and stops. */
  app.post("/account/stop-all", async (c) => {
    const user = await requireUser(c);
    if (!deps.accountLimits) return c.json({ error: "this isn’t available on this server" }, 503);
    return c.json({ stopped: await deps.accountLimits.stopAll(user.id) });
  });

  /* ---------------- AI assistants: personal keys and the MCP endpoint ---------------- */

  // A key lets an assistant (Claude, ChatGPT, Cursor…) read the user's own runs over MCP. Only its
  // hash is stored; the key itself is shown once. Keys never start, change or stop anything.
  type KeyRow = { id: string; hash: string; label: string; createdAt: number };
  const keyHash = (k: string) => createHash("sha256").update(k).digest("hex");
  const keysOf = (userId: string): KeyRow[] => JSON.parse(accounts?.kvGet(`pats:${userId}`) || "[]") as KeyRow[];
  const userOfKey = (k: string): string | null => {
    const raw = accounts?.kvGet(`pat:${keyHash(k)}`);
    return raw ? (JSON.parse(raw) as { userId: string }).userId : null;
  };
  /* ---------------- social: opt-in profiles, search, follows, trader board, feed ---------------- */
  const social = accounts ? new Social({ accounts, engine, sourceOf: (d) => {
    const src = runSource(accounts, library, d);
    return src && library.get(src)?.published ? src : null;
  } }) : null;
  /** Strategies a user published under their name. */
  const publishedBy = (userId: string) =>
    (accounts?.strategiesOwnedBy(userId) ?? []).map((id) => library.get(id)).filter((e): e is LibraryEntry => !!e?.published && e.showHandle);
  const xHandleOf = (userId: string): string | null => {
    const raw = accounts?.kvGet(`x:user:${userId}`);
    return raw ? ((JSON.parse(raw) as { username?: string }).username ?? null) : null;
  };
  const profileOut = async (p: NonNullable<ReturnType<NonNullable<typeof accounts>["profileOf"]>>, viewer: string | null) => {
    const stats = await strategyStats.all();
    return social!.view(p, viewer, {
      strategies: publishedBy(p.userId).map((e) => entryView(e, stats.get(e.id))),
    });
  };

  /** A first publish under their name: each follower who wants follows hears about it in Telegram. */
  const tellFollowers = async (userId: string, e: LibraryEntry) => {
    const p = accounts?.profileOf(userId);
    if (!p || !e.showHandle || !deps.telegram) return;
    const link = { text: "Open the strategy", url: `${site}/strategy?id=${encodeURIComponent(e.id)}` };
    for (const id of accounts!.followersOf(userId))
      if (alertPrefsOf(accounts, id).follows) await deps.telegram.sendToUser(id, `✨ @${p.username} published a strategy\n“${e.strategy.name}”${e.summary ? `\n${e.summary}` : ""}`, link).catch(() => false);
  };

  app.get("/me/profile", async (c) => {
    const user = await requireUser(c);
    const p = accounts?.profileOf(user.id) ?? null;
    return c.json({ profile: p ? await profileOut(p, user.id) : null, settings: p ? { showResults: p.showResults, showDollars: p.showDollars } : null, xHandle: xHandleOf(user.id) });
  });
  app.put("/me/profile", async (c) => {
    const user = await requireUser(c);
    if (!accounts || !social) return c.json({ error: "profiles need the account store" }, 503);
    const b = z
      .object({ username: z.string().trim(), display: z.string().trim().max(40).optional(), bio: z.string().trim().max(160).default(""), showResults: z.boolean().default(true), showDollars: z.boolean().default(true) })
      .parse(await c.req.json());
    const x = xHandleOf(user.id);
    const problem = usernameProblem(b.username, x);
    if (problem) return c.json({ error: problem }, 400);
    try {
      const p = accounts.saveProfile(user.id, { username: b.username, display: b.display || b.username, bio: b.bio, xHandle: x, showResults: b.showResults, showDollars: b.showDollars });
      return c.json({ profile: await profileOut(p, user.id) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 409);
    }
  });
  app.delete("/me/profile", async (c) => {
    const user = await requireUser(c);
    accounts?.deleteProfile(user.id);
    return c.json({ profile: null });
  });
  app.get("/profiles", async (c) => {
    const q = (c.req.query("q") ?? "").slice(0, 40);
    const rows = (accounts?.searchProfiles(q) ?? []).map((p) => ({ username: p.username, display: p.display, xHandle: p.xHandle, verified: !!p.xHandle, avatar: avatarOf(p), followers: accounts!.followCounts(p.userId).followers }));
    return c.json({ profiles: rows });
  });
  app.get("/profiles/:username", async (c) => {
    const p = accounts?.profileByName(c.req.param("username").replace(/^@/, ""));
    if (!p) return c.json({ error: "No one has that username." }, 404);
    const viewer = await optionalUser(c).catch(() => null);
    return c.json({ profile: await profileOut(p, viewer?.id ?? null) });
  });
  app.post("/profiles/:username/follow", async (c) => {
    const user = await requireUser(c);
    const p = accounts?.profileByName(c.req.param("username"));
    if (!p) return c.json({ error: "No one has that username." }, 404);
    if (p.userId === user.id) return c.json({ error: "You can't follow yourself." }, 400);
    accounts!.follow(user.id, p.userId);
    return c.json({ following: true, followers: accounts!.followCounts(p.userId).followers });
  });
  app.delete("/profiles/:username/follow", async (c) => {
    const user = await requireUser(c);
    const p = accounts?.profileByName(c.req.param("username"));
    if (!p) return c.json({ error: "No one has that username." }, 404);
    accounts!.unfollow(user.id, p.userId);
    return c.json({ following: false, followers: accounts!.followCounts(p.userId).followers });
  });
  app.get("/leaderboard/traders", async (c) => {
    if (!social) return c.json({ rows: [] });
    const days = c.req.query("days") === "30" ? 30 : 7;
    const sort = c.req.query("sort") === "return" ? "return" : "pnl";
    return c.json({ rows: await social.board(days, sort), days, sort, minInvestedUsd: 50 });
  });
  app.get("/me/feed", async (c) => {
    const user = await requireUser(c);
    if (!social) return c.json({ items: [], following: 0 });
    const items = await social.feed(user.id, (id) => publishedBy(id).map((e) => ({ id: e.id, name: e.strategy.name, summary: e.summary ?? null, publishedAt: e.publishedAt ?? e.createdAt })));
    return c.json({ items, following: accounts!.followingOf(user.id).length });
  });

  /* Your own Solana RPC: orders go out through it as well as through Jinx's (checks stay on Jinx's). */
  app.get("/me/rpc", async (c) => {
    const user = await requireUser(c);
    return c.json({ rpc: deps.userRpc?.view(user.id) ?? null, available: Boolean(deps.userRpc) });
  });
  app.put("/me/rpc", async (c) => {
    const user = await requireUser(c);
    if (!deps.userRpc) return c.json({ error: "Your own RPC isn't available on this server" }, 503);
    const { url } = z.object({ url: z.string().trim().min(8).max(500) }).parse(await c.req.json());
    let checked: { url: string; host: string; latencyMs: number };
    try {
      checked = await (deps.checkRpc ?? checkRpcUrl)(url);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
    const rpc = deps.userRpc.save(user.id, checked);
    return c.json({ rpc });
  });
  app.delete("/me/rpc", async (c) => {
    const user = await requireUser(c);
    deps.userRpc?.clear(user.id);
    return c.json({ rpc: null });
  });

  app.get("/me/ai-keys", async (c) => {
    const user = await requireUser(c);
    return c.json({ keys: keysOf(user.id).map(({ id, label, createdAt }) => ({ id, label, createdAt })) });
  });
  app.post("/me/ai-keys", async (c) => {
    const user = await requireUser(c);
    if (!accounts) return c.json({ error: "keys need the account store" }, 503);
    const { label } = z.object({ label: z.string().trim().max(40).default("AI assistant") }).parse(await c.req.json().catch(() => ({})));
    const list = keysOf(user.id);
    if (list.length >= 5) return c.json({ error: "You have 5 keys already: remove one first." }, 400);
    const key = `jinx_${randomBytes(24).toString("hex")}`;
    const row: KeyRow = { id: randomBytes(4).toString("hex"), hash: keyHash(key), label: label || "AI assistant", createdAt: Date.now() };
    accounts.kvSet(`pat:${row.hash}`, JSON.stringify({ userId: user.id, id: row.id }));
    accounts.kvSet(`pats:${user.id}`, JSON.stringify([...list, row]));
    return c.json({ key, id: row.id, label: row.label, createdAt: row.createdAt });
  });
  app.delete("/me/ai-keys/:id", async (c) => {
    const user = await requireUser(c);
    if (!accounts) return c.json({ error: "keys need the account store" }, 503);
    const list = keysOf(user.id);
    const row = list.find((k) => k.id === c.req.param("id"));
    if (!row) return c.json({ error: "not found" }, 404);
    accounts.kvSet(`pat:${row.hash}`, "");
    accounts.kvSet(`pats:${user.id}`, JSON.stringify(list.filter((k) => k.id !== row.id)));
    return c.json({ ok: true });
  });

  const runView = (snap: NonNullable<Awaited<ReturnType<typeof engine.getSnapshot>>>): RunView => {
    const d = snap.deployment;
    const pnl = snap.realizedPnlUsd + snap.unrealizedPnlUsd;
    const open = snap.positions.reduce((n, p) => n + p.sizeUsd, 0);
    const invested = snap.investedUsd ?? (open > 0 ? open : null);
    return {
      id: d.id,
      name: d.strategy.name,
      mode: d.alertsOnly ? "alerts" : d.mode === "live" ? "live" : "practice",
      status: d.status,
      returnPct: invested && invested > 0 ? (pnl / invested) * 100 : snap.returnPct,
      openPositions: snap.positions.length,
      startedAt: new Date(d.createdAt).toISOString(),
      url: `${site}/run?id=${encodeURIComponent(d.id)}`,
    };
  };
  const level = (l: { pct?: number; positionPct?: number; price?: number } | undefined) =>
    !l ? null : l.positionPct != null ? `${l.positionPct}% on the position` : l.pct != null ? `${l.pct}% price move` : l.price != null ? `$${l.price}` : null;
  const plainRules = (st: Strategy): string[] => [
    ...toGraph(st).nodes.flatMap((n) =>
      n.kind === "trigger" ? [`When ${n.lines.join(n.logic === "OR" ? " or " : " and ")}`]
      : n.kind === "action" ? [`${n.title}${n.subtitle ? ` (${n.subtitle})` : ""}`]
      : n.kind === "exit" ? [`${n.title}: ${n.subtitle}`]
      : []
    ),
    // Each opening action's own exits.
    ...st.actions.flatMap((a) => {
      const ex = "exits" in a ? (a.exits as { takeProfit?: never; stopLoss?: never; trailingStopPct?: number; timeExitHours?: number } | undefined) : undefined;
      if (!ex) return [];
      const parts = [
        level(ex.stopLoss) && `stop loss at ${level(ex.stopLoss)}`,
        level(ex.takeProfit) && `take profit at ${level(ex.takeProfit)}`,
        ex.trailingStopPct != null && `trailing stop ${ex.trailingStopPct}%`,
        ex.timeExitHours != null && `out after ${ex.timeExitHours} h`,
      ].filter(Boolean);
      return parts.length ? [`Exits: ${parts.join(", ")}`] : [];
    }),
  ];

  app.get("/mcp", (c) => c.json({ error: "POST JSON-RPC messages to this endpoint (MCP, streamable HTTP without a stream)" }, 405, { allow: "POST" }));
  app.post("/mcp", async (c) => {
    // The caller: a Jinx key, or a signed-in Jinx session; anyone else gets the public tools.
    const bearer = c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    let userId: string | null = null;
    if (bearer.startsWith("jinx_")) {
      userId = userOfKey(bearer);
      if (!userId) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "That Jinx key isn’t valid (removed?). Create a new one in Settings." } }, 401);
    } else if (bearer) userId = (await optionalUser(c).catch(() => null))?.id ?? null;
    const ctx: McpCtx = {
      userId,
      site,
      searchMarkets: async (product, query, limit) => (await catalog.list(product as never, { search: query, limit })).map((r) => ({ label: r.label, name: r.name, price: r.price, change24hPct: r.change24hPct, volume24hUsd: r.volume24hUsd, liquidityUsd: r.liquidityUsd, meta: r.meta })),
      draft: async (idea) => {
        if (userId) await checkAiQuota({ id: userId });
        else await allowVisitor(c, "ai");
        const r = userId ? await generateStrategy(idea, { catalog }) : await drafting(c, () => generateStrategy(idea, { catalog }));
        const id = randomBytes(8).toString("hex").slice(0, 12);
        accounts?.kvSet(`draft:${id}`, JSON.stringify({ id, strategy: r.strategy, thesis: idea, tweetId: "", author: userId ? "mcp:user" : "mcp", at: Date.now() }));
        return { id, strategy: r.strategy, rationale: r.rationale, warnings: r.warnings.map((w) => (typeof w === "string" ? w : (w as { message?: string }).message ?? String(w))), ai: r.source !== "template" };
      },
      rules: plainRules,
      runs: async (uid) => {
        const mine = accounts?.deploymentsOf(uid) ?? new Set<string>();
        const snaps = await Promise.all([...mine].map((id) => engine.getSnapshot(id)));
        return snaps.filter((x) => x != null).map(runView).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
      },
      run: async (uid, id) => {
        if (accounts?.deploymentOwner(id) !== uid) return null;
        const snap = await engine.getSnapshot(id);
        if (!snap) return null;
        const fills = await engine.getFills(id);
        return {
          ...runView(snap),
          positions: snap.positions.map((p) => ({ market: p.instrumentKey, side: p.side, leverage: p.leverage ?? 1, unrealizedPnlPct: p.unrealizedPnlPct })),
          recentTrades: fills.slice(-10).map((f) => ({ at: new Date(f.ts).toISOString(), market: f.instrumentKey, side: f.side, reason: f.reason })),
        };
      },
    };
    const body = await c.req.json().catch(() => null);
    if (body == null) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    const info = { name: "jinx", version: "1.0.0", instructions: MCP_INSTRUCTIONS };
    const run = async (m: unknown) => {
      try {
        return await handleRpc(m as never, MCP_TOOLS, ctx, info);
      } catch (e) {
        // A quota or auth stop inside a tool, as a readable tool result.
        const msg = e instanceof HTTPException ? e.message : (e as Error).message;
        return { jsonrpc: "2.0" as const, id: (m as { id?: string | number }).id ?? null, result: { content: [{ type: "text", text: msg }], isError: true } };
      }
    };
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(run))).filter((x) => x != null);
      return out.length ? c.json(out) : c.body(null, 202);
    }
    const out = await run(body);
    return out ? c.json(out) : c.body(null, 202);
  });

  app.get("/health", (c) =>
    c.json({
      ok: true,
      ts: Date.now(),
      signals: deps.signalModes,
      ai: aiStatus(),
      auth: { enabled: authEnabled, appId: deps.auth?.appId ?? null },
      /** Which venues take real orders right now. */
      trading: { phoenix: Boolean(deps.phoenix?.cfg.enabled), predictions: Boolean(deps.solana?.predictions), solana: Boolean(deps.solana?.cfg.enabled) },
    })
  );

  /* ---------------- Me ---------------- */

  app.get("/me", async (c) => {
    const user = await optionalUser(c);
    return c.json({
      authEnabled,
      user: user ? (accounts?.get(user.id) ?? { id: user.id }) : null,
      ai: user ? { usedToday: accounts?.aiUsedToday(user.id) ?? 0, dailyLimit: authEnabled ? await aiLimitFor(user.id) : null } : null,
      isAdmin: user ? Boolean(deps.isAdmin?.(user.id)) : false,
    });
  });

  /** Client reports linked wallets / display name (display only; never used for authorization). */
  app.post("/me", async (c) => {
    const user = await requireUser(c);
    const body = z
      .object({ wallets: z.array(z.string().max(64)).max(10).optional(), displayName: z.string().max(40).nullable().optional() })
      .parse(await c.req.json());
    return c.json(accounts?.touch(user.id, body) ?? { id: user.id });
  });

  /* ---------------- Markets ---------------- */

  app.get("/markets/:product", async (c) => {
    const product = c.req.param("product") as Product;
    if (!PRODUCTS.includes(product as (typeof PRODUCTS)[number])) return c.json({ error: `unknown product ${product}` }, 404);
    const rows = await catalog.list(product, { search: c.req.query("search") ?? undefined, limit: clampQuery(c.req.query("limit"), 50, 300) });
    return c.json({ product, rows });
  });

  app.get("/market", async (c) => {
    const key = (c.req.query("key") ?? "").slice(0, 200);
    if (!key || !catalog.find) return c.json({ error: "not found" }, 404);
    const row = await catalog.find(key);
    return row ? c.json(row) : c.json({ error: "not found" }, 404);
  });

  /**
   * Price history for one market. Either a `range` (the bar size follows from it) or an `interval`
   * with `bars` ending before `end`, which is how a chart pages back as you scroll left.
   */
  app.post("/chart", async (c) => {
    const history = deps.backtest?.history;
    if (!history) return c.json({ error: "charts are not configured" }, 501);
    const body = z
      .object({
        instrument: z.unknown(),
        range: z.enum(CHART_RANGES).optional(),
        interval: z.enum(CHART_INTERVALS).optional(),
        end: z.number().int().positive().optional(),
        bars: z.number().int().min(10).max(1500).optional(),
        funding: z.boolean().optional(),
      })
      .refine((b) => b.range || b.interval, "range or interval is required")
      .parse(await c.req.json());
    const instrument = InstrumentSchema.parse(body.instrument) as Instrument;
    const reason = history.unsupportedReason(instrument);
    if (reason) return c.json({ error: reason, unsupported: true }, 422);
    const now = deps.backtest?.now?.() ?? Date.now();
    const fundingP = body.funding && instrument.kind === "perp" ? history.funding(instrument, now - 7 * 86_400_000, now).catch(() => []) : Promise.resolve(undefined);
    const interval: CandleInterval = body.interval ?? CHART_SPEC[body.range!].interval;
    const end = Math.min(body.end ?? now + 1, now + 1);
    const out = (candles: { t: number; o: number; h: number; l: number; c: number; volUsd: number | null }[], step: number, source: string, hasMore: boolean) => ({
      range: body.range ?? null,
      interval,
      intervalMs: step,
      source,
      hasMore,
      candles: candles.map((k) => [k.t, k.o, k.h, k.l, k.c, k.volUsd]),
    });

    const step = INTERVAL_MS[interval];
    const endAligned = Math.ceil(end / step) * step;
    const start = body.range && !body.interval ? endAligned - CHART_SPEC[body.range].spanMs : endAligned - (body.bars ?? 500) * step;
    const [series, funding] = await Promise.all([history.candles(instrument, interval, start, endAligned), fundingP]);
    const first = series.candles[0];
    return c.json({
      ...out(series.candles, step, series.source, Boolean(first && first.t <= start + 2 * step)),
      funding: funding?.map((f) => [f.time, f.rate]),
    });
  });

  app.post("/quote", async (c) => {
    const body = await c.req.json();
    const instrument = InstrumentSchema.parse(body.instrument) as Instrument;
    const quote = await marketData.getQuote(instrument, { side: body.side, sizeUsd: body.sizeUsd });
    return c.json(quote);
  });

  /* ---------------- Strategies ---------------- */

  /** Published strategies with how they're used. ?sort=trending (default) | runs | results | new */
  app.get("/strategies", async (c) => {
    const sort = c.req.query("sort") ?? "trending";
    const stats = await strategyStats.all();
    const rows = library.published().map((e) => entryView(e, stats.get(e.id)));
    const score = (r: (typeof rows)[number]) => {
      const st = r.stats;
      if (sort === "new") return r.publishedAt ?? r.createdAt;
      if (sort === "runs") return (st?.people ?? 0) * 1e6 + (st?.runs ?? 0);
      if (sort === "results") return resultScore(st);
      // Trending: runs started this week and people, lifted by a good real-money result, then newest.
      const proof = st?.live.median ?? st?.creator?.returnPct ?? null;
      return ((st?.runs7d ?? 0) + (st?.people ?? 0) * 2 + (proof != null && proof > 0 ? Math.min(20, proof / 2) : 0)) * 1e9 + ((r.publishedAt ?? 0) / 1e7);
    };
    rows.sort((a, b) => score(b) - score(a));
    return c.json({ strategies: rows });
  });
  app.get("/strategies/examples", (c) => c.json({ strategies: examples }));

  /** One strategy (published, or unlisted by link), with its use and whether the caller made it. */
  app.get("/strategies/:id", async (c) => {
    const e = library.get(c.req.param("id"));
    if (!e) return c.json({ error: "not found" }, 404);
    const user = await optionalUser(c).catch(() => null);
    const mine = Boolean(user && accounts?.strategyOwner(e.id) === user.id);
    const stats = (await strategyStats.all()).get(e.id);
    const x = mine && user ? accounts?.kvGet(`x:user:${user.id}`) : null;
    return c.json({ ...entryView(e, stats), graph: toGraph(e.strategy), mine, ...(mine ? { myHandle: x ? ((JSON.parse(x) as { username?: string }).username ?? null) : null } : {}) });
  });

  /** The caller's own strategies, published or not, with their use and what they've earned others' runs. */
  app.get("/me/strategies", async (c) => {
    const user = await requireUser(c);
    const stats = await strategyStats.all();
    const mine = library.list().filter((e) => accounts?.strategyOwner(e.id) === user.id);
    return c.json({ strategies: mine.map((e) => entryView(e, stats.get(e.id))) });
  });

  /** Owner: share a strategy on /strategies (with a name, a one-line description and, if they want, their X handle). */
  app.post("/strategies/:id/publish", async (c) => {
    const user = await requireUser(c);
    const id = c.req.param("id");
    if (!library.get(id)) return c.json({ error: "not found" }, 404);
    assertOwner(accounts?.strategyOwner(id), user);
    const b = z.object({ name: z.string().trim().min(3).max(80), summary: z.string().trim().max(160).optional(), showHandle: z.boolean().default(false) }).parse(await c.req.json());
    const first = !library.get(id)!.publishedAt;
    const e = library.publish(id, b)!;
    strategyStats.touch();
    if (first) void tellFollowers(user.id, e);
    return c.json(entryView(e, (await strategyStats.all()).get(id)));
  });
  app.post("/strategies/:id/unpublish", async (c) => {
    const user = await requireUser(c);
    const id = c.req.param("id");
    if (!library.get(id)) return c.json({ error: "not found" }, 404);
    assertOwner(accounts?.strategyOwner(id), user);
    library.unpublish(id);
    strategyStats.touch();
    return c.json({ ok: true });
  });

  app.post("/strategies/validate", async (c) => {
    const body = await c.req.json();
    const v = validateStrategy(body.strategy ?? body);
    return c.json(v.ok ? { ok: true, strategy: v.strategy, warnings: v.warnings, graph: toGraph(v.strategy) } : v, v.ok ? 200 : 422);
  });

  app.post("/strategies", async (c) => {
    const user = await requireUser(c);
    const body = await c.req.json();
    const entry = library.save(body.strategy ?? body, { author: authorFor(user, body.author) });
    accounts?.setStrategyOwner(entry.id, user.id);
    return c.json(pub(entry), 201);
  });

  app.put("/strategies/:id", async (c) => {
    const user = await requireUser(c);
    const id = c.req.param("id");
    if (!library.get(id)) return c.json({ error: "not found" }, 404);
    assertOwner(accounts?.strategyOwner(id), user);
    const body = await c.req.json();
    return c.json(pub(library.save(body.strategy ?? body, { author: "", replaceId: id })));
  });

  app.post("/strategies/:id/fork", async (c) => {
    const user = await requireUser(c);
    const body = await c.req.json().catch(() => ({}));
    const entry = library.fork(c.req.param("id"), authorFor(user, (body as { author?: string }).author));
    if (entry) accounts?.setStrategyOwner(entry.id, user.id);
    return entry ? c.json(pub(entry), 201) : c.json({ error: "not found" }, 404);
  });

  app.delete("/strategies/:id", async (c) => {
    const user = await requireUser(c);
    const id = c.req.param("id");
    if (!library.get(id)) return c.json({ error: "not found" }, 404);
    assertOwner(accounts?.strategyOwner(id), user);
    library.delete(id);
    return c.json({ ok: true });
  });

  /* ---------------- AI: thesis → strategy ---------------- */

  app.post("/ai/generate", async (c) => {
    const { thesis, images } = IdeaBody.parse(await c.req.json());
    await allowVisitor(c, "ai");
    try {
      const r = await drafting(c, () => generateStrategy(thesis, { catalog, images }));
      return c.json({ ...r, graph: toGraph(r.strategy) });
    } catch (e) {
      if (e instanceof GenerationError) return c.json({ error: e.message }, 422);
      throw e;
    }
  });

  /** Same as /ai/generate but streams progress as SSE (consume with fetch + ReadableStream). */
  app.post("/ai/generate/stream", async (c) => {
    const { thesis, images } = IdeaBody.parse(await c.req.json());
    await allowVisitor(c, "ai");
    return streamSSE(c, async (stream) => {
      try {
        const r = await drafting(c, () => generateStrategy(thesis, {
          catalog,
          images,
          onProgress: (p) => void stream.writeSSE({ event: "progress", data: JSON.stringify(p) }),
        }));
        await stream.writeSSE({ event: "result", data: JSON.stringify({ ...r, graph: toGraph(r.strategy) }) });
      } catch (e) {
        await stream.writeSSE({ event: "error", data: JSON.stringify({ error: (e as Error).message }) });
      }
    });
  });

  /** Change an existing strategy with a plain-language instruction; streams progress like /ai/generate/stream. */
  app.post("/ai/refine/stream", async (c) => {
    const body = z.object({ strategy: z.unknown(), instruction: z.string().min(2).max(1_000) }).parse(await c.req.json());
    const base = validateStrategy(body.strategy);
    if (!base.ok) return c.json({ error: "invalid strategy", issues: base.errors }, 400);
    await allowVisitor(c, "ai");
    return streamSSE(c, async (stream) => {
      try {
        const r = await drafting(c, () => generateStrategy(base.strategy.thesis, {
          catalog,
          onProgress: (p) => void stream.writeSSE({ event: "progress", data: JSON.stringify(p) }),
        }, { base: base.strategy, instruction: body.instruction }));
        await stream.writeSSE({ event: "result", data: JSON.stringify({ ...r, graph: toGraph(r.strategy) }) });
      } catch (e) {
        await stream.writeSSE({ event: "error", data: JSON.stringify({ error: (e as Error).message }) });
      }
    });
  });

  /* ---------------- Autopilot ---------------- */

  const autopilots = deps.autopilots ?? null;
  /** The last 30 days of one sleeve, in the engine, with the sleeve's own money. */
  const sleeveBacktest = deps.backtest
    ? async (sl: Sleeve): Promise<SleeveBacktest | null> => {
        const r = await runBacktest({ strategy: sl.strategy, days: 30, allocationUsd: Math.max(100, sl.allocationUsd), interval: "1h" }, deps.backtest!);
        return { days: 30, returnPct: r.stats.returnPct, maxDrawdownPct: r.stats.maxDrawdownPct, trades: r.stats.trades, winRatePct: r.stats.winRatePct, quality: r.coverage.quality, note: r.coverage.note };
      }
    : undefined;
  const GoalBody = z.object({
    amountUsd: z.number().min(100).max(1_000_000),
    risk: z.enum(["careful", "balanced", "bold"]),
    focus: z.string().max(400).optional(),
  });
  const ownAutopilot = (id: string, user: AuthUser): Autopilot => {
    const a = autopilots?.get(id);
    if (!a || (authEnabled && a.userId !== user.id)) throw new HTTPException(404, { message: "no such autopilot" });
    return a;
  };
  /**
   * Starts one sleeve's run through POST /deployments, as its owner: the same checks as a run started
   * by hand (practice money, live limits, markets already traded, the GO LIVE confirmation).
   */
  const deployAs = async (c: Context | null, userId: string, body: Record<string, unknown>): Promise<{ ok: true; id: string } | { ok: false; error: string }> => {
    const headers = new Headers({ "content-type": "application/json" });
    if (deps.internalKey) {
      headers.set("x-jinx-internal", deps.internalKey);
      headers.set("x-jinx-as", userId);
    } else if (c?.req.header("authorization")) headers.set("authorization", c.req.header("authorization")!);
    const res = await app.request("/deployments", { method: "POST", headers, body: JSON.stringify(body) });
    const j = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
    return res.ok && j.id ? { ok: true, id: j.id } : { ok: false, error: String(j.error ?? `HTTP ${res.status}`) };
  };
  /** How each sleeve is doing: money, trades, and what its rules are waiting for. */
  const reportsOf = async (a: Autopilot): Promise<SleeveReport[]> =>
    Promise.all(
      a.sleeves
        .filter((sl) => sl.status === "running" || sl.status === "paused")
        .map(async (sl) => {
          const snap = sl.deploymentId ? await engine.getSnapshot(sl.deploymentId).catch(() => null) : null;
          const fills = sl.deploymentId ? await engine.getFills(sl.deploymentId).catch(() => []) : [];
          const waiting: string[] = [];
          if (snap) {
            const lookup = (ref: string) => snap.signalValues[ref] ?? null;
            for (const t of sl.strategy.triggers) {
              const ex = explainRule(sl.strategy, t, snap.triggers.find((x) => x.id === t.id), lookup, Date.now(), { holding: new Set(snap.positions.map((p) => p.actionId)) });
              if (ex.wait.kind === "ready") continue;
              const open = ex.checks.filter((k) => k.ok !== true).map((k) => `${clauses(t.when).lines[k.index]} (now ${typeof k.now === "number" ? +k.now.toPrecision(5) : (k.now ?? "unknown")})`);
              waiting.push(`${t.id}: ${ex.wait.kind}${open.length ? `; not yet: ${open.join("; ")}` : ""}`);
            }
          }
          const started = snap?.deployment.createdAt ?? a.startedAt ?? Date.now();
          return {
            name: sl.name, weightPct: sl.weightPct, status: sl.status ?? "running", idea: sl.thesis,
            daysRunning: +((Date.now() - started) / 86_400_000).toFixed(1), allocationUsd: sl.allocationUsd,
            equityUsd: snap?.equityUsd ?? null, returnPct: snap?.returnPct ?? null,
            trades: fills.filter((f) => f.reason === "entry").length, openPositions: snap?.positions.length ?? 0,
            waiting, backtest30d: sleeveBacktest ? await sleeveBacktest(sl).catch(() => null) : sl.backtest,
          };
        })
    );
  /** Carry out a review's changes. Replacements stop the old run (closing its positions) and start the new one. */
  const applyReview = async (a: Autopilot, r: Review, c: Context | null, confirm?: string) => {
    const errors: string[] = [];
    for (const ch of r.changes) {
      const sl = a.sleeves.find((x) => x.name === ch.sleeve && (x.status === "running" || x.status === "paused"));
      if (!sl || ch.type === "keep") continue;
      try {
        if (ch.type === "pause" && sl.deploymentId) {
          await engine.pause(sl.deploymentId);
          sl.status = "paused";
        } else if (ch.type === "resume" && sl.deploymentId) {
          await engine.resume(sl.deploymentId);
          sl.status = "running";
        } else if (ch.type === "replace" && ch.thesis) {
          const drafted = await generateStrategy(sleeveThesis(a.goal, { name: sl.name, idea: ch.thesis, allocationUsd: sl.allocationUsd }), { catalog });
          if (sl.deploymentId) await engine.kill(sl.deploymentId);
          sl.status = "replaced";
          const next: Sleeve = { name: sl.name, weightPct: sl.weightPct, allocationUsd: sl.allocationUsd, why: sl.why, thesis: ch.thesis, strategy: drafted.strategy, rationale: drafted.rationale, backtest: sleeveBacktest ? await sleeveBacktest({ ...sl, strategy: drafted.strategy }).catch(() => null) : null };
          const run = await deployAs(c, a.userId, { strategy: drafted.strategy, mode: a.mode, allocationUsd: sl.allocationUsd, ...(a.mode === "live" ? { confirm } : {}) });
          if (run.ok) Object.assign(next, { deploymentId: run.id, status: "running" });
          else Object.assign(next, { status: "failed", error: run.error }), errors.push(`${sl.name}: ${run.error}`);
          a.sleeves.push(next);
        }
      } catch (e) {
        errors.push(`${sl.name}: ${(e as Error).message}`);
      }
    }
    r.applied = true;
    r.appliedAt = Date.now();
    if (errors.length) r.errors = errors;
  };
  /** The autopilot with its sleeves' live numbers: what it's worth, made, and holds. */
  const autopilotView = async (a: Autopilot) => {
    const sleeves = await Promise.all(
      a.sleeves.map(async (sl) => {
        const snap = sl.deploymentId ? await engine.getSnapshot(sl.deploymentId).catch(() => null) : null;
        return { ...sl, live: snap ? { equityUsd: snap.equityUsd, returnPct: snap.returnPct, positions: snap.positions.length, status: snap.deployment.status, lastTickAt: snap.lastTickAt } : null };
      })
    );
    const pnlUsd = sleeves.reduce((n, sl) => n + (sl.live ? sl.live.equityUsd - sl.allocationUsd : 0), 0);
    return { ...a, sleeves, totals: { valueUsd: a.goal.amountUsd + pnlUsd, pnlUsd, returnPct: (pnlUsd / a.goal.amountUsd) * 100, positions: sleeves.reduce((n, sl) => n + (sl.status === "running" || sl.status === "paused" ? (sl.live?.positions ?? 0) : 0), 0) } };
  };

  /** Goal → portfolio: designs it, drafts each sleeve, backtests each. Streams progress like /ai/generate/stream. */
  app.post("/autopilot/plan/stream", async (c) => {
    if (!autopilots) return c.json({ error: "Autopilot isn’t set up on this server." }, 501);
    const user = await requireUser(c);
    const goal = GoalBody.parse(await c.req.json());
    if (authEnabled && autopilots.plansSince(user.id, Date.now() - 86_400_000) >= 5) return c.json({ error: "You’ve made 5 autopilot plans today. Try again tomorrow." }, 429);
    await checkAiQuota(user);
    return streamSSE(c, async (stream) => {
      try {
        const plan = await planAutopilot(goal, { catalog, backtest: sleeveBacktest, onProgress: (p) => void stream.writeSSE({ event: "progress", data: JSON.stringify(p) }) });
        // A plan drafts one strategy per sleeve: each counts toward the day's AI drafts.
        for (let i = 1; i < plan.sleeves.length; i++) accounts?.recordAiUse(user.id);
        const a: Autopilot = { id: crypto.randomUUID(), userId: user.id, goal, mode: "paper", status: "draft", summary: plan.summary, sleeves: plan.sleeves, reviews: [], autoApply: true, createdAt: Date.now() };
        autopilots.put(a);
        await stream.writeSSE({ event: "result", data: JSON.stringify(await autopilotView(a)) });
      } catch (e) {
        await stream.writeSSE({ event: "error", data: JSON.stringify({ error: (e as Error).message }) });
      }
    });
  });

  app.get("/autopilot", async (c) => {
    const user = await requireUser(c);
    return c.json({ autopilots: await Promise.all((autopilots?.ofUser(user.id) ?? []).map(autopilotView)) });
  });

  app.get("/autopilot/:id", async (c) => c.json(await autopilotView(ownAutopilot(c.req.param("id"), await requireUser(c)))));

  /** Start a drafted plan: one run per sleeve, as practice or with real money. */
  app.post("/autopilot/:id/start", async (c) => {
    const user = await requireUser(c);
    const a = ownAutopilot(c.req.param("id"), user);
    const body = z.object({ mode: z.enum(["paper", "live"]).default("paper"), confirm: z.string().optional() }).parse(await c.req.json());
    if (a.status !== "draft") return c.json({ error: "This autopilot has already started." }, 409);
    if (body.mode === "live" && body.confirm !== "GO LIVE") return c.json({ error: 'type "GO LIVE" to confirm real-money trading' }, 400);
    const failed: string[] = [];
    for (const sl of a.sleeves) {
      const run = await deployAs(c, user.id, { strategy: sl.strategy, mode: body.mode, allocationUsd: sl.allocationUsd, ...(body.mode === "live" ? { confirm: body.confirm } : {}) });
      if (run.ok) Object.assign(sl, { deploymentId: run.id, status: "running", error: undefined });
      else Object.assign(sl, { status: "failed", error: run.error }), failed.push(`${sl.name}: ${run.error}`);
    }
    if (!a.sleeves.some((sl) => sl.status === "running")) {
      for (const sl of a.sleeves) Object.assign(sl, { status: undefined });
      autopilots!.put(a);
      return c.json({ error: `Nothing could start. ${failed.join(" · ")}` }, 409);
    }
    const now = Date.now();
    Object.assign(a, { mode: body.mode, status: "running", startedAt: now, nextReviewAt: now + REVIEW_EVERY_MS, autoApply: body.mode === "paper" });
    autopilots!.put(a);
    return c.json({ ...(await autopilotView(a)), failed });
  });

  /** Review now (it also happens once a week on its own). Practice autopilots set to apply changes do so right away. */
  app.post("/autopilot/:id/review", async (c) => {
    const user = await requireUser(c);
    const a = ownAutopilot(c.req.param("id"), user);
    if (a.status !== "running" && a.status !== "paused") return c.json({ error: "Start the autopilot first." }, 409);
    await checkAiQuota(user);
    let r: Review;
    try {
      r = await reviewAutopilot(a, await reportsOf(a));
    } catch (e) {
      if (e instanceof GenerationError) return c.json({ error: e.message }, 422);
      throw e;
    }
    a.reviews.push(r);
    if (a.autoApply && a.mode === "paper") await applyReview(a, r, c);
    a.nextReviewAt = Date.now() + REVIEW_EVERY_MS;
    autopilots!.put(a);
    return c.json(await autopilotView(a));
  });

  /** Apply the latest review's changes (real-money autopilots always ask first). */
  app.post("/autopilot/:id/apply", async (c) => {
    const user = await requireUser(c);
    const a = ownAutopilot(c.req.param("id"), user);
    const body = z.object({ confirm: z.string().optional() }).parse(await c.req.json().catch(() => ({})));
    const r = a.reviews.at(-1);
    if (!r || r.applied) return c.json({ error: "There are no changes waiting." }, 409);
    if (a.mode === "live" && r.changes.some((ch) => ch.type === "replace") && body.confirm !== "GO LIVE") return c.json({ error: 'type "GO LIVE" to confirm the new real-money runs' }, 400);
    await applyReview(a, r, c, body.confirm);
    autopilots!.put(a);
    return c.json(await autopilotView(a));
  });

  app.post("/autopilot/:id/settings", async (c) => {
    const user = await requireUser(c);
    const a = ownAutopilot(c.req.param("id"), user);
    const { autoApply } = z.object({ autoApply: z.boolean() }).parse(await c.req.json());
    if (autoApply && a.mode === "live") return c.json({ error: "With real money, Jinx always asks before it changes anything." }, 409);
    a.autoApply = autoApply;
    autopilots!.put(a);
    return c.json(await autopilotView(a));
  });

  /** Pause, resume, or stop everything (stopping closes every position, like each run's kill switch). */
  for (const action of ["pause", "resume", "stop"] as const) {
    app.post(`/autopilot/:id/${action}`, async (c) => {
      const user = await requireUser(c);
      const a = ownAutopilot(c.req.param("id"), user);
      for (const sl of a.sleeves) {
        if (!sl.deploymentId || (sl.status !== "running" && sl.status !== "paused")) continue;
        if (action === "pause" && sl.status === "running") (await engine.pause(sl.deploymentId), (sl.status = "paused"));
        if (action === "resume" && sl.status === "paused") (await engine.resume(sl.deploymentId), (sl.status = "running"));
        if (action === "stop") await engine.kill(sl.deploymentId);
      }
      a.status = action === "pause" ? "paused" : action === "resume" ? "running" : "stopped";
      if (action === "stop") a.nextReviewAt = undefined;
      autopilots!.put(a);
      return c.json(await autopilotView(a));
    });
  }

  /** Scheduler: the weekly reviews that are due. Practice autopilots set to apply do; the owner hears either way. */
  app.post("/internal/autopilot/tick", async (c) => {
    const ik = Buffer.from(c.req.header("x-jinx-internal") ?? "");
    if (!internalKey || ik.length !== internalKey.length || !timingSafeEqual(ik, internalKey)) return c.json({ error: "not found" }, 404);
    const done: string[] = [];
    for (const a of autopilots?.due(Date.now()) ?? []) {
      try {
        const r = await reviewAutopilot(a, await reportsOf(a));
        a.reviews.push(r);
        const act = r.changes.filter((ch) => ch.type !== "keep");
        if (a.autoApply && a.mode === "paper" && act.length) await applyReview(a, r, null);
        a.nextReviewAt = Date.now() + REVIEW_EVERY_MS;
        autopilots!.put(a);
        done.push(a.id);
        const what = act.length ? act.map((ch) => `${ch.type === "replace" ? "Replaced" : ch.type === "pause" ? "Paused" : "Resumed"} “${ch.sleeve}”: ${ch.why}`).join("\n") : "No changes.";
        await deps.telegram?.sendToUser(a.userId, `◆ Autopilot review\n${r.summary}\n\n${what}${act.length && !r.applied ? "\n\nNothing is changed until you apply it." : ""}`, { text: "Open the autopilot", url: `${deps.webOrigins?.[0] ?? SITE_URL}/autopilot?id=${a.id}` }).catch(() => false);
      } catch (e) {
        console.error(`[autopilot] review ${a.id} failed: ${(e as Error).message}`);
      }
    }
    return c.json({ reviewed: done });
  });

  /* ---------------- Backtest ---------------- */

  /** Replays the strategy through the real engine over the last N days of history. */
  app.post("/backtest", async (c) => {
    if (!deps.backtest) return c.json({ error: "backtesting is not configured" }, 501);
    await allowVisitor(c, "backtest");
    const body = BacktestBody.parse(await c.req.json());
    let raw = body.strategy;
    if (!raw && body.strategyId) {
      raw = library.get(body.strategyId)?.strategy;
      if (!raw) return c.json({ error: `strategy ${body.strategyId} not found` }, 404);
    }
    if (!raw) return c.json({ error: "strategy or strategyId is required" }, 400);
    const v = validateStrategy(raw);
    if (!v.ok) return c.json({ error: "invalid strategy", issues: v.errors }, 422);
    const result = await runBacktest({ strategy: v.strategy, days: body.days, allocationUsd: body.allocationUsd, interval: body.interval }, deps.backtest);
    return c.json(result);
  });

  /* ---------------- Deployments (paper) ---------------- */

  /** Your deployments (all of them in local mode); ?scope=all lists everyone's (public). */
  app.get("/deployments", async (c) => {
    let records = await engine.listDeployments();
    if (authEnabled) {
      const user = await optionalUser(c);
      const mine = user && accounts ? accounts.deploymentsOf(user.id) : new Set<string>();
      // scope=all: everyone's paper runs, but live runs only when they're yours.
      // scope=all: others' paper runs (local development) plus your own.
      records = c.req.query("scope") === "all" ? records.filter((d) => (allowPaper && d.mode !== "live") || mine.has(d.id)) : records.filter((d) => mine.has(d.id));
    }
    const snaps = await Promise.all(records.map((d) => engine.getSnapshot(d.id)));
    return c.json({ deployments: snaps.filter(Boolean) });
  });

  /** Your practice money: how much there is, how much your practice runs are using. */
  app.get("/practice", async (c) => {
    if (!practiceBudget) return c.json({ enabled: false, budgetUsd: 0, usedUsd: 0, leftUsd: 0, running: 0, maxRuns: PRACTICE_MAX_RUNS });
    const user = await optionalUser(c);
    const use = user ? await practiceUse(user.id) : { usedUsd: 0, running: 0 };
    return c.json({ enabled: true, budgetUsd: practiceBudget, ...use, leftUsd: Math.max(0, practiceBudget - use.usedUsd), maxRuns: PRACTICE_MAX_RUNS });
  });

  app.post("/deployments", async (c) => {
    const user = await requireUser(c);
    const body = DeployBody.parse(await c.req.json());
    let raw = body.strategy;
    if (!raw && body.strategyId) raw = library.get(body.strategyId)?.strategy;
    const v = validateStrategy(raw);
    if (!v.ok) return c.json({ error: "invalid strategy", issues: v.errors }, 422);
    const strategy = v.strategy;
    if (body.mode === "paper" && !body.alertsOnly && !allowPaper) {
      if (!practiceBudget) return c.json({ error: "Jinx trades with real money only. Start it live, or as alerts only." }, 400);
      const { usedUsd, running } = await practiceUse(user.id);
      if (running >= PRACTICE_MAX_RUNS) return c.json({ error: `You have ${running} practice runs going. Stop one to start another.` }, 409);
      const left = practiceBudget - usedUsd;
      if (body.allocationUsd > left + 1e-9)
        return c.json({ error: left <= 0 ? `All $${practiceBudget.toLocaleString("en-US")} of your practice money is in use. Stop a practice run to free some up.` : `You have $${Math.floor(left).toLocaleString("en-US")} of practice money left.` }, 409);
    }
    // Jinx trades perps and prediction markets only: anything else can still run as alerts.
    const outOfScope = body.alertsOnly ? [] : scopeProblems(strategy);
    if (outOfScope.length) return c.json({ error: "Jinx trades perps and prediction markets only. Change the trade, or run it as alerts only.", issues: outOfScope.map((message) => ({ path: "actions", message })) }, 422);
    // Real money never rides on made-up data: signals Jinx only simulates (no live feed yet) can run
    // as alerts, not trades.
    if (body.mode === "live" && !body.alertsOnly) {
      const fake = [...new Set(strategy.signals.filter((s) => deps.signalModes[s.kind] === "simulated").map((s) => SIGNAL_NAMES[s.kind] ?? s.kind))];
      if (fake.length)
        return c.json({ error: `This strategy uses ${fake.join(" and ")}, which Jinx doesn’t have live data for yet. Run it as alerts only, or change that rule.` }, 409);
    }
    if (body.mode === "live") return withLiveLock(user.id, async () => {
      if (body.confirm !== "GO LIVE") return c.json({ error: 'type "GO LIVE" to confirm real-money trading' }, 400);
      const mineAll = accounts ? accounts.deploymentsOf(user.id) : new Set<string>();
      const openLive = async () => {
        let n = 0;
        for (const d of await engine.listDeployments())
          if (d.mode === "live" && mineAll.has(d.id) && (d.status === "running" || d.status === "paused")) n += d.allocationUsd;
        return n;
      };
      // Phoenix perps and Jupiter prediction markets: the user's own Privy wallet, Jinx as a limited signer.
      if (tradesSolana(strategy)) {
        if (!deps.solana) return c.json({ error: "Solana trading is not configured on this server" }, 501);
        const mints = new Set<string>();
        for (const d of await engine.listDeployments()) {
          if (d.mode !== "live" || !mineAll.has(d.id) || d.status === "stopped" || d.status === "killed") continue;
          for (const a of d.strategy.actions) {
            if (a.type === "open" && a.instrument.kind === "outcome" && a.instrument.venue === "jupiter") mints.add(`jup:${a.instrument.market}:${a.instrument.outcome.toUpperCase()}`);
            if (a.type === "open" && a.instrument.kind === "perp" && a.instrument.venue === "phoenix") mints.add(phoenixRunKey(a.instrument.symbol));
          }
        }
        try {
          deps.solana.assertDeployable(user.id, strategy, body.allocationUsd, mints);
          if (tradesPhoenix(strategy)) {
            if (!deps.phoenix) throw new Error("Phoenix perps can't trade live on this server yet");
            await deps.phoenix.assertReady(user.id, body.allocationUsd);
          }
        } catch (e) {
          return c.json({ error: (e as Error).message }, 409);
        }
        const perRun = deps.solana.cfg.maxAllocationUsd;
        const total = deps.liveMaxTotalUsd ?? (perRun != null ? perRun * 5 : null);
        const open = total != null ? await openLive() : 0;
        if (total != null && open + body.allocationUsd > total)
          return c.json({ error: `you already have $${open.toLocaleString()} live; the limit across all live runs is $${total.toLocaleString()}` }, 409);
        return create();
      }
      return c.json({ error: "Jinx trades real money only on Phoenix perps and Jupiter prediction markets. Change the trade, or run it as alerts only." }, 422);
    });
    return create();

    async function create() {
    const record = await engine.createDeployment({
      strategy,
      mode: body.mode,
      allocationUsd: body.allocationUsd,
      caps: body.caps,
      intervalSec: body.intervalSec,
      alertsOnly: body.mode === "paper" && body.alertsOnly ? true : undefined,
    });
    accounts?.setDeploymentOwner(record.id, user.id);
    // Someone else's published strategy (or a copy of one, or the same rules rebuilt): its creator earns
    // from this run's fees. The source is what the run was started from; failing that, a published
    // strategy doing exactly the same (the earliest one), so retyping the prompt still credits them.
    const origin = sourceOf(body.source ?? body.strategyId ?? (strategy.forkedFrom ? strategy.forkedFrom : undefined), strategy);
    if (origin) {
      accounts?.kvSet(`run_source:${record.id}`, origin.id);
      const creator = accounts?.strategyOwner(origin.id) ?? null;
      if (creator && creator !== user.id && origin.published) accounts?.setDeploymentCreator(record.id, creator);
    }
    strategyStats.touch();
    // First tick right away so the UI has data immediately.
    engine.tick(record.id).catch((e) => console.error("first tick failed", e));
    return c.json(record, 201);
    }
  });

  app.get("/deployments/:id", async (c) => {
    if (!(await canView(c, c.req.param("id")))) return c.json({ error: "this is a private live run" }, 403);
    const s = await engine.getSnapshot(c.req.param("id"));
    if (!s) return c.json({ error: "not found" }, 404);
    // The published strategy behind it, if any, and whether the caller owns the run and that strategy.
    const user = await optionalUser(c).catch(() => null);
    const mine = Boolean(user && accounts?.deploymentOwner(s.deployment.id) === user.id);
    const src = runSource(accounts, library, s.deployment);
    const e = src ? library.get(src) : null;
    const strategyEntry = e ? { id: e.id, published: e.published, mine: Boolean(user && accounts?.strategyOwner(e.id) === user.id), name: e.strategy.name } : null;
    return c.json({ ...s, graph: toGraph(s.deployment.strategy), shared: accounts?.isShared(s.deployment.id) ?? false, mine, strategyEntry });
  });

  /**
   * Owner: publish the strategy behind a run, from the run. Its own saved strategy is published as it
   * is; a strategy that was never saved is saved first and the run counts as one of its runs. A run of
   * someone else's published strategy (or the same rules) can't be published as yours: it's theirs.
   */
  app.post("/deployments/:id/publish", async (c) => {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const snap = await engine.getSnapshot(id);
    if (!snap) return c.json({ error: "not found" }, 404);
    assertOwner(accounts?.deploymentOwner(id), user);
    const b = z.object({ name: z.string().trim().min(3).max(80), summary: z.string().trim().max(160).optional(), showHandle: z.boolean().default(false) }).parse(await c.req.json());
    const st = snap.deployment.strategy;
    const theirs = (e: LibraryEntry | null) => e && e.published && accounts?.strategyOwner(e.id) !== user.id;
    const src = runSource(accounts, library, snap.deployment);
    let entry = src ? library.get(src) : null;
    if (theirs(entry)) return c.json({ error: "This strategy is already published by the person who made it.", strategyId: entry!.id }, 409);
    const same = library.byFingerprint(fingerprint(st)).find((x) => accounts?.strategyOwner(x.id) !== user.id);
    if (same) return c.json({ error: "Someone already published a strategy that does exactly this.", strategyId: same.id }, 409);
    if (!entry || accounts?.strategyOwner(entry.id) !== user.id) {
      entry = library.save(st, { author: "" });
      accounts?.setStrategyOwner(entry.id, user.id);
      accounts?.kvSet(`run_source:${id}`, entry.id);
    }
    const first = !entry.publishedAt;
    const out = library.publish(entry.id, b)!;
    if (first) void tellFollowers(user.id, out);
    strategyStats.touch();
    return c.json(entryView(out, (await strategyStats.all()).get(out.id)));
  });
  app.get("/deployments/:id/events", async (c) =>
    !(await canView(c, c.req.param("id")))
      ? c.json({ error: "this is a private live run" }, 403)
      : c.json({ events: await engine.getEvents(c.req.param("id"), { sinceTs: Number(c.req.query("since") ?? 0) || undefined, limit: clampQuery(c.req.query("limit"), 200, 500) }) })
  );
  app.get("/deployments/:id/fills", async (c) =>
    !(await canView(c, c.req.param("id"))) ? c.json({ error: "this is a private live run" }, 403) : c.json({ fills: await engine.getFills(c.req.param("id")) }),
  );

  /* ---------------- Owner instructions on a running strategy ---------------- */

  const ownedRun = async (c: Context) => {
    const user = await requireUser(c);
    const id = c.req.param("id")!;
    const snap = await engine.getSnapshot(id);
    if (!snap) throw new HTTPException(404, { message: "not found" });
    assertOwner(accounts?.deploymentOwner(id), user);
    if (snap.deployment.status === "stopped" || snap.deployment.status === "killed") throw new HTTPException(409, { message: `this run is ${snap.deployment.status}` });
    return { user, id, snap };
  };

  /** Sell part or all of one position at market, now. */
  app.post("/deployments/:id/positions/:pid/close", async (c) => {
    const { id } = await ownedRun(c);
    const { fraction } = z.object({ fraction: z.number().gt(0).max(1).default(1) }).parse(await c.req.json().catch(() => ({})));
    if (!engine.closePosition) return c.json({ error: "selling on request isn’t available" }, 501);
    try {
      const ok = await engine.closePosition(id, c.req.param("pid"), fraction);
      return c.json({ ok, snapshot: await engine.getSnapshot(id) }, ok ? 200 : 422);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 409);
    }
  });

  /** Owner: a position nobody will buy (its pool was pulled) is booked closed at $0; the tokens stay in the wallet. */
  app.post("/deployments/:id/positions/:pid/writeoff", async (c) => {
    const { id } = await ownedRun(c);
    if (!engine.writeOff) return c.json({ error: "writing off isn’t available" }, 501);
    try {
      await engine.writeOff(id, c.req.param("pid"));
      return c.json({ ok: true, snapshot: await engine.getSnapshot(id) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 409);
    }
  });

  /** The owner answers a buy that waits for their yes: approve buys it now, otherwise it's skipped. */
  app.post("/deployments/:id/pending/:key", async (c) => {
    const { id } = await ownedRun(c);
    const { approve } = z.object({ approve: z.boolean() }).parse(await c.req.json());
    if (!engine.decide) return c.json({ error: "answering buys isn’t available" }, 501);
    try {
      const ok = await engine.decide(id, decodeURIComponent(c.req.param("key")), approve);
      return c.json({ ok, snapshot: await engine.getSnapshot(id) }, ok ? 200 : 409);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 409);
    }
  });

  /**
   * Plans waiting for the owner's confirmation (10 minutes). Kept in the accounts database when
   * there is one, so a server restart between Review and Confirm doesn't lose them.
   */
  type Plan = { userId: string; deploymentId: string; steps: Step[]; expires: number };
  const memPlans = new Map<string, Plan>();
  const plans = {
    get(id: string): Plan | undefined {
      if (!accounts) return memPlans.get(id);
      const raw = accounts.kvGet(`plan:${id}`);
      return raw ? (JSON.parse(raw) as Plan) : undefined;
    },
    set(id: string, p: Plan) {
      if (accounts) accounts.kvSet(`plan:${id}`, JSON.stringify(p));
      else memPlans.set(id, p);
    },
    delete(id: string) {
      if (accounts) accounts.kvSet(`plan:${id}`, "");
      memPlans.delete(id);
    },
    sweep() {
      for (const [k, p] of memPlans) if (p.expires < Date.now()) memPlans.delete(k);
    },
  };

  /** Turn a plain instruction into reviewable steps (nothing happens yet). */
  app.post("/deployments/:id/instruct", async (c) => {
    const { user, id, snap } = await ownedRun(c);
    const { text } = z.object({ text: z.string().min(2).max(500) }).parse(await c.req.json());
    let steps: Step[] | null;
    let rationale = "";
    try {
      steps = parseInstruction(text, snap.positions, snap.deployment.strategy);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 422);
    }
    if (!steps) {
      // Anything else: Claude edits the rules (counts toward the daily AI limit).
      await checkAiQuota(user);
      try {
        const r = await generateStrategy(snap.deployment.strategy.thesis, { catalog }, { base: snap.deployment.strategy, instruction: text });
        const v = validateStrategy(r.strategy);
        if (!v.ok) return c.json({ error: "That change didn’t produce valid rules. Try saying it differently." }, 422);
        rationale = r.rationale;
        steps = [{ kind: "rules", strategy: v.strategy, label: r.rationale || "Update the rules as asked" }];
        // Exits on the open actions also apply to positions already open.
        const before = snap.deployment.strategy.actions.filter((a) => a.type === "open");
        for (const a of v.strategy.actions) {
          if (a.type !== "open") continue;
          const old = before.find((b) => b.id === a.id);
          if (!old || JSON.stringify(old.exits) === JSON.stringify(a.exits)) continue;
          const held = snap.positions.filter((p) => p.actionId === a.id);
          if (!held.length) continue;
          const patch: Record<string, unknown> = {};
          for (const k of ["stopLoss", "takeProfit", "trailingStopPct", "timeExitHours"] as const) patch[k] = a.exits[k] ?? null;
          steps.push({ kind: "exits", patch, positionIds: held.map((p) => p.id), label: "Apply the new exits to the positions already open" });
        }
      } catch (e) {
        if (e instanceof GenerationError) return c.json({ error: e.message }, 422);
        throw e;
      }
    }
    const planId = crypto.randomUUID();
    plans.sweep();
    plans.set(planId, { userId: user.id, deploymentId: id, steps, expires: Date.now() + 10 * 60_000 });
    return c.json({ planId, steps: steps.map((s) => ({ kind: s.kind, label: s.label })), rationale });
  });

  /** Carry out a reviewed plan. */
  app.post("/deployments/:id/instruct/:planId/apply", async (c) => {
    const { user, id } = await ownedRun(c);
    const plan = plans.get(c.req.param("planId"));
    if (!plan || plan.expires < Date.now() || plan.userId !== user.id || plan.deploymentId !== id) return c.json({ error: "that plan expired; ask again" }, 410);
    plans.delete(c.req.param("planId"));
    const done: string[] = [];
    try {
      for (const s of plan.steps) {
        if (s.kind === "sell") {
          const ok = await engine.closePosition!(id, s.positionId, s.fraction);
          done.push(ok ? s.label : `${s.label}: didn’t fill`);
        } else if (s.kind === "exits") {
          const changed = await engine.setExits!(id, s.patch, s.positionIds);
          const cur = await engine.getSnapshot(id);
          if (cur) await engine.updateStrategy!(id, withExits(cur.deployment.strategy, s.patch));
          console.log(`[instruct ${id.slice(0, 8)}] ${s.label} (${changed} position${changed === 1 ? "" : "s"}): ${JSON.stringify(s.patch)}`);
          done.push(s.label);
        } else {
          await engine.updateStrategy!(id, s.strategy);
          done.push(s.label);
        }
      }
    } catch (e) {
      return c.json({ error: (e as Error).message, done }, 409);
    }
    return c.json({ done, snapshot: await engine.getSnapshot(id) });
  });

  for (const action of ["pause", "resume", "stop", "kill", "tick"] as const) {
    app.post(`/deployments/:id/${action}`, async (c) => {
      const user = await requireUser(c);
      const id = c.req.param("id");
      if (!(await engine.getSnapshot(id))) return c.json({ error: "not found" }, 404);
      assertOwner(accounts?.deploymentOwner(id), user);
      await engine[action](id);
      return c.json(await engine.getSnapshot(id));
    });
  }

  /** Live engine events. ?deploymentId= for one run (public); otherwise your runs (pass ?token= since EventSource can't set headers). */
  app.get("/events/stream", async (c) => {
    const only = c.req.query("deploymentId");
    if (only && !(await canView(c, only))) return c.json({ error: "this is a private live run" }, 403);
    const user = only ? null : await optionalUser(c);
    const release = streams.acquire(c);
    if (!release) return c.json({ error: "too many open streams" }, 429);
    const visible = (deploymentId: string) =>
      !!only || !authEnabled || (!!user && !!accounts && accounts.deploymentOwner(deploymentId) === user.id);
    return streamSSE(c, async (stream) => {
      const queue: EngineEvent[] = [];
      let wake: (() => void) | null = null;
      const unsub = engine.subscribe((e) => {
        if (only && e.deploymentId !== only) return;
        if (!visible(e.deploymentId)) return;
        queue.push(e);
        wake?.();
      });
      stream.onAbort(() => {
        release();
        unsub();
        wake?.();
      });
      while (!stream.aborted) {
        if (!queue.length) {
          await Promise.race([new Promise<void>((r) => (wake = r)), stream.sleep(15_000)]);
          wake = null;
          if (!queue.length && !stream.aborted) await stream.writeSSE({ event: "ping", data: String(Date.now()) });
          continue;
        }
        const e = queue.shift()!;
        await stream.writeSSE({ event: e.type, id: e.id, data: JSON.stringify(e) });
      }
      unsub();
    });
  });

  /* ---------------- Live: the user's Solana trading wallet ---------------- */

  app.get("/live/solana", async (c) => {
    if (!deps.solana) return c.json({ error: "Solana trading is not configured on this server" }, 501);
    const user = await requireUser(c);
    return c.json(await deps.solana.status(user.id));
  });
  app.post("/live/solana/link", async (c) => {
    if (!deps.solana) return c.json({ error: "Solana trading is not configured on this server" }, 501);
    const user = await requireUser(c);
    const { address } = z.object({ address: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/) }).parse(await c.req.json());
    try {
      return c.json(await deps.solana.link(user.id, address));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 422);
    }
  });

  /* ---------------- Live: Phoenix perps (same Solana wallet) ---------------- */

  app.get("/live/phoenix", async (c) => {
    if (!deps.phoenix) return c.json({ error: "Phoenix perps are not configured on this server" }, 501);
    const user = await requireUser(c);
    return c.json(await deps.phoenix.status(user.id));
  });
  app.post("/live/phoenix/register", async (c) => {
    if (!deps.phoenix) return c.json({ error: "Phoenix perps are not configured on this server" }, 501);
    const user = await requireUser(c);
    try {
      return c.json(await deps.phoenix.register(user.id));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 422);
    }
  });
  app.post("/live/phoenix/deposit", async (c) => {
    if (!deps.phoenix) return c.json({ error: "Phoenix perps are not configured on this server" }, 501);
    const user = await requireUser(c);
    const { usd } = z.object({ usd: z.number().positive().max(1_000_000) }).parse(await c.req.json());
    try {
      return c.json(await deps.phoenix.deposit(user.id, usd));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 422);
    }
  });

  app.post("/live/phoenix/withdraw", async (c) => {
    if (!deps.phoenix) return c.json({ error: "Phoenix perps are not configured on this server" }, 501);
    const user = await requireUser(c);
    const { usd } = z.object({ usd: z.number().positive().max(1_000_000) }).parse(await c.req.json());
    try {
      return c.json(await deps.phoenix.withdraw(user.id, usd));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 422);
    }
  });

  // Withdrawals from the user's Solana wallet: Jinx builds, the user's wallet signs, Jinx checks and sends.
  app.post("/live/solana/withdraw/prepare", async (c) => {
    if (!deps.solanaWithdrawals || !accounts) return c.json({ error: "Solana is not configured on this server" }, 501);
    const user = await requireUser(c);
    const w = accounts.solanaAccount(user.id);
    if (!w) return c.json({ error: "set up your Solana wallet first" }, 409);
    const b = z.object({ asset: z.string().min(3).max(64), amount: z.union([z.number().positive(), z.literal("max")]), destination: z.string().min(32).max(64) }).parse(await c.req.json());
    try {
      return c.json(await deps.solanaWithdrawals.prepare(user.id, w.address, b.asset, b.amount, b.destination));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 422);
    }
  });
  app.post("/live/solana/withdraw/submit", async (c) => {
    if (!deps.solanaWithdrawals) return c.json({ error: "Solana is not configured on this server" }, 501);
    const user = await requireUser(c);
    const { transaction } = z.object({ transaction: z.string().min(100).max(4000) }).parse(await c.req.json());
    try {
      const r = await deps.solanaWithdrawals.submit(user.id, transaction);
      console.log(`[withdraw ${user.id.slice(-6)}] Solana transfer ${r.signature}`);
      return c.json(r);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 422);
    }
  });

  /* ---------------- Alerts (Telegram / webhook) ---------------- */

  app.get("/alerts", async (c) => {
    const user = await requireUser(c);
    const mine = authEnabled && accounts ? accounts.deploymentsOf(user.id) : null;
    return c.json({
      sinks: deps.notifier?.sinks ?? [],
      configured: (deps.notifier?.sinks.length ?? 0) > 0,
      recent: (deps.notifier?.recent() ?? []).filter((a) => !mine || mine.has(a.deploymentId)).slice(0, 20),
      help: "Set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID and/or JINX_ALERT_WEBHOOK_URL, then restart the API.",
    });
  });
  /* Per-user Telegram alerts */
  app.get("/alerts/me", async (c) => {
    const user = await requireUser(c);
    const link = deps.accounts?.telegramLink(user.id) ?? null;
    return c.json({ available: !!deps.telegram, telegram: link ? { username: link.username, linkedAt: link.linkedAt } : null });
  });
  /* What Telegram alerts each person gets: trades, problems, run status, a morning summary, practice too. */
  app.get("/alerts/prefs", async (c) => {
    const user = await requireUser(c);
    return c.json({ prefs: alertPrefsOf(deps.accounts, user.id) });
  });
  app.put("/alerts/prefs", async (c) => {
    const user = await requireUser(c);
    if (!deps.accounts) return c.json({ error: "alerts need the account store" }, 503);
    const b = z.object({ trades: z.boolean(), problems: z.boolean(), status: z.boolean(), daily: z.boolean(), practice: z.boolean(), follows: z.boolean() }).partial().parse(await c.req.json());
    const prefs = { ...alertPrefsOf(deps.accounts, user.id), ...b };
    deps.accounts.kvSet(`alertprefs:${user.id}`, JSON.stringify(prefs));
    return c.json({ prefs });
  });
  app.post("/alerts/telegram/link", async (c) => {
    const user = await requireUser(c);
    if (!deps.telegram) return c.json({ error: "Telegram alerts aren’t set up on this server." }, 501);
    return c.json({ url: await deps.telegram.linkUrl(user.id) });
  });
  app.delete("/alerts/telegram", async (c) => {
    const user = await requireUser(c);
    deps.accounts?.removeTelegramLink(user.id);
    return c.json({ ok: true });
  });
  app.post("/alerts/me/test", async (c) => {
    const user = await requireUser(c);
    if (!deps.telegram) return c.json({ error: "Telegram alerts aren’t set up on this server." }, 501);
    const ok = await deps.telegram.sendToUser(user.id, "◆ Jinx\nTest alert. Alerts from your runs will look like this.");
    return ok ? c.json({ ok: true }) : c.json({ error: "Connect Telegram first." }, 400);
  });

  app.post("/alerts/test", async (c) => {
    // The operator's shared chat: only in local mode. Signed-in users test their own chat via /alerts/me/test.
    if (authEnabled) return c.json({ error: "use /alerts/me/test" }, 403);
    if (!deps.notifier?.sinks.length) return c.json({ error: "no alert sinks configured" }, 400);
    await deps.notifier.test();
    return c.json({ ok: true });
  });

  /* ---------------- Leaderboard & stats ---------------- */

  /**
   * Real results only: live runs whose owners chose to share them. Returns are shown in percent;
   * amounts, positions and wallets stay private. (Local development ranks paper runs instead.)
   */
  app.get("/leaderboard", async (c) => {
    const shared = accounts?.sharedRuns() ?? new Set<string>();
    const records = (await engine.listDeployments()).filter((d) => !d.alertsOnly && (allowPaper ? d.mode !== "live" : d.mode === "live" && shared.has(d.id)));
    const sources = new Map<string, LibraryEntry | null>();
    const rows = (
      await Promise.all(
        records.map(async (d) => {
          const [s, fills] = await Promise.all([engine.getSnapshot(d.id), engine.getFills(d.id).catch(() => [])]);
          // A run that never traded has nothing to rank.
          if (!s || !fills.length) return null;
          const byPos = new Map<string, number>();
          for (const f of fills) if (f.reason !== "entry" && f.realizedPnlUsd != null) byPos.set(f.positionId, (byPos.get(f.positionId) ?? 0) + f.realizedPnlUsd);
          const alloc = s.deployment.allocationUsd || 1;
          const invested = s.investedUsd ?? null;
          const src = runSource(accounts, library, d, sources);
          const entry = src ? library.get(src) : null;
          return {
            deploymentId: d.id,
            strategyId: s.deployment.strategy.id,
            strategy: s.deployment.strategy,
            name: s.deployment.strategy.name,
            // Anonymous: who runs a strategy is never shown; only the published strategy it came from.
            author: null,
            source: entry?.published ? { id: entry.id, name: entry.strategy.name, creator: creatorView(entry) } : null,
            tags: s.deployment.strategy.tags,
            status: s.deployment.status,
            mode: s.deployment.mode,
            // Return on what went in, as the result cards show it.
            returnPct: invested && invested > 0 ? ((s.realizedPnlUsd + s.unrealizedPnlUsd) / invested) * 100 : s.returnPct,
            openPositions: s.positions.length,
            trades: new Set(fills.filter((f) => f.reason === "entry").map((f) => f.positionId)).size,
            closed: byPos.size,
            won: [...byPos.values()].filter((v) => v > 0).length,
            /** Return in percent over time (never dollar amounts). */
            returnCurve: s.equityCurve.slice(-60).map(([ts, eq]) => [ts, (eq / alloc - 1) * 100] as [number, number]),
            since: s.deployment.createdAt,
          };
        }),
      )
    )
      .filter((r) => r != null)
      .sort((a, b) => b.returnPct - a.returnPct);
    // Strategies: pooled across everyone who ran them (never one person's run on its own).
    const stats = await strategyStats.all();
    const strategies = library
      .published()
      .map((e) => entryView(e, stats.get(e.id)))
      .filter((e) => (e.stats?.runs ?? 0) > 0)
      .sort((a, b) => resultScore(b.stats) - resultScore(a.stats) || b.stats!.people - a.stats!.people || b.stats!.runs - a.stats!.runs);
    return c.json({ rows, strategies });
  });

  /** Owner: show (or hide) a live run's return on the leaderboard. */
  app.post("/deployments/:id/share", async (c) => {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const snap = await engine.getSnapshot(id);
    if (!snap) return c.json({ error: "not found" }, 404);
    assertOwner(accounts?.deploymentOwner(id), user);
    if (snap.deployment.mode !== "live" || snap.deployment.alertsOnly) return c.json({ error: "only live runs can be shared" }, 400);
    const { shared } = z.object({ shared: z.boolean() }).parse(await c.req.json());
    accounts?.setShared(id, shared);
    return c.json({ shared });
  });

  let statsCache: { at: number; body: unknown } | null = null;
  app.get("/stats", async (c) => {
    if (statsCache && Date.now() - statsCache.at < 30_000) return c.json(statsCache.body);
    const records = (await engine.listDeployments()).filter((d) => allowPaper || d.mode === "live");
    const snaps = (await Promise.all(records.map((d) => engine.getSnapshot(d.id)))).filter((s) => s != null);
    const fills = (await Promise.all(records.map((d) => engine.getFills(d.id)))).flat();
    const body = {
      deployments: records.length,
      running: records.filter((d) => d.status === "running").length,
      strategies: library.list().length,
      fills: fills.length,
      volumeUsd: fills.reduce((n, f) => n + f.qty * f.price, 0),
      feesUsd: fills.reduce((n, f) => n + f.feeUsd, 0),
      builderFeesUsd: snaps.reduce((n, s) => n + ((s as { builderFeesUsd?: number }).builderFeesUsd ?? 0), 0),
    };
    statsCache = { at: Date.now(), body };
    return c.json(body);
  });

  return app;
}
