import { Backups } from "./lib/backup.ts";
import { Connection, PublicKey } from "@solana/web3.js";
import { AutopilotStore } from "./autopilot/store.ts";
import { SolanaLive, SolanaRouterExecutor, privySolanaApi, solanaConfigFromEnv } from "./live/solana.ts";
import { PredictionLive } from "./live/predictions.ts";
import { PhoenixLive, phoenixConfigFromEnv } from "./live/phoenix.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { calendarFields, createVenues, LiquidationFeed, skyFields } from "@jinx/venues";
import { createEngine, SqliteStore } from "@jinx/engine";
import { StrategyLibrary } from "./lib/library.ts";
import { resolvePlaceholders } from "./lib/resolve.ts";
import { createNotifier, sinksFromEnv } from "./lib/alerts.ts";
import { createAuthenticator } from "./lib/auth.ts";
import { Accounts } from "./lib/accounts.ts";
import { SolanaWithdrawals } from "./live/solana-withdraw.ts";
import { R2, r2ConfigFromEnv, uploadSnapshot } from "./lib/offsite.ts";
import { CompositeEngine } from "./live/composite.ts";
import { TelegramBot } from "./lib/telegram.ts";
import { alertPrefsOf, TradeAlerts } from "./lib/trade-alerts.ts";
import { createApp } from "./app.ts";
import { onAiOutage } from "./ai/generate.ts";
import { UserRpcStore } from "./lib/user-rpc.ts";
import { AccountLimitsService } from "./lib/limits.ts";
import { FilmService } from "./lib/film.ts";
import { createHmac, randomBytes } from "node:crypto";
import { claudePostMatcher } from "./ai/post-matcher.ts";
import { SITE_URL } from "./lib/brand.ts";

const PORT = Number(process.env.PORT ?? 8787);
const DATA_DIR = process.env.JINX_DATA_DIR ?? fileURLToPath(new URL("../.data/", import.meta.url));
mkdirSync(DATA_DIR, { recursive: true });

// Binance and Bybit liquidations, kept across restarts (the liquidations signal reads them).
const liquidations = new LiquidationFeed({ path: join(DATA_DIR, "liquidations.json"), log: (m) => console.log(m) });
const venues = createVenues({
  liquidations,
  oiHistoryPath: join(DATA_DIR, "oi-history.json"),
  ...(process.env.JUPITER_API_KEY ? { jupiterUrl: "https://api.jup.ag", jupiterApiKey: process.env.JUPITER_API_KEY } : {}),
  // Token data reads Solana too; the public endpoint is heavily rate limited.
  ...(process.env.SOLANA_RPC_URL ? { solanaRpcUrl: process.env.SOLANA_RPC_URL } : process.env.HELIUS_API_KEY ? { solanaRpcUrl: `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}` } : {}),
  // X data (social, post_match) and wallet tracking: live when their keys are set, simulated or off otherwise.
  ...(process.env.TWITTERAPI_IO_KEY ? { twitterApiKey: process.env.TWITTERAPI_IO_KEY, postMatcher: process.env.ANTHROPIC_API_KEY ? claudePostMatcher() : undefined } : {}),
  ...(process.env.HELIUS_API_KEY ? { heliusApiKey: process.env.HELIUS_API_KEY } : {}),
  // Token risk (dev, snipers, insiders, bundlers, risk score), the token screener and trader leaderboards.
  ...(process.env.SOLANA_TRACKER_API_KEY ? { solanaTrackerApiKey: process.env.SOLANA_TRACKER_API_KEY } : {}),
  // Spot ETF flows (macro "ETF_FLOWS:BTC"): off until a SoSoValue key is set.
  ...(process.env.SOSOVALUE_API_KEY ? { sosoValueApiKey: process.env.SOSOVALUE_API_KEY } : {}),
});
const accounts = new Accounts(join(DATA_DIR, "accounts.db"));
const paperEngine = createEngine({
  store: new SqliteStore(join(DATA_DIR, "engine.db")),
  marketData: venues.marketData,
  signalProviders: venues.signalProviders,
  tokenFacts: venues.tokenFacts,
});

// Account limits: asked before every live order on any venue (set up once the engines exist).
let accountLimits: AccountLimitsService | null = null;
const accountGuard = (o: { deploymentId: string; usd: number | null; leverage: number }) => accountLimits?.guard(o) ?? Promise.resolve(null);
// Live trading on Solana (Phoenix perps, Jupiter prediction markets): the user's own Privy wallet
// with Jinx as a limited signer. Always mainnet, in a store of its own. Off unless JINX_SOL_LIVE=1
// (or the user is a tester).
const solCfg = solanaConfigFromEnv();
const solana =
  process.env.PRIVY_APP_ID && process.env.PRIVY_APP_SECRET
    ? new SolanaLive(solCfg, accounts, privySolanaApi(process.env.PRIVY_APP_ID, process.env.PRIVY_APP_SECRET, solCfg.authorizationKey))
    : null;
// USD per SOL for sizing in the UI: Phoenix's SOL mark.
if (solana) solana.solPrice = async () => (await venues.marketData.getQuote({ kind: "perp", venue: "phoenix", symbol: "SOL", assetClass: "crypto" })).price;
const solanaEngine = solana
  ? createEngine({
      store: new SqliteStore(join(DATA_DIR, "engine-live-solana.db")),
      marketData: venues.marketData,
      signalProviders: venues.signalProviders,
      tokenFacts: venues.tokenFacts,
      executor: new SolanaRouterExecutor(solana, (id) => accounts.deploymentOwner(id)),
      accountGuard,
    })
  : null;
const engine = new CompositeEngine(paperEngine, solanaEngine);
accountLimits = new AccountLimitsService({ accounts, engine, ownerOf: (id) => accounts.deploymentOwner(id), log: (m) => console.log(m) });
// "Close" limits shut everything down even when no new trade comes along.
setInterval(() => void accountLimits?.sweep().catch((e) => console.warn(`limits: ${(e as Error).message}`)), 60_000).unref();
// Live Jupiter prediction markets (off with JINX_PREDICTIONS_LIVE=0): orders from the user's Solana
// trading wallet on the Solana engine, the prediction program added to Jinx's signing policy, and
// winnings claimed every 10 minutes (the engine also claims when it settles a run's position).
if (solana && process.env.JINX_PREDICTIONS_LIVE !== "0") {
  const predictions = new PredictionLive(solana, accounts);
  solana.predictions = predictions;
  void solana
    .ensurePredictionPolicy()
    .then((m) => console.log(`  predictions: ${m}`))
    .catch((e) => console.warn(`  predictions: couldn't update the signing policy: ${(e as Error).message.slice(0, 200)}`));
  if (solanaEngine)
    setInterval(
      () =>
        void predictions
          .claimAll(solanaEngine)
          .then((r) => (r.claimed || r.failed.length) && console.log(`predictions: claimed ${r.claimed} ($${r.usd.toFixed(2)})${r.failed.length ? `, ${r.failed.length} failed: ${r.failed.join("; ").slice(0, 300)}` : ""}`))
          .catch((e) => console.warn(`predictions: claim sweep failed: ${(e as Error).message.slice(0, 200)}`)),
      10 * 60_000,
    ).unref();
}

// Live Phoenix perps (real orders with JINX_PHOENIX_LIVE=1; otherwise built and simulated only):
// orders from the user's Solana trading wallet on the Solana engine, with Phoenix, Flight and Ember
// added to Jinx's signing policy. The policy update waits a few seconds so it doesn't race the
// prediction one (both rewrite the same allow-list rule).
const phoenixCfg = phoenixConfigFromEnv();
const phoenix = solana ? new PhoenixLive(phoenixCfg, solana, accounts) : null;
if (solana && phoenix) {
  solana.phoenix = phoenix;
  if (phoenixCfg.enabled)
    setTimeout(
      () =>
        void solana
          .ensurePhoenixPolicy()
          .then((m) => console.log(`  phoenix: ${m}`))
          .catch((e) => console.warn(`  phoenix: couldn't update the signing policy: ${(e as Error).message.slice(0, 200)}`)),
      5_000,
    ).unref();
}

// Hourly snapshots of every database in the data directory (24 hourly + 14 daily kept), and a copy
// of each in Cloudflare R2 when R2_* is set (latest + 30 daily), so a lost disk loses nothing.
const r2Cfg = r2ConfigFromEnv();
const r2 = r2Cfg ? new R2(r2Cfg) : null;
const backups =
  process.env.JINX_BACKUPS === "0"
    ? null
    : new Backups({
        dataDir: DATA_DIR,
        log: (m) => console.log(`  ${m}`),
        offsite: r2 ? (folder, files, now, firstOfDay) => uploadSnapshot(r2, folder, files, now, 30, firstOfDay) : undefined,
      });
backups?.start();

const library = new StrategyLibrary(join(DATA_DIR, "library.db"));
// The provider the router actually uses for each kind (the first one registered), so a live feed
// listed ahead of a simulated fallback counts as live.
const signalModes = Object.fromEntries([...new Set(venues.signalProviders.flatMap((p) => p.kinds))].map((k) => [k, venues.signals.modeOf(k)!] as const));

// One bot for everyone: users link their own chat from Settings. TELEGRAM_CHAT_ID (optional) still gets everything.
const telegram = process.env.TELEGRAM_BOT_TOKEN
  ? new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, accounts, { username: process.env.TELEGRAM_BOT_USERNAME, log: (m) => console.warn(m) })
  : null;
telegram?.start();
// Buys that wait for the owner's yes: a Buy / Skip message in their Telegram, answered by tapping.
if (telegram) {
  telegram.decide = (id, key, approve) => engine.decide!(id, key, approve);
  engine.subscribe((e) => {
    const data = e.data as { ask?: boolean; approval?: string; expiresAt?: number; text?: string } | undefined;
    if (e.type !== "notify" || !data?.ask || !data.approval) return;
    const userId = accounts.deploymentOwner(e.deploymentId);
    if (!userId) return;
    void engine.getSnapshot(e.deploymentId).then((snap) => {
      const d = snap?.deployment;
      if (!d) return;
      const title = `${d.mode === "paper" && !d.alertsOnly ? "Practice · " : ""}${d.strategy.name}`;
      const minutes = Math.max(1, Math.round(((data.expiresAt ?? Date.now()) - Date.now()) / 60_000));
      return telegram.sendApproval(userId, { deploymentId: e.deploymentId, key: data.approval!, title, text: data.text ?? e.message, minutes });
    }).catch((err) => console.warn(`telegram ask: ${(err as Error).message}`));
  });
}
// Each person's own trade alerts in Telegram: buys, sells with what they made, misses, data problems,
// paused or stopped runs, and an optional morning summary (choices in Settings).
if (telegram) {
  const tradeAlerts = new TradeAlerts({
    engine,
    ownerOf: (id) => accounts.deploymentOwner(id),
    send: (userId, text, link) => telegram.sendToUser(userId, text, link),
    prefsOf: (userId) => alertPrefsOf(accounts, userId),
    linkedUsers: () => accounts.telegramUsers(),
    deploymentsOf: (userId) => accounts.deploymentsOf(userId),
    appUrl: process.env.JINX_APP_URL || SITE_URL,
    followersOf: (userId) => accounts.followersOf(userId),
    publicTrader: (userId) => {
      const p = accounts.profileOf(userId);
      return p?.showResults ? { username: p.username, showDollars: p.showDollars } : null;
    },
    log: (m) => console.warn(m),
  });
  tradeAlerts.start();
}
const notifier = createNotifier(engine, sinksFromEnv(), {
  perUser: telegram
    ? { ownerOf: (id) => accounts.deploymentOwner(id), send: (userId, a) => telegram.sendToUser(userId, `◆ ${a.strategyName}\n${a.text}`) }
    : undefined,
  includeFills: process.env.JINX_ALERT_FILLS === "1",
  // Practice runs say so in every message, so pretend trades are never mistaken for real ones.
  strategyName: async (id) => {
    const d = (await engine.getSnapshot(id))?.deployment;
    return d ? `${d.mode === "paper" && !d.alertsOnly ? "Practice · " : ""}${d.strategy.name}` : id;
  },
  log: (m) => console.warn(m),
});
// JINX_GUESTS=1 without PRIVY_APP_ID: a public practice demo, every browser its own guest, no wallets.
const auth = createAuthenticator({ appId: process.env.PRIVY_APP_ID, verificationKey: process.env.PRIVY_VERIFICATION_KEY, guests: process.env.JINX_GUESTS === "1" });
// Liquidations: Binance sends every coin; Bybit is followed for the 40 biggest perps Jinx lists.
// And open interest is read every minute, so funding.oi_change_1h_pct has a sample an hour back.
if (process.env.JINX_LIQUIDATIONS !== "0") {
  const perpCoins = async () => (await venues.catalog.list("perps", { limit: 40 })).flatMap((r) => (r.instrument.kind === "perp" && !r.instrument.dex ? [r.instrument.symbol] : []));
  void perpCoins()
    .then((coins) => liquidations.start(coins))
    .catch((e) => {
      console.warn(`liquidations: couldn't list perps, following the majors: ${(e as Error).message}`);
      liquidations.start(["BTC", "ETH", "SOL", "XRP", "DOGE", "HYPE", "SUI", "BNB", "ADA", "LINK"]);
    });
  setInterval(() => void perpCoins().then((c) => c.length && liquidations.setCoins(c)).catch(() => {}), 6 * 3_600_000).unref();
  setInterval(() => console.log(`liquidations: ${liquidations.seen.binance} from Binance, ${liquidations.seen.bybit} from Bybit since start`), 3_600_000).unref();
}
setInterval(() => void venues.marketData.phoenixMarkets().catch(() => {}), 60_000).unref();

// Jinx trades with real money only on the hosted service; paper runs stay for local development.
const allowPaper = process.env.JINX_ALLOW_PAPER === "1" || !auth.enabled;
// Practice: pretend money at real prices, on the paper engine (JINX_PRACTICE_BUDGET per user, 0 turns it off).
const practiceBudgetUsd = Number(process.env.JINX_PRACTICE_BUDGET ?? 10_000);

// Internal calls (operator tools, autopilot reviews): derived from the Privy app secret so an
// operator who holds that secret can reach /internal/*; random when there is none.
const INTERNAL_KEY = process.env.PRIVY_APP_SECRET ? createHmac("sha256", process.env.PRIVY_APP_SECRET).update("jinx-internal").digest("hex") : randomBytes(32).toString("hex");

// Users' own Solana RPCs, sealed with a server secret (JINX_SECRET_KEY, else Privy's app secret).
const rpcSecret = process.env.JINX_SECRET_KEY || process.env.PRIVY_APP_SECRET || "";
const userRpc = rpcSecret ? new UserRpcStore({ kvGet: (k) => accounts.kvGet(k), kvSet: (k, v) => accounts.kvSet(k, v) }, rpcSecret) : null;
if (solana && userRpc) solana.userRpc = (id) => userRpc.url(id);
// Autopilots: goal-driven portfolios, reviewed weekly (JINX_AUTOPILOT=0 turns them off).
const autopilots = process.env.JINX_AUTOPILOT === "0" ? null : new AutopilotStore(join(DATA_DIR, "autopilots.db"));
const app = createApp({
  autopilots,
  accountLimits: accountLimits ?? undefined,
  films: new FilmService({ dir: join(DATA_DIR, "films"), log: (m) => console.log(`  ${m}`) }),
  allowPaper,
  practiceBudgetUsd,
  catalog: venues.catalog,
  marketData: venues.marketData,
  engine,
  library,
  signalModes,
  notifier,
  auth,
  accounts,
  aiDailyLimit: Number(process.env.JINX_AI_DAILY_LIMIT ?? 30),
  solana: solana ?? undefined,
  phoenix: phoenix ?? undefined,
  userRpc: userRpc ?? undefined,
  solanaWithdrawals: solana ? new SolanaWithdrawals(new Connection(solCfg.rpcUrl, "confirmed")) : undefined,
  isAdmin: (userId) => Boolean(solana?.isTester(userId)),
  telegram: telegram ?? undefined,
  webOrigins: process.env.WEB_ORIGINS ? process.env.WEB_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean) : undefined,
  liveMaxTotalUsd: process.env.JINX_LIVE_MAX_TOTAL_USD ? Number(process.env.JINX_LIVE_MAX_TOTAL_USD) : undefined,
  internalKey: INTERNAL_KEY,
  backtest: { history: venues.history, tokenFacts: venues.tokenFacts, calendar: calendarFields, sky: skyFields },
});
engine.start();

// Usage at a glance, in the log (counts only, nobody's name or money): at boot and hourly.
async function logUsage() {
  const runs = await engine.listDeployments();
  const day = Date.now() - 86_400_000, week = Date.now() - 7 * 86_400_000;
  const kind = (d: (typeof runs)[number]) => (d.mode === "live" ? "live" : d.alertsOnly ? "alerts" : "practice");
  const venue = (d: (typeof runs)[number]) => {
    const i = (d.strategy.actions.find((a) => a.type === "open") as { instrument?: { kind: string; venue?: string } } | undefined)?.instrument;
    return !i ? "none" : i.kind === "outcome" ? `predictions ${i.venue}` : i.kind === "perp" ? `perps ${i.venue}` : i.kind;
  };
  const tally = (list: typeof runs, f: (d: (typeof runs)[number]) => string) => Object.entries(list.reduce<Record<string, number>>((m, d) => ((m[f(d)] = (m[f(d)] ?? 0) + 1), m), {})).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
  const active = runs.filter((d) => d.status === "running" || d.status === "paused");
  const owners = new Set(runs.map((d) => accounts.deploymentOwner(d.id)).filter(Boolean));
  const liveOwners = new Set(active.filter((d) => d.mode === "live").map((d) => accounts.deploymentOwner(d.id)).filter(Boolean));
  let fills = 0, liveFills = 0;
  for (const d of runs) {
    const n = (await engine.getFills(d.id).catch(() => [])).length;
    fills += n;
    if (d.mode === "live") liveFills += n;
  }
  console.log(
    `usage: ${runs.length} runs by ${owners.size} people (${tally(runs, kind)}); active now ${active.length} (${tally(active, kind)}; venues ${tally(active, venue)}), live by ${liveOwners.size} people, $${Math.round(active.filter((d) => d.mode === "live").reduce((n, d) => n + d.allocationUsd, 0))} live; ` +
      `started last 24h ${runs.filter((d) => d.createdAt > day).length}, last 7d ${runs.filter((d) => d.createdAt > week).length}; fills ${fills} (live ${liveFills})`,
  );
}
// Where people stop on the way to trading live: counts only. Balances are read from the chains.
async function logFunnel() {
  const f = accounts.funnel();
  const runs = await engine.listDeployments();
  const who = (pred: (d: (typeof runs)[number]) => boolean) => new Set(runs.filter(pred).map((d) => accounts.deploymentOwner(d.id)).filter(Boolean)).size;
  const conn = new Connection(solCfg.rpcUrl, "confirmed");
  const solFunded = (await Promise.all(f.solAddresses.map(async (a) => (await conn.getBalance(new PublicKey(a)).catch(() => 0)) >= 0.01e9))).filter(Boolean).length;
  console.log(
    `funnel: ${f.visitorsDrafted} visitors drafted without an account · ${f.users} signed up (${f.seen7d} seen in 7d) → ${f.drafted} drafted with AI → ${who(() => true)} started a run (${who((d) => d.mode === "paper" && !d.alertsOnly)} practice) → ` +
      `Solana wallet ${f.solWallets}, funded ${solFunded} → ${who((d) => d.mode === "live")} ever live, ${who((d) => d.mode === "live" && (d.status === "running" || d.status === "paused"))} live now`,
  );
}
setTimeout(() => void logUsage().catch((e) => console.warn(`usage: ${(e as Error).message}`)), 20_000).unref();
setTimeout(() => void logFunnel().catch((e) => console.warn(`funnel: ${(e as Error).message}`)), 25_000).unref();
setInterval(() => void logFunnel().catch(() => {}), 3_600_000).unref();
setInterval(() => void logUsage().catch(() => {}), 3_600_000).unref();

// Live runs: blocked and failed orders go to the server log too (run id prefix and reason only), so
// problems with real money can be diagnosed without reading anyone's private activity.
// How long after something happened (a price move, a signal's data) a live run acted on it.
engine.subscribe((e) => {
  const at = e.type === "trigger_fired" ? Number((e.data as { sourceAt?: unknown } | undefined)?.sourceAt) : NaN;
  if (!Number.isFinite(at)) return;
  void engine.getSnapshot(e.deploymentId).then((s) => {
    if (s?.deployment.mode === "live") console.log(`[latency ${e.deploymentId.slice(0, 8)}] acted ${((e.ts - at) / 1000).toFixed(1)} s after: ${e.message.slice(0, 80)}`);
  });
});
engine.subscribe((e) => {
  if (e.type !== "rejected" && e.type !== "error") return;
  void engine.getSnapshot(e.deploymentId).then((s) => {
    if (s?.deployment.mode === "live") console.warn(`[live ${e.deploymentId.slice(0, 8)}] ${e.type}: ${e.message.slice(0, 400)}`);
  });
});

// Create (or load) Jinx's Solana signer and policy now, so a setup problem shows up in the logs.
if (solana && solCfg.authorizationKey) {
  void solana
    .signer()
    .then(async (ids) => {
      const t = await solana.resolveTesters();
      console.log(`  solana signer: ready (${ids.signerId.slice(0, 8)}…) · testers ${t.resolved}${t.missing.length ? ` (not found: ${t.missing.join(", ")})` : ""}`);
      const reachable = solana.ownerIds().filter((id) => accounts.telegramLink(id)).length;
      console.log(`  ai outage alerts: ${reachable}/${solana.ownerIds().length} owner(s) on Telegram`);
    })
    .catch((e) => console.log(`  solana signer: FAILED · ${(e as Error).message.slice(0, 300)}`));
}

// Claude unreachable: tell Jinx's owners once when drafting stops and once when it's back.
onAiOutage(({ down, reason, since }) => {
  const mins = Math.max(1, Math.round((Date.now() - since) / 60_000));
  const text = down
    ? `◆ Jinx ops\nAI drafting is DOWN: ${reason}. Only plainly written ideas can be drafted now; edits and pictures get an error.${/credits/.test(reason) ? " Top up at console.anthropic.com → Billing." : ""}`
    : `◆ Jinx ops\nAI drafting is back (was down ${mins} min: ${reason}).`;
  const owners = solana?.ownerIds() ?? [];
  void Promise.all(owners.map((id) => telegram?.sendToUser(id, text).catch(() => false) ?? false)).then((sent) => {
    if (!sent.some(Boolean)) console.error(`[ai] couldn't reach an owner on Telegram (${owners.length} owner(s)): ${text.replace(/\n/g, " ")}`);
  });
});

// Without practice, simulated runs don't belong on the hosted service: stop any left over (their
// history stays readable). Alerts-only runs never trade and keep running.
if (!allowPaper && !(practiceBudgetUsd > 0)) {
  void (async () => {
    for (const d of await engine.listDeployments()) {
      if (d.mode !== "paper" || d.alertsOnly || (d.status !== "running" && d.status !== "paused")) continue;
      await engine.kill(d.id).catch(() => {});
      await engine.note?.(d.id, "notify", "Paper trading has ended. Jinx now trades with real money only; start this strategy live to keep going.").catch(() => {});
    }
  })();
}

// Never serve publicly without sign-in: in local mode every request acts as one shared user.
const publicBind = process.env.HOST && !/^(127\.0\.0\.1|localhost|::1)$/.test(process.env.HOST);
if (!auth.enabled && (process.env.NODE_ENV === "production" || publicBind)) {
  console.error("Refusing to start: sign-in is off (PRIVY_APP_ID missing) and this is a public server. Set PRIVY_APP_ID, or run locally.");
  process.exit(1);
}
const HOST = process.env.HOST ?? (auth.enabled ? "0.0.0.0" : "127.0.0.1");

// The autopilots' weekly reviews: checked every hour, each one runs when it's due.
if (autopilots) {
  const reviewDue = () =>
    void Promise.resolve(app.request("/internal/autopilot/tick", { method: "POST", headers: { "x-jinx-internal": INTERNAL_KEY } }))
      .then(async (r: Response) => {
        const j = (await r.json().catch(() => null)) as { reviewed?: string[] } | null;
        if (j?.reviewed?.length) console.log(`autopilot: reviewed ${j.reviewed.length}`);
      })
      .catch((e: unknown) => console.warn(`autopilot reviews: ${(e as Error).message}`));
  setTimeout(reviewDue, 2 * 60_000).unref();
  setInterval(reviewDue, 3_600_000).unref();
}

const server = serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (info) => {
  console.log(`jinx api listening on http://localhost:${info.port}`);
  console.log(`  data: ${DATA_DIR}`);
  console.log(`  alerts: ${[telegram ? "Telegram per user" : null, ...notifier.sinks].filter(Boolean).join(", ") || "off (set TELEGRAM_BOT_TOKEN for per-user Telegram alerts)"}`);
  console.log(`  auth: ${auth.guests ? "guests (practice demo, no sign-in, no wallets)" : auth.enabled ? `Privy (${auth.appId})` : "local mode (set PRIVY_APP_ID to require sign-in)"}`);
  console.log(`  backups: ${process.env.JINX_BACKUPS === "0" ? "off" : `hourly on the volume${r2Cfg ? ` + Cloudflare R2 (${r2Cfg.bucket})` : " (set R2_* for an off-site copy)"}`}`);
  console.log(
    `  solana: ${solana ? `${solCfg.enabled ? "ON" : "off (JINX_SOL_LIVE=1 to enable)"} · signer ${solCfg.authorizationKey ? "set" : "needs PRIVY_AUTHORIZATION_KEY"} · rpc ${new URL(solCfg.rpcUrl).host} · cap ${solCfg.maxAllocationUsd != null ? `$${solCfg.maxAllocationUsd}` : "none"} · jupiter ${solCfg.jupiterApiKey ? "api key" : "free tier (JUPITER_API_KEY)"}` : "unavailable (needs Privy)"}`
  );
  console.log(`  phoenix perps: ${phoenix ? `${phoenixCfg.enabled ? "ON" : "simulate only (JINX_PHOENIX_LIVE=1 to trade)"} · builder fee ${phoenixCfg.builderAuthority ? "on" : "off (PHOENIX_BUILDER_AUTHORITY)"}` : "unavailable (needs Privy)"}`);
  console.log(`  AI generation: ${process.env.ANTHROPIC_API_KEY ? "Claude (claude-opus-5-5)" : "plain sentences only (set ANTHROPIC_API_KEY for Claude)"}`);
});

// Replace placeholder instruments in seeded examples with real ones (best effort, in the background).
(async () => {
  for (const e of library.placeholderEntries()) {
    try {
      const { strategy, replaced } = await resolvePlaceholders(e.strategy, venues.catalog);
      if (replaced.length) {
        library.save(strategy, { author: e.author, replaceId: e.id });
        console.log(`  resolved ${e.id}: ${replaced.join(", ")}`);
      }
    } catch (err) {
      console.warn(`  could not resolve ${e.id}: ${(err as Error).message}`);
    }
  }
})();

let closing = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (closing) return;
    closing = true;
    console.log("shutting down…");
    // Never let a slow venue call or long poll keep the old process (and its database locks) alive.
    setTimeout(() => process.exit(0), 3_000).unref();
    telegram?.stop();
    backups?.stop();
    server.close();
    await engine.shutdown();
    try {
      await venues.ctx.oi.flush();
      liquidations.stop();
    } catch {}
    library.close();
    accounts.close();
    process.exit(0);
  });
}
