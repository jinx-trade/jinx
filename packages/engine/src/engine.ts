import { randomUUID } from "node:crypto";
import { exprRefs, initialState, instrumentKey, RiskCaps, validateStrategy, type Expr, type Instrument, type SignalSnapshot, type Strategy } from "@jinx/strategy";
import type { MarketData, SignalProvider, TokenFactsProvider } from "@jinx/venues";
import type {
  CreateDeploymentInput,
  DeploymentRecord,
  DeploymentSnapshot,
  DeploymentStatus,
  Engine,
  EngineEvent,
  EngineEventType,
  Fill,
  ExitsPatch,
  Position,
} from "./types.ts";
import type { DeploymentRuntime, Store } from "./store.ts";
import { errMsg, PaperExecutor, type Executor } from "./executor.ts";
import { resolveFees, type FeeOverrides } from "./fees.ts";
import { marginOf, unrealizedOf } from "./positions.ts";
import { fmtUsd, runExitsOnly, runTick, Session, type TickDeps } from "./tick.ts";

export type Clock = (() => number) | { now(): number };

export interface Logger {
  debug?(msg: string, data?: unknown): void;
  info?(msg: string, data?: unknown): void;
  warn?(msg: string, data?: unknown): void;
  error?(msg: string, data?: unknown): void;
}

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** Default instruments used to price quote assets for risk checks. */
export const DEFAULT_USD_PRICE_INSTRUMENTS: Record<string, Instrument> = {
  SOL: { kind: "perp", venue: "phoenix", symbol: "SOL", assetClass: "crypto" },
  USDC: { kind: "token", chain: "solana", mint: USDC_MINT, symbol: "USDC", quote: "USDC", route: "auto", assetClass: "crypto" },
};

export interface EngineOptions {
  store: Store;
  marketData: MarketData;
  signalProviders: SignalProvider[];
  tokenFacts?: TokenFactsProvider;
  /** ms since epoch. Default `Date.now`. */
  clock?: Clock;
  fees?: FeeOverrides;
  logger?: Logger;
  /** Order executor. Default: PaperExecutor over `marketData` with `fees`. */
  executor?: Executor;
  /**
   * Simulate perp funding payments (via `MarketData.getFundingRate`, if implemented)
   * and liquidations at an estimated liquidation price. Default: true when the
   * executor is a paper executor, false for live executors (the venue does both).
   */
  perpRealism?: boolean;
  /** Paper slippage model overrides, bps from mid per instrument kind. */
  slippageBps?: Partial<Record<Instrument["kind"], number>>;
  /** Per signal fetch. Default 10 s. */
  signalTimeoutMs?: number;
  /** Per quote. Default 10 s. */
  quoteTimeoutMs?: number;
  /** Default tick interval for new deployments. Default 30 s. */
  defaultIntervalSec?: number;
  /** How often the scheduler looks for due deployments. Default 1000 ms. */
  schedulerResolutionMs?: number;
  usdPriceInstruments?: Record<string, Instrument>;
  /** Same warning (per deployment + key) at most this often. Default 15 min. */
  warningIntervalMs?: number;
  /** `tick` events at most this often per deployment. Default 60 s. */
  tickEventIntervalMs?: number;
  /** Equity curve sampling (always sampled on fills). Default 5 min. */
  equitySampleIntervalMs?: number;
  newId?: () => string;
  /**
   * Asked before every live open (and liquidity or options order): a reason to hold it, e.g. the
   * owner's account limits, or null. Held orders wait and try again like any other refusal.
   */
  accountGuard?: (o: { deploymentId: string; usd: number | null; leverage: number }) => Promise<string | null>;
}

/** The engine plus a few extras used by tooling and tests. */
export interface EngineRuntime extends Engine {
  readonly store: Store;
  readonly executor: Executor;
}

export function createEngine(opts: EngineOptions): EngineRuntime {
  const { store, marketData } = opts;
  const clockFn = opts.clock ?? Date.now;
  const now = () => (typeof clockFn === "function" ? clockFn() : clockFn.now());
  const log = opts.logger ?? {};
  const newId = opts.newId ?? randomUUID;
  const executor = opts.executor ?? new PaperExecutor({ marketData, fees: opts.fees, slippageBps: opts.slippageBps, quoteTimeoutMs: opts.quoteTimeoutMs });

  const providers = new Map<string, SignalProvider>();
  for (const p of opts.signalProviders) for (const k of p.kinds) if (!providers.has(k)) providers.set(k, p);

  const lastEmit = new Map<string, number>();
  const deps: TickDeps = {
    marketData,
    providers,
    tokenFacts: opts.tokenFacts,
    accountGuard: opts.accountGuard,
    executor,
    fees: resolveFees(opts.fees),
    perpRealism: opts.perpRealism ?? executor.mode === "paper",
    signalTimeoutMs: opts.signalTimeoutMs ?? 10_000,
    quoteTimeoutMs: opts.quoteTimeoutMs ?? 10_000,
    usdPriceInstruments: opts.usdPriceInstruments ?? DEFAULT_USD_PRICE_INSTRUMENTS,
    newId,
    allow(key, t, gap) {
      const last = lastEmit.get(key);
      if (last != null && t - last < gap && t >= last) return false;
      lastEmit.set(key, t);
      return true;
    },
    hasIntentKey: (id, key) => store.hasIntentKey(id, key),
    warningIntervalMs: opts.warningIntervalMs ?? 15 * 60_000,
    tickEventIntervalMs: opts.tickEventIntervalMs ?? 60_000,
    equitySampleIntervalMs: opts.equitySampleIntervalMs ?? 5 * 60_000,
  };

  /* ---- event bus ---- */
  const listeners = new Set<(e: EngineEvent) => void>();
  const publish = (events: EngineEvent[]) => {
    for (const e of events) {
      for (const l of listeners) {
        try {
          l(e);
        } catch (err) {
          log.error?.("event listener threw", err);
        }
      }
      if (e.type === "error") log.error?.(e.message, e.data);
      else if (e.type === "warning") log.warn?.(e.message, e.data);
      else log.debug?.(e.message, e.data);
    }
  };
  const event = (deploymentId: string, type: EngineEventType, message: string, data?: Record<string, unknown>, ts = now()): EngineEvent => ({
    id: newId(),
    deploymentId,
    ts,
    type,
    message,
    ...(data ? { data } : {}),
  });

  /* ---- per-deployment serialization ---- */
  const locks = new Map<string, Promise<unknown>>();
  function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    locks.set(id, tail);
    void tail.then(() => {
      if (locks.get(id) === tail) locks.delete(id);
    });
    return run;
  }

  async function load(id: string) {
    const d = await store.getDeployment(id);
    if (!d) throw new Error(`unknown deployment ${id}`);
    const rt = (await store.getRuntime(id)) ?? initialRuntime(d, d.createdAt);
    return { d, rt };
  }

  /**
   * Money put in: the peak needed at once, in positions plus what earlier trades lost, so a run that
   * re-enters after losses can't show more than −100%. Runs from before it was tracked estimate it from
   * their entry fills (cost ÷ the strategy's leverage), largest single position.
   */
  async function investedOf(d: DeploymentRecord, rt: DeploymentRuntime, positions: Position[]): Promise<number | null> {
    const open = marginOf(positions);
    // With nothing open: everything lost so far, fees included, was money put in too.
    const lost = open > 0 ? 0 : Math.max(0, -rt.realizedPnlUsd);
    if (rt.peakInUseUsd != null) return Math.max(rt.peakInUseUsd, open, lost) || null;
    const levs = d.strategy.actions.filter((a) => a.type === "open").map((a) => (a as { leverage?: number }).leverage ?? 1);
    const lev = levs.length && levs.every((l) => l === levs[0]) ? Math.max(1, levs[0]!) : 1;
    const cost = new Map<string, number>();
    for (const f of await store.listFills(d.id)) if (f.reason === "entry") cost.set(f.positionId, (cost.get(f.positionId) ?? 0) + (f.qty * f.price) / lev);
    return Math.max(open, lost, ...cost.values(), 0) || null;
  }

  /**
   * Why a run is finished, or null while it can still do something. Finished means: nothing open, and
   * every action that opens positions has used its one go (no re-entry) or its rules have used all their
   * fires. Copy trading, alerts-only runs and anything that may still open are never finished.
   */
  /**
   * Why a run has nothing left to do, or null. Its trades are closed and every rule that opens one
   * is spent: fired as often as it may, or tied to a game that's over.
   */
  function finishedReason(
    strategy: DeploymentRecord["strategy"],
    ev: { triggers: Record<string, { fires: number }>; actions: Record<string, { fires: number }> },
    openCount: number,
    snapshots: Record<string, SignalSnapshot>,
    now: number,
  ): { why: string; untraded: string } | null {
    if (openCount > 0) return null;
    const openers = strategy.actions.filter((a) => a.type === "open" || a.type === "copy");
    if (!openers.length || openers.some((a) => a.type === "copy")) return null;
    // A game pinned by opponent or date is over: full time read at least three hours after kick-off
    // (so a rule on the result has had its turn), or its date is days past. A team's "next game"
    // rolls on to the next one, so it never ends a run.
    const gameOver = (sigId: string) => {
      const sig = strategy.signals.find((x) => x.id === sigId);
      if (sig?.kind !== "match" || !(sig.params.opponent || sig.params.date)) return false;
      const f = snapshots[sigId]?.fields;
      if (f?.finished === true && typeof f.minutes_to_kickoff === "number" && f.minutes_to_kickoff <= -180) return true;
      return !!sig.params.date && Date.parse(`${sig.params.date}T00:00:00Z`) + 3 * 86_400_000 < now;
    };
    // A rule needs the game when it's a condition on it, or "and" with one; an "or" or "not" could still pass without it.
    const needsOverGame = (e: Expr): boolean =>
      e.op === "and" ? e.args.some(needsOverGame) : e.op === "or" || e.op === "not" ? false : exprRefs(e).some((r) => gameOver(r.ref.split(".")[0]!));
    let byGame = false;
    const spent = (a: (typeof openers)[number]) => {
      const fired = (ev.actions[a.id]?.fires ?? 0) > 0;
      if ("reentry" in a && a.reentry === "never" && fired) return true;
      return a.on.every((tid) => {
        const t = strategy.triggers.find((x) => x.id === tid);
        if (t?.maxFires != null && (ev.triggers[tid]?.fires ?? 0) >= t.maxFires) return true;
        if (t && needsOverGame(t.when)) return (byGame = true);
        return false;
      });
    };
    if (!openers.every(spent)) return null;
    return byGame
      ? { why: "Finished: the match is over and none of its rules can open another trade, so the run has stopped.", untraded: "Finished without trading: the match is over and what it waited for didn’t happen, so the run has stopped." }
      : { why: "Finished: its trades are closed and none of its rules can open another, so the run has stopped.", untraded: "Finished without trading: its order didn’t go through (see above) and none of its rules can try again, so the run has stopped." };
  }

  async function doTick(id: string, t: number): Promise<void> {
    const { d, rt } = await load(id);
    if (d.status !== "running") return;
    const s = new Session(d, rt, await store.listPositions(id), deps, t);
    try {
      await runTick(s);
    } catch (e) {
      // Nothing from a failed tick is committed (paper fills have no side effects); record the error.
      const ev = event(id, "error", `Tick failed: ${errMsg(e)}`, undefined, t);
      await store.commit({ deploymentId: id, events: [ev] });
      publish([ev]);
      throw e;
    }
    await store.commit(s.toBatch());
    publish(s.events);
    // A run with nothing left to do (its trades are closed and no rule can open another) finishes,
    // instead of showing "running" forever.
    const done = finishedReason(d.strategy, s.rt.evalState, s.open().length, s.rt.lastSnapshots, t);
    if (done) {
      const traded = (await store.listFills(id)).length > 0;
      const why = traded ? done.why : done.untraded;
      const next: DeploymentRecord = { ...d, status: "stopped", updatedAt: t };
      const ev = event(id, "status", why, { from: "running", to: "stopped", finished: true }, t);
      await store.commit({ deploymentId: id, deployment: next, events: [ev] });
      publish([ev]);
    }
  }

  async function setStatus(id: string, to: DeploymentStatus, allowedFrom: DeploymentStatus[]) {
    return withLock(id, async () => {
      const d = await store.getDeployment(id);
      if (!d) throw new Error(`unknown deployment ${id}`);
      if (d.status === to) return;
      if (!allowedFrom.includes(d.status)) throw new Error(`cannot go from ${d.status} to ${to}`);
      const t = now();
      const next: DeploymentRecord = { ...d, status: to, updatedAt: t };
      const ev = event(id, "status", `Deployment ${to}`, { from: d.status, to }, t);
      await store.commit({ deploymentId: id, deployment: next, events: [ev] });
      publish([ev]);
    });
  }

  /* ---- scheduler ---- */
  let timer: ReturnType<typeof setInterval> | null = null;
  let scanning: Promise<void> | null = null;
  const inFlight = new Map<string, Promise<void>>();
  const lastRun = new Map<string, number>();

  async function scan(): Promise<void> {
    let list: DeploymentRecord[];
    try {
      list = await store.listDeployments();
    } catch (e) {
      log.error?.("scheduler: listDeployments failed", e);
      return;
    }
    const t = now();
    for (const d of list) {
      if (d.status !== "running" || inFlight.has(d.id)) continue;
      let last = lastRun.get(d.id);
      if (last == null) {
        last = (await store.getRuntime(d.id))?.lastTickAt ?? -Infinity;
        lastRun.set(d.id, last);
      }
      if (t - last < d.intervalSec * 1000) continue;
      lastRun.set(d.id, t);
      const p = withLock(d.id, () => doTick(d.id, t))
        .catch((e) => log.error?.(`tick ${d.id} failed`, e))
        .finally(() => inFlight.delete(d.id));
      inFlight.set(d.id, p);
    }
  }

  const engine: EngineRuntime = {
    store,
    executor,

    async createDeployment(input: CreateDeploymentInput): Promise<DeploymentRecord> {
      const v = validateStrategy(input.strategy);
      if (!v.ok) throw new Error(`invalid strategy: ${v.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`);
      // An engine runs one kind of money: its executor decides. Paper engines never take live deployments.
      const mode = input.mode ?? executor.mode;
      if (mode !== executor.mode) throw new Error(`this engine runs ${executor.mode} deployments, not ${mode}`);
      if (!(input.allocationUsd > 0) || !Number.isFinite(input.allocationUsd)) throw new Error("allocationUsd must be a positive number");
      const caps = RiskCaps.parse(input.caps ?? {});
      const t = now();
      const d: DeploymentRecord = {
        id: newId(),
        strategy: v.strategy,
        mode,
        allocationUsd: input.allocationUsd,
        caps,
        status: "running",
        intervalSec: input.intervalSec ?? opts.defaultIntervalSec ?? 30,
        createdAt: t,
        updatedAt: t,
        ...(input.alertsOnly ? { alertsOnly: true } : {}),
      };
      const how = d.alertsOnly ? "in alerts-only mode: it will message you instead of trading" : `${mode === "live" ? "with real money" : "as practice"}, ${fmtUsd(d.allocationUsd)}`;
      const ev = event(d.id, "status", `Started “${d.strategy.name}” ${how}`, { to: "running" }, t);
      await store.commit({
        deploymentId: d.id,
        deployment: d,
        runtime: { ...initialRuntime(d, t), lastEquitySampleAt: t },
        events: [ev],
        equitySample: [t, d.allocationUsd],
      });
      publish([ev]);
      return d;
    },

    listDeployments: () => store.listDeployments(),

    async getSnapshot(id: string): Promise<DeploymentSnapshot | null> {
      const d = await store.getDeployment(id);
      if (!d) return null;
      const rt = (await store.getRuntime(id)) ?? initialRuntime(d, d.createdAt);
      const positions = await store.listPositions(id);
      const unrealized = unrealizedOf(positions);
      const equity = rt.cashUsd + marginOf(positions) + unrealized;
      return {
        deployment: d,
        equityUsd: equity,
        cashUsd: rt.cashUsd,
        realizedPnlUsd: rt.realizedPnlUsd,
        unrealizedPnlUsd: unrealized,
        returnPct: ((equity - d.allocationUsd) / d.allocationUsd) * 100,
        positions,
        triggers: rt.triggers,
        signalValues: rt.signalValues,
        lastTickAt: rt.lastTickAt,
        equityCurve: await store.listEquity(id),
        feesUsd: rt.feesUsd,
        builderFeesUsd: rt.builderFeesUsd,
        fundingUsd: rt.fundingUsd ?? 0,
        investedUsd: await investedOf(d, rt, positions),
        pending: Object.entries(rt.pending ?? {})
          .map(([key, p]) => ({ key, at: p.at, expiresAt: p.expiresAt, text: p.text, approved: !!p.approved }))
          .sort((a, b) => a.at - b.at),
      };
    },

    getEvents: (id, o) => store.listEvents(id, { limit: 200, ...o }),
    getFills: (id): Promise<Fill[]> => store.listFills(id),

    pause: (id) => setStatus(id, "paused", ["running"]),
    resume: (id) => setStatus(id, "running", ["paused"]),
    stop: (id) => setStatus(id, "stopped", ["running", "paused"]),

    kill(id: string): Promise<void> {
      return withLock(id, async () => {
        const { d, rt } = await load(id);
        if (d.status === "killed") return;
        const t = now();
        const s = new Session(d, rt, await store.listPositions(id), deps, t);
        for (const p of s.open()) await s.closePosition(p, 1, "kill", `${p.id}:kill`);
        const next: DeploymentRecord = { ...d, status: "killed", updatedAt: t };
        s.emit("status", `Kill switch: closed all positions, deployment killed`, { from: d.status, to: "killed", remaining: s.positions.size });
        await store.commit(s.toBatch({ deployment: next }));
        publish(s.events);
      });
    },

    async decide(id: string, key: string, approve: boolean): Promise<boolean> {
      const r = await withLock(id, async () => {
        const { d, rt } = await load(id);
        const p = rt.pending?.[key];
        if (!p || p.approved) return null;
        const s = new Session(d, rt, await store.listPositions(id), deps, now());
        if (!approve || d.status !== "running") {
          delete rt.pending![key];
          s.emit("notify", `You skipped: ${p.text}`, { approval: key, decided: "no" });
        } else {
          p.approved = true;
          s.emit("notify", `You said yes: ${p.text}`, { approval: key, decided: "yes" });
        }
        await store.commit(s.toBatch());
        publish(s.events);
        return { buy: approve && d.status === "running" };
      });
      // Yes: buy now, not at the next scheduled check.
      if (r?.buy) {
        const t = now();
        await withLock(id, async () => {
          lastRun.set(id, t);
          await doTick(id, t);
        });
      }
      return r != null;
    },

    tick(id: string, at?: number): Promise<void> {
      const t = at ?? now();
      return withLock(id, async () => {
        lastRun.set(id, t);
        await doTick(id, t);
      });
    },

    start(): void {
      if (timer) return;
      const run = () => {
        if (scanning) return;
        scanning = scan().finally(() => (scanning = null));
      };
      timer = setInterval(run, opts.schedulerResolutionMs ?? 1_000);
      run();
    },

    async shutdown(): Promise<void> {
      if (timer) clearInterval(timer);
      timer = null;
      if (scanning) await scanning;
      await Promise.allSettled([...inFlight.values(), ...locks.values()]);
    },

    subscribe(listener: (e: EngineEvent) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    checkExits(id: string, prices?: Record<string, number>): Promise<void> {
      return withLock(id, async () => {
        const { d, rt } = await load(id);
        if (d.status !== "running" && d.status !== "paused") return;
        const t = now();
        // Fresh prices from a stream, when given: no quote round trip for the instruments they cover.
        const md = deps.marketData;
        const marketData: MarketData = prices
          ? {
              ...md,
              getQuote: async (i, r) => {
                const k = instrumentKey(i);
                return prices[k] != null ? { instrumentKey: k, price: prices[k]!, ts: t, source: "stream" } : md.getQuote(i, r);
              },
              getQuotes: undefined,
              getFundingRate: md.getFundingRate?.bind(md),
              getMaxLeverage: md.getMaxLeverage?.bind(md),
            }
          : md;
        const s = new Session(d, rt, await store.listPositions(id), { ...deps, marketData }, t);
        try {
          await runExitsOnly(s);
        } catch (e) {
          const ev = event(id, "error", `Exit check failed: ${errMsg(e)}`, undefined, t);
          await store.commit({ deploymentId: id, events: [ev] });
          publish([ev]);
          return;
        }
        await store.commit(s.toBatch());
        publish(s.events);
      });
    },

    writeOff(id: string, positionId: string): Promise<boolean> {
      return withLock(id, async () => {
        const { d, rt } = await load(id);
        const t = now();
        const s = new Session(d, rt, await store.listPositions(id), deps, t);
        const p = s.positions.get(positionId);
        if (!p) throw new Error("that position is no longer open");
        s.bookWriteOff(p);
        await store.commit(s.toBatch());
        publish(s.events);
        return true;
      });
    },

    closePosition(id: string, positionId: string, fraction: number): Promise<boolean> {
      return withLock(id, async () => {
        const { d, rt } = await load(id);
        if (d.status === "killed" || d.status === "stopped") throw new Error(`this run is ${d.status}`);
        const t = now();
        const s = new Session(d, rt, await store.listPositions(id), deps, t);
        const p = s.positions.get(positionId);
        if (!p) throw new Error("that position is no longer open");
        const f = Math.min(1, Math.max(0.01, fraction));
        const ok = await s.closePosition(p, f, "manual", `${p.id}:manual:${t}`);
        s.emit("notify", ok ? `You sold ${f >= 1 ? "all" : `${Math.round(f * 100)}%`} of ${p.instrumentKey.split(":").pop()}` : `Sell of ${p.instrumentKey.split(":").pop()} didn’t fill`, { positionId, fraction: f, by: "owner" });
        await store.commit(s.toBatch());
        publish(s.events);
        return ok;
      });
    },

    rearmTrigger(id: string, triggerId: string, note: string): Promise<void> {
      return withLock(id, async () => {
        const { d, rt } = await load(id);
        if (d.status !== "running") throw new Error(`this run is ${d.status}`);
        if ((await store.listPositions(id)).length) throw new Error("this run holds positions; nothing to re-arm");
        const t = rt.evalState.triggers[triggerId];
        if (!t) throw new Error(`no rule ${triggerId}`);
        t.armed = true;
        t.lastFiredAt = null;
        const s = new Session(d, rt, [], deps, now());
        s.emit("notify", note, { rearmed: triggerId, by: "jinx" });
        await store.commit(s.toBatch());
        publish(s.events);
      });
    },

    setExits(id: string, patch: ExitsPatch, positionIds?: string[]): Promise<number> {
      return withLock(id, async () => {
        const { d, rt } = await load(id);
        const t = now();
        const s = new Session(d, rt, await store.listPositions(id), deps, t);
        let n = 0;
        for (const p of s.open()) {
          if (positionIds && !positionIds.includes(p.id)) continue;
          const next: Record<string, unknown> = { ...p.exits };
          for (const [k, v] of Object.entries(patch)) {
            if (v === undefined) continue;
            if (v === null) delete next[k];
            else next[k] = v;
          }
          p.exits = next as Position["exits"];
          // A new trailing stop starts trailing from here.
          if (patch.trailingStopPct) p.peakPrice = p.markPrice;
          s.markTouched(p);
          n++;
        }
        if (n) s.emit("notify", `Exits changed on ${n} open position${n === 1 ? "" : "s"}`, { patch, by: "owner" });
        await store.commit(s.toBatch());
        publish(s.events);
        return n;
      });
    },

    updateStrategy(id: string, strategy: Strategy): Promise<void> {
      return withLock(id, async () => {
        const { d, rt } = await load(id);
        if (d.status === "killed" || d.status === "stopped") throw new Error(`this run is ${d.status}`);
        const t = now();
        // Keep the memory of triggers and actions that still exist (fired once, cooldowns, crossings).
        const fresh = initialState(strategy);
        for (const k of Object.keys(fresh.triggers)) if (rt.evalState.triggers[k]) fresh.triggers[k] = rt.evalState.triggers[k]!;
        for (const k of Object.keys(fresh.actions)) if (rt.evalState.actions[k]) fresh.actions[k] = rt.evalState.actions[k]!;
        fresh.prev = rt.evalState.prev;
        const nextRt: DeploymentRuntime = { ...rt, evalState: fresh };
        const next: DeploymentRecord = { ...d, strategy, updatedAt: t };
        const ev = event(id, "notify", "Rules updated", { by: "owner" }, t);
        await store.commit({ deploymentId: id, deployment: next, runtime: nextRt, events: [ev] });
        publish([ev]);
      });
    },

    reconcilePosition(id: string, positionId: string, heldQty: number): Promise<number> {
      return withLock(id, async () => {
        const { d, rt } = await load(id);
        const t = now();
        const s = new Session(d, rt, await store.listPositions(id), deps, t);
        const p = s.positions.get(positionId);
        if (!p || heldQty >= p.qty * 0.98) return 0;
        const gone = p.qty - Math.max(0, heldQty);
        const name = p.instrumentKey.split(":").pop();
        s.bookOutside(p, gone);
        s.emit(
          "warning",
          heldQty <= p.qty * 0.02
            ? `${name} is no longer in your wallet (sold or moved outside Jinx), so this position is closed`
            : `Part of your ${name} left your wallet outside Jinx; this position now holds what’s there`,
          { positionId, heldQty, by: "wallet" }
        );
        await store.commit(s.toBatch());
        publish(s.events);
        return gone;
      });
    },

    note(id: string, type: "warning" | "error" | "notify", message: string, data?: Record<string, unknown>): Promise<void> {
      return withLock(id, async () => {
        if (!(await store.getDeployment(id))) throw new Error(`unknown deployment ${id}`);
        const ev = event(id, type, message, data);
        await store.commit({ deploymentId: id, events: [ev] });
        publish([ev]);
      });
    },
  };
  return engine;
}

function initialRuntime(d: DeploymentRecord, t: number): DeploymentRuntime {
  return {
    evalState: initialState(d.strategy),
    cashUsd: d.allocationUsd,
    realizedPnlUsd: 0,
    feesUsd: 0,
    builderFeesUsd: 0,
    day: new Date(t).toISOString().slice(0, 10),
    dayStartEquityUsd: d.allocationUsd,
    realizedTodayUsd: 0,
    lastTickAt: null,
    triggers: [],
    signalValues: {},
    lastSnapshots: {},
    lastEquitySampleAt: null,
  };
}
