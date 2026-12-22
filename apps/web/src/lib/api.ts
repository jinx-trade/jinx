import type { GraphView, Issue, Instrument, Strategy } from "@jinx/strategy";
import type { DeploymentRecord, DeploymentSnapshot, EngineEvent, Fill } from "@jinx/engine";
import type { MarketListing, Product, Quote } from "@jinx/venues";

/**
 * Typed client for the Jinx API (apps/api). Base URL from
 * NEXT_PUBLIC_API_URL, defaulting to the local dev server.
 */

export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8787").replace(/\/$/, "");

/** Which Telegram alerts you get. */
export interface AlertPrefs {
  trades: boolean;
  problems: boolean;
  status: boolean;
  daily: boolean;
  practice: boolean;
  follows: boolean;
}

/** Your own Solana RPC, as Jinx shows it back: only its host. */
export interface UserRpc {
  host: string;
  savedAt: number;
  latencyMs?: number;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public issues?: Issue[]
  ) {
    super(message);
  }
}

/** Set by the auth provider: returns the signed-in user's access token (or null). */
let tokenGetter: (() => Promise<string | null>) | null = null;
/**
 * While sign-in is still loading, requests wait for it (up to a few seconds) instead of going out
 * without a token and showing "sign in required" or "private run" for a moment.
 */
let authSettled: Promise<void> = Promise.resolve();
let settleAuth: (() => void) | null = null;
export function authLoading() {
  if (settleAuth) return;
  authSettled = new Promise((r) => (settleAuth = r));
}
export function authLoaded() {
  settleAuth?.();
  settleAuth = null;
}
export function setTokenGetter(fn: (() => Promise<string | null>) | null) {
  tokenGetter = fn;
}
async function authHeader(): Promise<Record<string, string>> {
  await Promise.race([authSettled, new Promise((r) => setTimeout(r, 4000))]);
  const t = tokenGetter ? await tokenGetter().catch(() => null) : null;
  return t ? { authorization: `Bearer ${t}` } : {};
}

export type ChartRange = "1H" | "1D" | "1W" | "1M" | "1Y";
export type ChartInterval = "1m" | "5m" | "15m" | "30m" | "1h" | "4h" | "1d" | "1w";
export interface ChartData {
  range: ChartRange | null;
  interval: ChartInterval;
  intervalMs: number;
  source: string;
  /** More (older) bars exist before the first one. */
  hasMore: boolean;
  /** [openTimeMs, open, high, low, close, volumeUsd | null] */
  candles: [number, number, number, number, number, number | null][];
  /** Perps, when asked: [timeMs, fundingRatePerHour] over the last 7 days. */
  funding?: [number, number][];
}

async function req<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: { ...(init?.json !== undefined ? { "content-type": "application/json" } : {}), ...(await authHeader()), ...init?.headers },
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(data?.error ?? `HTTP ${res.status}`, res.status, data?.issues ?? data?.errors);
  return data as T;
}

/** Pooled results of a strategy's runs: shown only from at least 3 runs that traded. */
export interface Pooled {
  runs: number;
  /** Median return on what went in, percent. */
  median: number | null;
  /** Share of runs that are up, 0–1. */
  inProfit: number | null;
}
export interface StrategyStats {
  runs: number;
  people: number;
  running: number;
  runs7d: number;
  lastRunAt: number | null;
  live: Pooled;
  practice: Pooled;
  /** The creator's own real-money runs they shared on the leaderboard: their best return. */
  creator?: { returnPct: number; runs: number } | null;
}
export interface Creator {
  name: string;
  handle: string | null;
  official: boolean;
  /** Their Jinx profile, when they have one and published this under their name. */
  profile?: { username: string; avatar: string | null; verified: boolean } | null;
}

/* ---------------- social (opt-in profiles) ---------------- */

/** A trader's results over a window; dollar fields are null when they hide amounts. */
export interface TraderStatsView {
  days: number;
  pnlUsd: number | null;
  returnPct: number | null;
  investedUsd: number | null;
  trades: number;
  closed: number;
  won: number;
  volumeUsd: number | null;
  lastTradeAt: number | null;
}

export interface TradeItemView {
  at: number;
  kind: "buy" | "sell";
  name: string;
  side: "long" | "short" | null;
  /** Null when they hide amounts. */
  usd: number | null;
  /** Dollars, or just its sign (1, 0, −1) when they hide amounts; null on buys. */
  pnlUsd: number | null;
  reason: string;
  strategyName: string;
  sourceId: string | null;
}

export interface ProfileCard {
  username: string;
  display: string;
  xHandle: string | null;
  verified: boolean;
  avatar: string | null;
  followers: number;
}

export interface PublicProfile extends ProfileCard {
  bio: string;
  since: number;
  following: number;
  isMe: boolean;
  isFollowing: boolean;
  showDollars: boolean;
  results: { d7: TraderStatsView; d30: TraderStatsView; trades: TradeItemView[] } | null;
  strategies: LibraryEntry[];
  /** Older API: token rewards earned as a creator. Not shown. */
  earnedTokens?: number;
}

export interface BoardRow extends ProfileCard {
  rank: number;
  showDollars: boolean;
  stats: TraderStatsView;
}

export type FeedItem =
  | { type: "trade"; at: number; who: { username: string; display: string; avatar: string | null; verified: boolean }; trade: TradeItemView }
  | { type: "strategy"; at: number; who: { username: string; display: string; avatar: string | null; verified: boolean }; strategy: { id: string; name: string; summary: string | null } };

export interface LibraryEntry {
  id: string;
  strategy: Strategy;
  author?: string;
  forkedFrom: string | null;
  forks: number;
  createdAt: number;
  updatedAt: number;
  graph?: GraphView;
  published?: boolean;
  publishedAt?: number | null;
  summary?: string | null;
  showHandle?: boolean;
  creator?: Creator;
  stats?: StrategyStats | null;
  /** The caller made it (from GET /strategies/:id). */
  mine?: boolean;
  /** The caller's X handle, when they made it and connected X. */
  myHandle?: string | null;
}

export interface GenerateResult {
  strategy: Strategy;
  warnings: Issue[];
  rationale: string;
  source: "claude" | "template";
  notes: string[];
  graph: GraphView;
}

export interface GenerateProgress {
  type: "search" | "submit" | "invalid" | "thinking" | "fallback";
  message: string;
}

export type Snapshot = DeploymentSnapshot & {
  graph?: GraphView;
  builderFeesUsd?: number;
  shared?: boolean;
  /** The caller owns this run. */
  mine?: boolean;
  /** The saved strategy behind it, if any. */
  strategyEntry?: { id: string; published: boolean; mine: boolean; name: string } | null;
};

export interface LeaderRow {
  strategy?: Strategy;
  deploymentId: string;
  strategyId: string;
  name: string;
  author: string | null;
  tags: string[];
  status: string;
  mode: string;
  returnPct: number;
  openPositions: number;
  /** [timeMs, returnPct] */
  returnCurve: [number, number][];
  since: number;
  /** The published strategy it was started from. */
  source?: { id: string; name: string; creator: Creator } | null;
  trades?: number;
  closed?: number;
  won?: number;
}

export interface Stats {
  deployments: number;
  running: number;
  strategies: number;
  fills: number;
  volumeUsd: number;
  feesUsd: number;
  builderFeesUsd: number;
}

/* ---------------- Backtest (mirrors apps/api/src/backtest/run.ts) ---------------- */

export type BacktestInterval = "1h" | "15m";
export type CoverageStatus = "historical" | "partial" | "unknown" | "engine" | "unused";

export interface BacktestFill {
  ts: number;
  instrumentKey: string;
  label: string;
  side: "buy" | "sell";
  qty: number;
  price: number;
  notionalUsd: number;
  feeUsd: number;
  realizedPnlUsd: number | null;
  fundingUsd: number | null;
  reason: Fill["reason"];
}

export interface BacktestCoverage {
  quality: "full" | "partial" | "none";
  note: string;
  notes: string[];
  signals: { id: string; kind: string; label: string; status: CoverageStatus; fields: { field: string; availability: number }[]; note?: string }[];
  instruments: {
    key: string;
    label: string;
    role: "traded" | "signal" | "reference";
    status: "historical" | "unsupported" | "error" | "no_data";
    source?: string;
    bars?: number;
    firstBarAt?: number;
    lastBarAt?: number;
    reason?: string;
  }[];
  triggers: { id: string; label: string; fires: number; entry: boolean; unknownRefs: string[] }[];
}

export interface BacktestResult {
  strategyId: string;
  name: string;
  interval: BacktestInterval;
  period: { requestedStart: number; start: number; end: number; days: number; frames: number };
  allocationUsd: number;
  stats: {
    endEquityUsd: number;
    returnPct: number;
    maxDrawdownPct: number;
    trades: number;
    closedTrades: number;
    winRatePct: number | null;
    feesUsd: number;
    builderFeesUsd: number;
    fundingUsd: number;
    exposurePct: number;
    openPositions: number;
    rejectedOrders: number;
  };
  equityCurve: [number, number][];
  fills: BacktestFill[];
  fillsTruncated: boolean;
  triggerFires: Record<string, number>;
  rejections: { message: string; count: number }[];
  coverage: BacktestCoverage;
  timing: { historyMs: number; replayMs: number };
}

export interface BacktestRequest {
  strategy?: Strategy;
  strategyId?: string;
  days?: number;
  allocationUsd?: number;
  interval?: BacktestInterval;
}

export interface Me {
  authEnabled: boolean;
  user: { id: string; wallets?: string[]; displayName?: string | null } | null;
  ai: { usedToday: number; dailyLimit: number | null } | null;
  /** Jinx's owners. */
  isAdmin?: boolean;
}

export interface SolanaStatus {
  enabled: boolean;
  signerId: string | null;
  policyId: string | null;
  wallet: { address: string; delegated: boolean } | null;
  balances: { sol: number | null; usdc: number | null; usd: number | null } | null;
  solUsd: number | null;
  maxAllocationUsd: number | null;
  feeBps: number;
  holder: { active: boolean; holds: number; minAmount: number; discount: number; feeMultiplier: number } | null;
  ready: boolean;
  blockers: string[];
}

/** Mirrors PhoenixStatus in apps/api/src/live/phoenix.ts */
export interface PhoenixStatus {
  enabled: boolean;
  wallet: string | null;
  account: { state: string; canTrade: boolean; crossCollateralUsd: number; withdrawableUsd: number; portfolioUsd: number; registered: boolean } | null;
  blockers: string[];
}

async function streamResult<T = GenerateResult, P = GenerateProgress>(path: string, body: unknown, onProgress: (p: P) => void, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(await authHeader()) },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const err = await res.json().catch(() => null);
    throw new ApiError(err?.error ?? `HTTP ${res.status}`, res.status);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const event = /^event: (.*)$/m.exec(chunk)?.[1];
      const data = chunk
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => l.slice(6))
        .join("\n");
      if (!data) continue;
      const payload = JSON.parse(data);
      if (event === "progress") onProgress(payload);
      else if (event === "result") return payload as T;
      else if (event === "error") throw new ApiError(payload.error, 422);
    }
  }
  throw new ApiError("stream ended without a result", 500);
}

export type FilmStatus = "queued" | "rendering" | "done" | "failed";

/* ---------------- Autopilot ---------------- */

export type AutopilotRisk = "careful" | "balanced" | "bold";
export interface AutopilotSleeve {
  name: string;
  weightPct: number;
  allocationUsd: number;
  why: string;
  thesis: string;
  strategy: Strategy;
  rationale: string;
  backtest: { days: number; returnPct: number; maxDrawdownPct: number; trades: number; winRatePct: number | null; quality: "full" | "partial" | "none"; note: string } | null;
  deploymentId?: string;
  status?: "running" | "paused" | "replaced" | "failed";
  error?: string;
  live: { equityUsd: number; returnPct: number; positions: number; status: string; lastTickAt: number | null } | null;
}
export interface AutopilotReview {
  at: number;
  summary: string;
  changes: { type: "keep" | "replace" | "pause" | "resume"; sleeve: string; why: string; thesis?: string }[];
  applied: boolean;
  appliedAt?: number;
  errors?: string[];
}
export interface Autopilot {
  id: string;
  goal: { amountUsd: number; risk: AutopilotRisk; focus?: string };
  mode: "paper" | "live";
  status: "draft" | "running" | "paused" | "stopped";
  summary: string;
  sleeves: AutopilotSleeve[];
  reviews: AutopilotReview[];
  autoApply: boolean;
  createdAt: number;
  startedAt?: number;
  nextReviewAt?: number;
  totals: { valueUsd: number; pnlUsd: number; returnPct: number; positions: number };
  /** Sleeves that couldn't start, right after starting. */
  failed?: string[];
}
export interface AutopilotProgress {
  type: "plan" | "draft" | "backtest" | "done" | "warn";
  message: string;
}

export const api = {
  autopilotPlan: (goal: { amountUsd: number; risk: AutopilotRisk; focus?: string }, onProgress: (p: AutopilotProgress) => void, signal?: AbortSignal) =>
    streamResult<Autopilot, AutopilotProgress>("/autopilot/plan/stream", goal, onProgress, signal),
  autopilots: () => req<{ autopilots: Autopilot[] }>("/autopilot"),
  autopilot: (id: string) => req<Autopilot>(`/autopilot/${encodeURIComponent(id)}`),
  startAutopilot: (id: string, mode: "paper" | "live", confirm?: string) => req<Autopilot>(`/autopilot/${encodeURIComponent(id)}/start`, { method: "POST", json: { mode, ...(confirm ? { confirm } : {}) } }),
  reviewAutopilot: (id: string) => req<Autopilot>(`/autopilot/${encodeURIComponent(id)}/review`, { method: "POST", json: {} }),
  applyAutopilot: (id: string, confirm?: string) => req<Autopilot>(`/autopilot/${encodeURIComponent(id)}/apply`, { method: "POST", json: confirm ? { confirm } : {} }),
  autopilotSettings: (id: string, autoApply: boolean) => req<Autopilot>(`/autopilot/${encodeURIComponent(id)}/settings`, { method: "POST", json: { autoApply } }),
  autopilotControl: (id: string, action: "pause" | "resume" | "stop") => req<Autopilot>(`/autopilot/${encodeURIComponent(id)}/${action}`, { method: "POST", json: {} }),
  solanaStatus: () => req<SolanaStatus>("/live/solana"),
  linkSolana: (address: string) => req<SolanaStatus>("/live/solana/link", { method: "POST", json: { address } }),
  prepareSolanaWithdraw: (body: { asset: string; amount: number | "max"; destination: string }) =>
    req<{ transaction: string; asset: string; amount: number; destination: string }>("/live/solana/withdraw/prepare", { method: "POST", json: body }),
  submitSolanaWithdraw: (transaction: string) => req<{ signature: string }>("/live/solana/withdraw/submit", { method: "POST", json: { transaction } }),
  accountLimits: () => req<LimitsUsage>("/account/limits"),
  setAccountLimits: (l: AccountLimitsInput) => req<LimitsUsage>("/account/limits", { method: "PUT", json: l }),
  clearAccountLimits: () => req<LimitsUsage>("/account/limits", { method: "DELETE" }),
  stopAll: () => req<{ stopped: number }>("/account/stop-all", { method: "POST", json: {} }),
  phoenixStatus: () => req<PhoenixStatus>("/live/phoenix"),
  phoenixRegister: () => req<{ signature: string | null; already: boolean }>("/live/phoenix/register", { method: "POST", json: {} }),
  phoenixDeposit: (usd: number) => req<{ signature: string }>("/live/phoenix/deposit", { method: "POST", json: { usd } }),
  phoenixWithdraw: (usd: number) => req<{ signature: string }>("/live/phoenix/withdraw", { method: "POST", json: { usd } }),

  me: () => req<Me>("/me"),
  reportProfile: (body: { wallets?: string[]; displayName?: string | null }) => req<Me["user"]>("/me", { method: "POST", json: body }),

  health: () =>
    req<{ ok: boolean; ts: number; signals: Record<string, "live" | "simulated">; trading?: { phoenix: boolean; predictions: boolean; solana: boolean } }>("/health"),

  markets: (product: Product, opts: { search?: string; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.search) q.set("search", opts.search);
    if (opts.limit) q.set("limit", String(opts.limit));
    return req<{ product: Product; rows: MarketListing[] }>(`/markets/${product}?${q}`);
  },
  market: (key: string) => req<MarketListing>(`/market?key=${encodeURIComponent(key)}`),
  chart: (instrument: Instrument, range: ChartRange, opts: { funding?: boolean } = {}) =>
    req<ChartData>("/chart", { method: "POST", json: { instrument, range, ...opts } }),
  /** `bars` bars of `interval` that open before `end` (default: now). */
  chartBars: (instrument: Instrument, interval: ChartInterval, opts: { end?: number; bars?: number; funding?: boolean } = {}) =>
    req<ChartData>("/chart", { method: "POST", json: { instrument, interval, ...opts } }),
  quote: (instrument: Instrument, opts: { side?: "buy" | "sell"; sizeUsd?: number } = {}) =>
    req<Quote>("/quote", { method: "POST", json: { instrument, ...opts } }),

  strategies: (sort: "trending" | "runs" | "results" | "new" = "trending") => req<{ strategies: LibraryEntry[] }>(`/strategies?sort=${sort}`),
  /** The caller's own strategies, published or not, and what being a creator has earned them. */
  myStrategies: () => req<{ strategies: LibraryEntry[]; creator: { feesUsd: number; tokens: number; days: number } | null }>("/me/strategies"),
  /** Owner: publish the strategy behind a run (saved first if it never was). */
  publishRun: (id: string, o: { name: string; summary?: string; showHandle: boolean }) => req<LibraryEntry>(`/deployments/${encodeURIComponent(id)}/publish`, { method: "POST", json: o }),
  publishStrategy: (id: string, o: { name: string; summary?: string; showHandle: boolean }) => req<LibraryEntry>(`/strategies/${encodeURIComponent(id)}/publish`, { method: "POST", json: o }),
  unpublishStrategy: (id: string) => req<{ ok: true }>(`/strategies/${encodeURIComponent(id)}/unpublish`, { method: "POST" }),
  strategy: (id: string) => req<LibraryEntry>(`/strategies/${encodeURIComponent(id)}`),
  examples: () => req<{ strategies: Strategy[] }>("/strategies/examples"),
  validate: (strategy: unknown) =>
    req<{ ok: true; strategy: Strategy; warnings: Issue[]; graph: GraphView }>("/strategies/validate", { method: "POST", json: { strategy } }),
  saveStrategy: (strategy: Strategy, author = "@you") => req<LibraryEntry>("/strategies", { method: "POST", json: { strategy, author } }),
  updateStrategy: (id: string, strategy: Strategy) => req<LibraryEntry>(`/strategies/${encodeURIComponent(id)}`, { method: "PUT", json: { strategy } }),
  fork: (id: string, author = "@you") => req<LibraryEntry>(`/strategies/${encodeURIComponent(id)}/fork`, { method: "POST", json: { author } }),
  deleteStrategy: (id: string) => req<{ ok: true }>(`/strategies/${encodeURIComponent(id)}`, { method: "DELETE" }),

  generate: (thesis: string) => req<GenerateResult>("/ai/generate", { method: "POST", json: { thesis } }),

  /** Streams progress events while the strategy is generated. */
  /** Draft from words, pictures (a marked-up chart, a screenshot of a call), or both. */
  generateStream(thesis: string, onProgress: (p: GenerateProgress) => void, signal?: AbortSignal, images?: { mediaType: string; data: string }[]): Promise<GenerateResult> {
    return streamResult("/ai/generate/stream", { thesis, ...(images?.length ? { images: images.map(({ mediaType, data }) => ({ mediaType, data })) } : {}) }, onProgress, signal);
  },
  /** Change a strategy with a plain-language instruction ("stop at 5%", "add an exit if…"). */
  refineStream(strategy: Strategy, instruction: string, onProgress: (p: GenerateProgress) => void, signal?: AbortSignal): Promise<GenerateResult> {
    return streamResult("/ai/refine/stream", { strategy, instruction }, onProgress, signal);
  },

  deployments: () => req<{ deployments: Snapshot[] }>("/deployments"),
  /** Your practice money (pretend dollars, real prices). */
  practice: () => req<{ enabled: boolean; budgetUsd: number; usedUsd: number; leftUsd: number; running: number; maxRuns: number }>("/practice"),
  deploy: (body: { strategy?: Strategy; strategyId?: string; source?: string; allocationUsd: number; intervalSec?: number; mode?: "paper" | "live"; confirm?: string; alertsOnly?: boolean }) =>
    req<DeploymentRecord>("/deployments", { method: "POST", json: body }),
  deployment: (id: string) => req<Snapshot>(`/deployments/${encodeURIComponent(id)}`),
  events: (id: string, since?: number) => req<{ events: EngineEvent[] }>(`/deployments/${encodeURIComponent(id)}/events${since ? `?since=${since}` : ""}`),
  fills: (id: string) => req<{ fills: Fill[] }>(`/deployments/${encodeURIComponent(id)}/fills`),
  control: (id: string, action: "pause" | "resume" | "stop" | "kill" | "tick") =>
    req<Snapshot>(`/deployments/${encodeURIComponent(id)}/${action}`, { method: "POST" }),
  /** Sell `fraction` of one open position at market, now. */
  sellPosition: (id: string, positionId: string, fraction: number) =>
    req<{ ok: boolean; snapshot: Snapshot }>(`/deployments/${encodeURIComponent(id)}/positions/${encodeURIComponent(positionId)}/close`, { method: "POST", json: { fraction } }),
  writeOff: (id: string, positionId: string) =>
    req<{ ok: boolean; snapshot: Snapshot }>(`/deployments/${encodeURIComponent(id)}/positions/${encodeURIComponent(positionId)}/writeoff`, { method: "POST", json: {} }),
  /** Answer a buy that waits for the owner's yes. */
  decide: (id: string, key: string, approve: boolean) =>
    req<{ ok: boolean; snapshot: Snapshot }>(`/deployments/${encodeURIComponent(id)}/pending/${encodeURIComponent(key)}`, { method: "POST", json: { approve } }),
  /** Turn a plain instruction into steps to review (nothing happens yet). */
  instruct: (id: string, text: string) =>
    req<{ planId: string; steps: { kind: "sell" | "exits" | "rules"; label: string }[]; rationale: string }>(`/deployments/${encodeURIComponent(id)}/instruct`, { method: "POST", json: { text } }),
  applyPlan: (id: string, planId: string) =>
    req<{ done: string[]; snapshot: Snapshot }>(`/deployments/${encodeURIComponent(id)}/instruct/${encodeURIComponent(planId)}/apply`, { method: "POST", json: {} }),

  /** Replay a strategy over the last N days of history through the real engine. */
  backtest: (body: BacktestRequest, signal?: AbortSignal) => req<BacktestResult>("/backtest", { method: "POST", json: body, signal }),

  alerts: () =>
    req<{ sinks: string[]; configured: boolean; recent: { strategyName: string; text: string; ts: number; kind: string }[]; help: string }>("/alerts"),
  testAlert: () => req<{ ok: true }>("/alerts/test", { method: "POST" }),
  leaderboard: () => req<{ rows: LeaderRow[]; strategies: LibraryEntry[] }>("/leaderboard"),
  shareRun: (id: string, shared: boolean) => req<{ shared: boolean }>(`/deployments/${encodeURIComponent(id)}/share`, { method: "POST", json: { shared } }),
  /** Owner: freeze the run's result (percent only) into a card with its own share link. */
  resultCard: (id: string, showAmounts = false) =>
    req<{ id: string; url: string; image: string; receipt: string; returnPct: number; practice: boolean; amounts: boolean }>(`/deployments/${encodeURIComponent(id)}/card`, { method: "POST", json: { showAmounts } }),
  /** Owner: the run's closed trades, newest first, to film one. */
  filmTrades: (id: string) =>
    req<{ trades: { positionId: string; side: "long" | "short"; market: string; leverage: number; pct: number; closedAt: number }[] }>(`/deployments/${encodeURIComponent(id)}/film-trades`),
  /** Owner: make a short film of one closed trade; it renders in the background. */
  makeFilm: (id: string, o: { positionId?: string; showAmounts: boolean; rules?: Record<string, string> }) =>
    req<{ id: string; status: FilmStatus; error?: string }>(`/deployments/${encodeURIComponent(id)}/film`, { method: "POST", json: o }),
  film: (filmId: string) => req<{ status: FilmStatus; error?: string; video: string | null }>(`/films/${encodeURIComponent(filmId)}`),
  /** Keys that let an AI assistant (over MCP) read your runs. The key itself comes back once, on create. */
  myProfile: () => req<{ profile: PublicProfile | null; settings: { showResults: boolean; showDollars: boolean } | null; xHandle: string | null }>("/me/profile"),
  saveProfile: (p: { username: string; display?: string; bio?: string; showResults: boolean; showDollars: boolean }) => req<{ profile: PublicProfile }>("/me/profile", { method: "PUT", json: p }),
  deleteProfile: () => req<{ profile: null }>("/me/profile", { method: "DELETE" }),
  profile: (username: string) => req<{ profile: PublicProfile }>(`/profiles/${encodeURIComponent(username.replace(/^@/, ""))}`),
  searchProfiles: (q: string) => req<{ profiles: ProfileCard[] }>(`/profiles?q=${encodeURIComponent(q)}`),
  follow: (username: string) => req<{ following: boolean; followers: number }>(`/profiles/${encodeURIComponent(username)}/follow`, { method: "POST", json: {} }),
  unfollow: (username: string) => req<{ following: boolean; followers: number }>(`/profiles/${encodeURIComponent(username)}/follow`, { method: "DELETE" }),
  traderBoard: (days: 7 | 30, sort: "pnl" | "return") => req<{ rows: BoardRow[]; days: number; sort: string; minInvestedUsd: number }>(`/leaderboard/traders?days=${days}&sort=${sort}`),
  feed: () => req<{ items: FeedItem[]; following: number }>("/me/feed"),
  myRpc: () => req<{ rpc: UserRpc | null; available: boolean }>("/me/rpc"),
  setMyRpc: (url: string) => req<{ rpc: UserRpc }>("/me/rpc", { method: "PUT", json: { url } }),
  clearMyRpc: () => req<{ rpc: null }>("/me/rpc", { method: "DELETE" }),
  aiKeys: () => req<{ keys: { id: string; label: string; createdAt: number }[] }>("/me/ai-keys"),
  createAiKey: (label: string) => req<{ key: string; id: string; label: string; createdAt: number }>("/me/ai-keys", { method: "POST", json: { label } }),
  deleteAiKey: (id: string) => req<{ ok: true }>(`/me/ai-keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** A strategy the X bot drafted for someone who tagged the product account on X. */
  draft: (id: string) => req<{ id: string; thesis: string; strategy: Strategy }>(`/drafts/${encodeURIComponent(id)}`),
  /** A shared result's strategy, to run it yourself. */
  result: (id: string) => req<{ id: string; name: string; practice: boolean; returnPct: number; strategy: Strategy }>(`/results/${encodeURIComponent(id)}`),
  stats: () => req<Stats>("/stats"),

  alertsMe: () => req<{ available: boolean; telegram: { username: string | null; linkedAt: number } | null }>("/alerts/me"),
  alertPrefs: () => req<{ prefs: AlertPrefs }>("/alerts/prefs"),
  setAlertPrefs: (p: Partial<AlertPrefs>) => req<{ prefs: AlertPrefs }>("/alerts/prefs", { method: "PUT", json: p }),
  linkTelegram: () => req<{ url: string }>("/alerts/telegram/link", { method: "POST", json: {} }),
  unlinkTelegram: () => req<{ ok: true }>("/alerts/telegram", { method: "DELETE" }),
  testMyAlert: () => req<{ ok: true }>("/alerts/me/test", { method: "POST", json: {} }),
  /** Events from the signed-in user's own runs (token in the query: EventSource can't send headers). */
  subscribeMine(onEvent: (e: EngineEvent) => void): () => void {
    let es: EventSource | null = null;
    let closed = false;
    (async () => {
      const t = tokenGetter ? await tokenGetter().catch(() => null) : null;
      if (closed) return;
      es = new EventSource(`${API_URL}/events/stream${t ? `?token=${encodeURIComponent(t)}` : ""}`);
      const handler = (m: MessageEvent) => {
        try {
          onEvent(JSON.parse(m.data));
        } catch {}
      };
      for (const ty of ["fill", "rejected", "notify", "status", "error", "warning"]) es.addEventListener(ty, handler as EventListener);
    })();
    return () => {
      closed = true;
      es?.close();
    };
  },
  /**
   * Subscribe to live engine events (SSE). Returns an unsubscribe function. Practice and live runs
   * are private, so the stream carries the owner's token (in the query: EventSource can't send headers).
   */
  subscribe(onEvent: (e: EngineEvent) => void, deploymentId?: string): () => void {
    let es: EventSource | null = null;
    let closed = false;
    (async () => {
      const t = tokenGetter ? await tokenGetter().catch(() => null) : null;
      if (closed) return;
      const q = new URLSearchParams();
      if (deploymentId) q.set("deploymentId", deploymentId);
      if (t) q.set("token", t);
      es = new EventSource(`${API_URL}/events/stream${q.size ? `?${q}` : ""}`);
      const handler = (m: MessageEvent) => {
        try {
          onEvent(JSON.parse(m.data));
        } catch {}
      };
      for (const ty of ["status", "tick", "trigger_met", "trigger_fired", "intent", "rejected", "fill", "notify", "warning", "error"])
        es.addEventListener(ty, handler as EventListener);
    })();
    return () => {
      closed = true;
      es?.close();
    };
  },
};

/** Account-wide limits over every live run (all optional; off until set). */
export interface AccountLimitsInput {
  dailyLossUsd?: number | null;
  dailyLossPct?: number | null;
  totalLossUsd?: number | null;
  totalLossPct?: number | null;
  maxTradeUsd?: number | null;
  maxLeverage?: number | null;
  streak?: { losses: number; pauseMinutes: number } | null;
  onBreach?: "block" | "close";
}
export interface LimitsUsage {
  limits: (Required<AccountLimitsInput> & { setAt: number }) | null;
  todayPnlUsd: number;
  sinceSetPnlUsd: number;
  moneyUsd: number;
  losingStreak: number;
  pausedUntil: number | null;
  breached: string | null;
}
