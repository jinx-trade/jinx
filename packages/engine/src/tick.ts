import {
  checkIntents,
  effectiveRisk,
  evaluate,
  exprRefs,
  instrumentKey,
  instrumentLabel,
  resolveSize,
  type Instrument,
  type Intent,
  type OpenIntent,
  type CloseIntent,
  type Signal,
  type SignalSnapshot,
  type TokenFacts,
  type TriggerResult,
} from "@jinx/strategy";
import type { MarketData, Quote, SignalProvider, TokenFactsProvider } from "@jinx/venues";
import type { DeploymentRecord, EngineEvent, EngineEventType, Fill, FillReason, Position } from "./types.ts";
import type { CopyState, DeploymentRuntime, StoreBatch } from "./store.ts";
import { errMsg, withTimeout, type Executor } from "./executor.ts";
import { dipRung, dirOf, exitReason, exposureOf, groupExitReason, groupUnitValue, ladderRung, marginOf, markPosition, unrealizedOf } from "./positions.ts";
import { computeFee, type FeeSchedule } from "./fees.ts";
import { type Evidence, exitsUseMcap, inTradingHours, tokenFilterMiss, type Exits, type Level, type ScreenerFilters } from "@jinx/strategy";
import { DEFAULT_MAINTENANCE_MARGIN, fundingPayment, HOUR_MS, liquidationCrossed, liquidationPrice, maintenanceMarginRate, needsLiquidationPrice } from "./perps.ts";

/** Everything a tick needs from the outside world. Injected; the tick itself does no I/O. */
export interface TickDeps {
  marketData: MarketData;
  /** Provider per signal kind. `position` signals are produced by the engine. */
  providers: ReadonlyMap<string, SignalProvider>;
  tokenFacts?: TokenFactsProvider;
  executor: Executor;
  /** Fee schedule, for fills the engine books itself (paper liquidations). */
  fees: FeeSchedule;
  /** Simulate perp funding payments and liquidations (paper). */
  perpRealism: boolean;
  signalTimeoutMs: number;
  quoteTimeoutMs: number;
  /** Quote assets priced for risk checks (native sizing), e.g. { SOL: <SOL perp>, USDC: <USDC token> }. */
  usdPriceInstruments: Record<string, Instrument>;
  newId(): string;
  /** Rate limiter for noisy events: true if an event with this key may be emitted now. */
  allow(key: string, now: number, minGapMs: number): boolean;
  hasIntentKey(deploymentId: string, key: string): Promise<boolean>;
  warningIntervalMs: number;
  tickEventIntervalMs: number;
  equitySampleIntervalMs: number;
  /** Account-wide limits, asked before every live open. */
  accountGuard?: (o: { deploymentId: string; usd: number | null; leverage: number }) => Promise<string | null>;
}

/** The owner's account limits, for a live order about to go out: why to hold it, or null. */
async function accountHold(s: Session, usd: number | null, leverage: number): Promise<string | null> {
  if (s.deployment.mode !== "live" || !s.deps.accountGuard) return null;
  return s.deps.accountGuard({ deploymentId: s.deployment.id, usd, leverage }).catch(() => null);
}

const DAY = (now: number) => new Date(now).toISOString().slice(0, 10);

/**
 * Mutable working copy of one deployment for the duration of a tick or a
 * control action. Nothing is persisted until `toBatch()` is committed.
 */
export class Session {
  readonly positions: Map<string, Position>;
  private readonly deleted = new Set<string>();
  private readonly touched = new Set<string>();
  readonly fills: Fill[] = [];
  readonly events: EngineEvent[] = [];
  readonly intentKeys: { key: string; ts: number }[] = [];
  private forceSample = false;
  deployment: DeploymentRecord;
  rt: DeploymentRuntime;
  readonly deps: TickDeps;
  readonly now: number;

  constructor(deployment: DeploymentRecord, rt: DeploymentRuntime, positions: Position[], deps: TickDeps, now: number) {
    this.deployment = deployment;
    this.rt = rt;
    this.deps = deps;
    this.now = now;
    this.positions = new Map(positions.map((p) => [p.id, p]));
  }

  get id() {
    return this.deployment.id;
  }
  open(): Position[] {
    return [...this.positions.values()];
  }
  equity(): number {
    const ps = this.open();
    return this.rt.cashUsd + marginOf(ps) + unrealizedOf(ps);
  }

  emit(type: EngineEventType, message: string, data?: Record<string, unknown>, rate?: { key: string; gapMs: number }): void {
    if (rate && !this.deps.allow(`${this.id}:${rate.key}`, this.now, rate.gapMs)) return;
    this.events.push({ id: this.deps.newId(), deploymentId: this.id, ts: this.now, type, message, ...(data ? { data } : {}) });
  }
  warn(key: string, message: string, data?: Record<string, unknown>) {
    this.emit("warning", message, data, { key: `warn:${key}`, gapMs: this.deps.warningIntervalMs });
  }

  private upsert(p: Position) {
    this.positions.set(p.id, p);
    this.touched.add(p.id);
  }
  private remove(p: Position) {
    this.positions.delete(p.id);
    this.touched.delete(p.id);
    this.deleted.add(p.id);
  }
  markTouched(p: Position) {
    this.touched.add(p.id);
  }

  /** Close `fraction` of a position at market. Exits are never blocked by slippage limits. */
  async closePosition(p: Position, fraction: number, reason: FillReason, clientId: string, intentKey?: string): Promise<boolean> {
    const qty = fraction >= 1 ? p.qty : p.qty * fraction;
    let res;
    try {
      res = await this.deps.executor.execute(
        {
          clientId,
          instrument: p.instrument,
          instrumentKey: p.instrumentKey,
          side: p.side === "long" ? "sell" : "buy",
          phase: "close",
          qty,
          fallbackPrice: p.markPrice,
          deploymentId: this.deployment.id,
          position: { entryPrice: p.entryPrice, leverage: p.leverage, side: p.side, sizeUsd: p.sizeUsd, ...(p.venueId ? { venueId: p.venueId } : {}) },
        },
        this.now
      );
    } catch (e) {
      res = { status: "rejected" as const, reason: errMsg(e) };
    }
    if (res.status !== "filled") {
      this.emit("error", `Could not close ${instrumentLabel(p.instrument)} (${reason}): ${res.reason}`, { positionId: p.id, reason });
      return false;
    }
    this.bookClose(p, res, reason, fraction >= 1, intentKey);
    return true;
  }

  /** Book a resolved prediction position at its payout (1 or 0) with no order and no fee. */
  bookSettlement(p: Position, payout: number): Fill {
    return this.bookClose(p, { qty: p.qty, price: payout, markPrice: payout, feeUsd: 0, builderFeeUsd: 0 }, "resolved", true, undefined, payout > 0 ? "Won, paid out: " : "Lost, the market resolved against it: ");
  }

  /** Book the whole position closed at $0 with no order: the owner wrote it off (no buyers left). */
  bookWriteOff(p: Position): Fill {
    return this.bookClose(p, { qty: p.qty, price: 0, markPrice: 0, feeUsd: 0, builderFeeUsd: 0 }, "write_off", true, undefined, "Written off at $0 (no buyers left, the tokens stay in your wallet): ");
  }

  /** Book `qty` out of a position at its mark with no order (it left the wallet outside Jinx). */
  bookOutside(p: Position, qty: number): Fill {
    const q = Math.min(p.qty, qty);
    return this.bookClose(p, { qty: q, price: p.markPrice, markPrice: p.markPrice, feeUsd: 0, builderFeeUsd: 0 }, "outside", q >= p.qty * (1 - 1e-9), undefined, "Outside Jinx: ");
  }

  /**
   * Paper liquidation: close the whole position at its liquidation price (not at
   * market), paying the venue taker fee (no builder fee on liquidations).
   */
  liquidate(p: Position): Fill {
    const liq = p.liquidationPrice!;
    const mark = p.markPrice;
    const fee = computeFee(this.deps.fees, p.instrument, "close", p.qty * liq, p.qty);
    const fill = this.bookClose(p, { qty: p.qty, price: liq, markPrice: mark, feeUsd: fee.feeUsd - fee.builderFeeUsd, builderFeeUsd: 0 }, "liquidation", true, undefined, "Liquidated: ");
    this.emit(
      "warning",
      `${instrumentLabel(p.instrument)} ${p.leverage}× ${p.side} liquidated: mark ${fmtPx(mark)} crossed the liquidation price ${fmtPx(liq)} (entry ${fmtPx(p.entryPrice)}). Closed at ${fmtPx(liq)}, P&L ${fmtUsd(fill.realizedPnlUsd ?? 0)}`,
      { liquidation: { positionId: p.id, instrumentKey: p.instrumentKey, side: p.side, leverage: p.leverage, entryPrice: p.entryPrice, liquidationPrice: liq, markPrice: mark }, fill }
    );
    return fill;
  }

  /** Book a closing fill: cash, realized P&L, the fill and its event, then shrink or remove the position. */
  private bookClose(
    p: Position,
    res: { qty: number; price: number; markPrice: number; feeUsd: number; builderFeeUsd: number },
    reason: FillReason,
    full: boolean,
    intentKey?: string,
    prefix = ""
  ): Fill {
    const share = Math.min(1, res.qty / p.qty);
    const gross = res.qty * (res.price - p.entryPrice) * dirOf(p);
    const released = p.sizeUsd * share;
    const net = gross - res.feeUsd;
    // Funding was booked as it accrued; the closed part's share is only reported on the fill.
    const funding = p.fundingPaidUsd != null ? p.fundingPaidUsd * share : null;
    this.rt.cashUsd += released + net;
    this.addRealized(net, res.feeUsd, res.builderFeeUsd);
    const fill: Fill = {
      id: this.deps.newId(),
      deploymentId: this.id,
      positionId: p.id,
      ...(intentKey ? { intentKey } : {}),
      instrumentKey: p.instrumentKey,
      side: p.side === "long" ? "sell" : "buy",
      qty: res.qty,
      price: res.price,
      feeUsd: res.feeUsd,
      realizedPnlUsd: net,
      reason,
      ts: this.now,
      ...(funding != null ? { fundingUsd: funding } : {}),
      ...(res.builderFeeUsd > 0 ? { builderFeeUsd: res.builderFeeUsd } : {}),
    };
    this.fills.push(fill);
    this.forceSample = true;
    const fundingNote = funding != null && Math.abs(funding) >= 0.005 ? `, funding ${fmtUsd(-funding)} (booked while open)` : "";
    this.emit(
      "fill",
      `${prefix}${fill.side === "buy" ? "Bought" : "Sold"} ${qtyFor(p.instrument, res.qty)} ${instrumentLabel(p.instrument)} at ${pxFor(p.instrument, res.price)} (${reason.replace("_", " ")}), P&L ${fmtUsd(net)}${fundingNote}`,
      // What was sold and what it had cost, so the sale can be told on its own (the position may be gone).
      { fill, instrument: p.instrument, entryPrice: p.entryPrice, leverage: p.leverage, closesAll: full || p.qty - res.qty <= p.qty * 1e-9 }
    );
    if (full || p.qty - res.qty <= p.qty * 1e-9) {
      this.remove(p);
    } else {
      p.qty -= res.qty;
      p.sizeUsd -= released;
      if (p.fundingPaidUsd != null && funding != null) p.fundingPaidUsd -= funding;
      markPosition(p, res.markPrice, this.now);
      this.upsert(p);
    }
    return fill;
  }

  /** Book an opening fill as a new position. */
  bookOpen(args: {
    instrument: Instrument;
    side: "long" | "short";
    leverage: number;
    actionId: string;
    intentKey: string;
    exits: Position["exits"];
    res: { qty: number; price: number; markPrice: number; feeUsd: number; builderFeeUsd: number; venueId?: string };
    group?: Position["group"];
    /** Perps: venue max leverage, for the liquidation estimate (null/undefined → default maintenance). */
    maxLeverage?: number | null;
    message?: string;
  }): Position {
    const { res } = args;
    const key = instrumentKey(args.instrument);
    const sizeUsd = (res.qty * res.price) / args.leverage;
    const p: Position = {
      id: this.deps.newId(),
      deploymentId: this.id,
      actionId: args.actionId,
      instrument: args.instrument,
      instrumentKey: key,
      side: args.side,
      qty: res.qty,
      entryPrice: res.price,
      sizeUsd,
      leverage: args.leverage,
      exits: args.exits,
      openedAt: this.now,
      markPrice: res.price,
      markedAt: this.now,
      unrealizedPnlUsd: 0,
      unrealizedPnlPct: 0,
      peakPrice: res.price,
      ...(args.exits.takeProfits?.length ? { initialQty: res.qty, ladderDone: [] } : {}),
      ...(args.exits.buyMore?.length ? { firstCostUsd: sizeUsd, firstEntryPrice: res.price, buyMoreDone: [] } : {}),
      ...(args.group ? { group: args.group } : {}),
    };
    // Jupiter prediction positions: the position account, so closes and claims name it.
    if (args.instrument.kind === "outcome" && res.venueId) p.venueId = res.venueId;
    if (this.deps.perpRealism && args.instrument.kind === "perp") {
      p.fundingPaidUsd = 0;
      p.fundingState = { accruedAt: this.now, lastEventAt: this.now, sinceEventUsd: 0 };
      if (needsLiquidationPrice(p)) {
        const liq = liquidationPrice(p.side, p.entryPrice, p.leverage, maintenanceMarginRate(args.maxLeverage));
        if (liq != null) p.liquidationPrice = liq;
      }
    }
    markPosition(p, res.markPrice, this.now);
    this.rt.cashUsd -= sizeUsd + res.feeUsd;
    this.addRealized(-res.feeUsd, res.feeUsd, res.builderFeeUsd);
    this.upsert(p);
    // Money needed at once: what's in positions plus what earlier trades lost, fees included (a run
    // that loses $10 three times in a row has put $30 in, not $10). This entry's own fee aside.
    const inUse = [...this.positions.values()].reduce((n, q) => n + q.sizeUsd, 0) + Math.max(0, -(this.rt.realizedPnlUsd + res.feeUsd));
    this.rt.peakInUseUsd = Math.max(this.rt.peakInUseUsd ?? 0, inUse);
    const fill: Fill = {
      id: this.deps.newId(),
      deploymentId: this.id,
      positionId: p.id,
      intentKey: args.intentKey,
      instrumentKey: key,
      side: args.side === "long" ? "buy" : "sell",
      qty: res.qty,
      price: res.price,
      feeUsd: res.feeUsd,
      reason: "entry",
      ts: this.now,
      ...(res.builderFeeUsd > 0 ? { builderFeeUsd: res.builderFeeUsd } : {}),
    };
    this.fills.push(fill);
    this.forceSample = true;
    this.emit(
      "fill",
      args.message ?? `${fill.side === "buy" ? "Bought" : "Sold"} ${qtyFor(args.instrument, res.qty)} ${instrumentLabel(args.instrument)} at ${pxFor(args.instrument, res.price)}${args.leverage > 1 ? ` (${args.leverage}×)` : ""}, fee ${fmtUsd(res.feeUsd)}`,
      // What went in and at what leverage, so the trade can be told later (its position is gone once closed).
      { fill, leverage: args.leverage, marginUsd: p.sizeUsd, instrument: args.instrument }
    );
    return p;
  }

  /**
   * Add a fill to an open position (buying more on a dip): the entry becomes the average, the size
   * and a ladder's opened quantity grow with it, so its rungs keep selling their share of the whole.
   */
  bookAdd(p: Position, res: { qty: number; price: number; markPrice: number; feeUsd: number; builderFeeUsd: number }, intentKey: string, message: string) {
    const addUsd = (res.qty * res.price) / p.leverage;
    p.entryPrice = (p.qty * p.entryPrice + res.qty * res.price) / (p.qty + res.qty);
    p.qty += res.qty;
    p.sizeUsd += addUsd;
    if (p.initialQty != null) p.initialQty += res.qty;
    if (this.deps.perpRealism && p.instrument.kind === "perp" && p.liquidationPrice != null) {
      const liq = liquidationPrice(p.side, p.entryPrice, p.leverage, DEFAULT_MAINTENANCE_MARGIN);
      if (liq != null) p.liquidationPrice = liq;
    }
    markPosition(p, res.markPrice, this.now);
    this.rt.cashUsd -= addUsd + res.feeUsd;
    this.addRealized(-res.feeUsd, res.feeUsd, res.builderFeeUsd);
    this.upsert(p);
    const inUse = [...this.positions.values()].reduce((n, q) => n + q.sizeUsd, 0) + Math.max(0, -(this.rt.realizedPnlUsd + res.feeUsd));
    this.rt.peakInUseUsd = Math.max(this.rt.peakInUseUsd ?? 0, inUse);
    const fill: Fill = {
      id: this.deps.newId(),
      deploymentId: this.id,
      positionId: p.id,
      intentKey,
      instrumentKey: p.instrumentKey,
      side: p.side === "long" ? "buy" : "sell",
      qty: res.qty,
      price: res.price,
      feeUsd: res.feeUsd,
      reason: "entry",
      ts: this.now,
      ...(res.builderFeeUsd > 0 ? { builderFeeUsd: res.builderFeeUsd } : {}),
    };
    this.fills.push(fill);
    this.forceSample = true;
    this.emit("fill", message, { fill, leverage: p.leverage, marginUsd: addUsd, instrument: p.instrument, added: true });
  }

  /** Book a funding payment (positive = paid) to cash and realized P&L. */
  bookFunding(p: Position, amountUsd: number) {
    this.rt.cashUsd -= amountUsd;
    this.rt.realizedPnlUsd -= amountUsd;
    this.rt.realizedTodayUsd -= amountUsd;
    this.rt.fundingUsd = (this.rt.fundingUsd ?? 0) + amountUsd;
    p.fundingPaidUsd = (p.fundingPaidUsd ?? 0) + amountUsd;
    this.markTouched(p);
  }

  private addRealized(net: number, fee: number, builder: number) {
    this.rt.realizedPnlUsd += net;
    this.rt.realizedTodayUsd += net;
    this.rt.feesUsd += fee;
    this.rt.builderFeesUsd += builder;
  }

  rollDay() {
    const day = DAY(this.now);
    if (this.rt.day !== day) {
      this.rt.day = day;
      this.rt.realizedTodayUsd = 0;
      this.rt.opensToday = 0;
      this.rt.dayStartEquityUsd = this.equity();
    }
  }

  toBatch(extra: Partial<StoreBatch> = {}): StoreBatch {
    const eq = this.equity();
    const last = this.rt.lastEquitySampleAt ?? null;
    const sample = this.forceSample || last == null || this.now - last >= this.deps.equitySampleIntervalMs;
    if (sample) this.rt.lastEquitySampleAt = this.now;
    return {
      deploymentId: this.id,
      runtime: this.rt,
      upsertPositions: [...this.touched].map((id) => this.positions.get(id)!).filter(Boolean),
      deletePositionIds: [...this.deleted],
      fills: this.fills,
      events: this.events,
      intentKeys: this.intentKeys,
      ...(sample ? { equitySample: [this.now, round2(eq)] as [number, number] } : {}),
      ...extra,
    };
  }
}

/* ------------------------------------------------------------------ */
/* The tick pipeline                                                    */
/* ------------------------------------------------------------------ */

export async function runTick(s: Session): Promise<void> {
  const strategy = s.deployment.strategy;

  // a. Mark positions, exits first.
  await markAll(s);
  s.rollDay();
  if (s.deps.perpRealism) {
    await settleFunding(s);
    await ensureLiquidationPrices(s);
  }
  await runExits(s);

  // b. Signals.
  const snapshots = await fetchSignals(s);

  // c. Evaluate.
  const positionsForEval = s.open().map((p) => ({ actionId: p.actionId, instrumentKey: p.instrumentKey, sizeUsd: p.sizeUsd }));
  const equity = s.equity();
  const result = evaluate(strategy, { now: s.now, signals: snapshots, equityUsd: equity, positions: positionsForEval }, s.rt.evalState);
  s.rt.evalState = result.state;
  triggerEvents(s, result.triggers);
  // c2. Copy actions from older strategies: Jinx no longer copies trades, so they stay idle.
  idleCopies(s);
  dailyGates(s, result);
  askFirst(s, result);
  for (const i of result.intents) s.emit("intent", `${describeIntent(s, i)} (${ruleName(s, i.triggerId).toLowerCase()})`, { intent: i });

  // d. Risk.
  let approved: Intent[] = [];
  const usdPrices: Record<string, number> = {};
  if (result.intents.length) {
    // Quote-asset prices are only needed to size-check `native` orders.
    const needsPricing = result.intents.some((i) => i.type === "open" && i.size.native != null);
    if (needsPricing) Object.assign(usdPrices, await fetchUsdPrices(s, result.intents));
    const tokenFacts = await fetchTokenFacts(s, result.intents, usdPrices);
    const ps = s.open();
    const dayBase = s.rt.dayStartEquityUsd > 0 ? s.rt.dayStartEquityUsd : equity;
    const dailyPnlPct = ((s.rt.realizedTodayUsd + unrealizedOf(ps)) / dayBase) * 100;
    const risk = checkIntents(result.intents, {
      risk: effectiveRisk(strategy.risk, s.deployment.caps),
      equityUsd: equity,
      exposureUsd: marginOf(ps), // the cap is on margin in use, see checkIntents
      dailyPnlPct,
      halted: s.deployment.status !== "running",
      usdPrices,
      tokenFacts,
    });
    for (const w of risk.warnings) {
      const name = w.intent.type === "open" ? instrumentLabel(w.intent.instrument) : "this market";
      s.warn(`gates:${w.intent.actionId}`, `Heads up on ${name}: ${w.reasons.join("; ")}. Buying anyway, as you asked.`, { reasons: w.reasons });
    }
    for (const r of risk.rejected) {
      // Nothing was sent: the rule stays live and tries again on a later check (reported once per reason).
      refund(s, r.intent);
      s.emit("rejected", `Didn’t ${lowerFirst(describeIntent(s, r.intent))} yet: ${r.reasons.join("; ")}`, { intentKey: r.intent.key, reasons: r.reasons }, { key: `blocked:${r.intent.actionId}:${r.reasons.join(";")}`, gapMs: 10 * 60_000 });
    }
    approved = risk.approved;
  }

  // e. Execute.
  for (const intent of approved) await execute(s, intent, usdPrices);

  // f. Bookkeeping.
  s.rt.triggers = result.triggers;
  // What the triggers read, plus a game's score and clock, so the run can show the match itself.
  const shown = strategy.signals.flatMap((sig) => (sig.kind === "match" ? MATCH_SHOWN : sig.kind === "sky" ? SKY_SHOWN : []).map((f) => `${sig.id}.${f}`));
  s.rt.signalValues = signalValues([...strategy.triggers.flatMap((t) => exprRefs(t.when).map((r) => r.ref)), ...shown], s.rt.lastSnapshots, s.rt.signalValues);
  s.rt.lastTickAt = s.now;
  const eq = s.equity();
  s.emit(
    "tick",
    `Checked the market: value ${fmtUsd(eq)}, ${s.positions.size} open position${s.positions.size === 1 ? "" : "s"}`,
    { equityUsd: round2(eq), positions: s.positions.size, fired: result.triggers.filter((t) => t.fired).map((t) => t.id) },
    { key: "tick", gapMs: s.deps.tickEventIntervalMs }
  );
}

/* ---- c4. daily rules ---- */

/**
 * The strategy's own day rules hold new entries back (exits always run): trading hours, a cap on new
 * positions per day, and a profit target that ends the day's buying once it's reached.
 */
function dailyGates(s: Session, result: { intents: Intent[] }) {
  const r = s.deployment.strategy.risk;
  if (!r.tradingHours && r.maxOpensPerDay == null && r.dailyProfitTargetUsd == null) return;
  const opens = result.intents.filter((i) => i.type === "open");
  if (!opens.length) return;
  let why: string | null = null;
  if (r.tradingHours && !inTradingHours(r.tradingHours, s.now)) why = `outside its trading hours (${r.tradingHours.from}–${r.tradingHours.to} ${r.tradingHours.tz}${r.tradingHours.days ? `, ${r.tradingHours.days.join(" ")}` : ""})`;
  else if (r.dailyProfitTargetUsd != null && s.rt.realizedTodayUsd >= r.dailyProfitTargetUsd) why = `today's profit target of ${fmtUsd(r.dailyProfitTargetUsd)} is reached`;
  if (why) {
    s.warn(`day:${why.slice(0, 20)}`, `Not opening anything new: ${why}`);
    result.intents = result.intents.filter((i) => i.type !== "open");
    return;
  }
  if (r.maxOpensPerDay != null) {
    let left = r.maxOpensPerDay - (s.rt.opensToday ?? 0);
    result.intents = result.intents.filter((i) => {
      if (i.type !== "open") return true;
      if (left > 0) {
        left--;
        return true;
      }
      s.warn("day:max", `Not opening anything new today: ${r.maxOpensPerDay} new positions already, the most for a day`);
      return false;
    });
  }
}

/* ---- c3. ask first ---- */

/**
 * Copy actions with `confirm` don't buy on their own: each buy waits in `pending` for the owner's
 * yes (run page or Telegram) until it expires. A yes puts it back in this tick's intents.
 */
function askFirst(s: Session, result: { intents: Intent[] }) {
  const strategy = s.deployment.strategy;
  const pend = s.rt.pending;
  const ready: Intent[] = [];
  for (const [k, p] of Object.entries(pend ?? {})) {
    if (p.approved) {
      ready.push(p.intent);
      delete pend![k];
    } else if (p.expiresAt <= s.now) {
      delete pend![k];
      s.emit("notify", `No answer in time, so skipped: ${p.text}`, { approval: k, decided: "expired" });
    }
  }
  result.intents = result.intents.filter((i) => {
    if (i.type !== "open") return true;
    const a = strategy.actions.find((x) => x.id === i.actionId);
    if (a?.type !== "copy" || !a.confirm) return true;
    const pending = (s.rt.pending ??= {});
    if (pending[i.key]) return false;
    const text = describeIntent(s, i);
    const expiresAt = s.now + a.confirmMinutes * 60_000;
    pending[i.key] = { intent: i, at: s.now, expiresAt, text };
    s.emit("notify", `Waiting for your OK: ${lowerFirst(text)}`, { approval: i.key, ask: true, expiresAt, text });
    return false;
  });
  if (ready.length) result.intents = [...result.intents.filter((i) => i.type === "close"), ...ready, ...result.intents.filter((i) => i.type !== "close")];
}

/* ---- c2. copy trading ---- */

/** Copy actions (older strategies only): said once, never acted on. */
function idleCopies(s: Session) {
  for (const a of s.deployment.strategy.actions)
    if (a.type === "copy") s.warn(`copy:${a.id}`, "Jinx no longer copies other people's trades, so this rule stays idle. Write your own rules for a Phoenix perp or a prediction market instead.");
}

export async function markAll(s: Session): Promise<void> {
  const ps = s.open();
  if (!ps.length) return;
  const byKey = new Map<string, Instrument>();
  for (const p of ps) byKey.set(p.instrumentKey, p.instrument);
  const quotes = await getQuotes(s, [...byKey.values()]);
  for (const p of ps) {
    const q = quotes.get(p.instrumentKey);
    // A token whose pool was pulled is worth 0: marked so, its stop fires and the run shows it.
    const pulled = q?.price === 0 && q.source === "jupiter:no-liquidity" && p.instrument.kind === "token";
    if (pulled) s.warn(`pulled:${p.id}`, `${instrumentLabel(p.instrument)} has lost its liquidity (its pool was pulled): it's worth nothing now`, { positionId: p.id });
    if (q && p.instrument.kind === "outcome") {
      if (q.closesAt != null) p.marketClosesAt = q.closesAt;
      if (q.settled) p.settled = true;
    }
    if (!q || (!(q.price > 0) && !pulled && !q.settled)) continue;
    markPosition(p, q.price, s.now);
    s.markTouched(p);
  }
  // Group peaks for trailing stops on options spreads.
  for (const legs of groups(ps).values()) {
    const v = groupUnitValue(legs);
    for (const l of legs) if (l.group) l.group.peakValue = Math.max(l.group.peakValue, v);
  }
}

async function getQuotes(s: Session, instruments: Instrument[]): Promise<Map<string, Quote>> {
  const md = s.deps.marketData;
  if (md.getQuotes) {
    try {
      return await withTimeout(md.getQuotes(instruments), s.deps.quoteTimeoutMs);
    } catch (e) {
      s.warn("quotes", `Batch quotes failed, falling back to single quotes: ${errMsg(e)}`);
    }
  }
  const out = new Map<string, Quote>();
  await Promise.all(
    instruments.map(async (i) => {
      const key = instrumentKey(i);
      try {
        out.set(key, await withTimeout(md.getQuote(i), s.deps.quoteTimeoutMs));
      } catch (e) {
        s.warn(`quote:${key}`, `No quote for ${instrumentLabel(i)}: ${errMsg(e)}`, { instrumentKey: key });
      }
    })
  );
  return out;
}

function groups(ps: Position[]): Map<string, Position[]> {
  const m = new Map<string, Position[]>();
  for (const p of ps) if (p.group) m.set(p.group.id, [...(m.get(p.group.id) ?? []), p]);
  return m;
}

async function runExits(s: Session): Promise<void> {
  const ps = s.open();
  for (const p of ps) {
    if (p.group || !s.positions.has(p.id)) continue;
    if (p.markedAt !== s.now) continue; // not marked this tick: no fresh price, no exit decision
    // Prediction outcomes: settle a resolved market (a win is claimed, a loss is booked at $0), and
    // sell before the market stops trading when the strategy says so.
    if (p.instrument.kind === "outcome") {
      if (p.settled) {
        await settleOutcome(s, p);
        continue;
      }
      const before = p.exits.closeBeforeEndMinutes;
      if (before != null && p.marketClosesAt != null && s.now >= p.marketClosesAt - before * 60_000) {
        await s.closePosition(p, 1, "time_exit", `${p.id}:before_end`);
        continue;
      }
    }
    // Liquidation first: on paper we can't tell whether a stop would have filled before it.
    if (s.deps.perpRealism && liquidationCrossed(p)) {
      s.liquidate(p);
      continue;
    }
    // Token health: sell everything when the token turns (thin liquidity, holders leaving, a few wallets owning it).
    if (p.exits.sellIf && p.instrument.kind === "token") {
      const f = await withTimeout(s.deps.tokenFacts?.getTokenFacts(p.instrument.mint, {}) ?? Promise.resolve(null), s.deps.signalTimeoutMs).catch(() => null);
      const why = tokenHealthMiss(p, f as TokenFacts | null);
      if (why) {
        s.emit("trigger_fired", `Selling ${instrumentLabel(p.instrument)}: ${why}`, { positionId: p.id, health: why });
        await s.closePosition(p, 1, "token_health", `${p.id}:token_health`);
        continue;
      }
    }
    // Buying more on a dip: each rung adds its multiple of the first buy, once.
    if (p.exits.buyMore?.length) {
      const rung = dipRung(p);
      if (rung != null) {
        await buyMoreRung(s, p, rung);
        continue;
      }
    }
    // Take-profit ladder: each rung sells its share of the position as opened, once.
    if (p.exits.takeProfits?.length) {
      const rung = ladderRung(p);
      if (rung != null) {
        const step = p.exits.takeProfits[rung]!;
        const opened = p.initialQty ?? p.qty;
        const fraction = Math.min(1, (step.sell * opened) / p.qty);
        // The last rung sells whatever is left only when the rungs add up to the whole position.
        const whole = p.exits.takeProfits.reduce((n, st) => n + st.sell, 0) >= 0.999;
        const last = (rung === p.exits.takeProfits.length - 1 && whole) || fraction >= 0.999;
        const ok = await s.closePosition(p, last ? 1 : fraction, "take_profit", `${p.id}:tp${rung}`);
        if (ok && s.positions.has(p.id)) {
          p.ladderDone = [...(p.ladderDone ?? []), rung];
          // Break-even: once something is banked, the rest can't turn into a loss.
          if (p.exits.breakevenAfterTp && p.ladderDone.length === 1) p.exits = { ...p.exits, stopLoss: { price: p.entryPrice } };
          s.markTouched(p);
        }
        continue;
      }
    }
    const reason = exitReason(p, s.now);
    if (reason) await s.closePosition(p, 1, reason, `${p.id}:${reason}`);
  }
  for (const legs of groups(ps).values()) {
    if (legs.some((l) => l.markedAt !== s.now)) continue;
    const reason = groupExitReason(legs, s.now);
    if (reason) for (const l of legs) await s.closePosition(l, 1, reason, `${l.id}:${reason}`);
  }
}

/**
 * A resolved prediction market. On paper the position is paid out at its result with no fee; live, the
 * executor claims a win ($1 a contract, no fee) or books a loss at $0, so the wallet and the run agree.
 */
async function settleOutcome(s: Session, p: Position): Promise<void> {
  if (s.deps.executor.mode === "paper") {
    s.bookSettlement(p, p.markPrice >= 0.5 ? 1 : 0);
    return;
  }
  await s.closePosition(p, 1, "resolved", `${p.id}:resolved`);
}

/** Add to a position for one buy-more rung. The rung counts as run whatever happens, so it never loops. */
async function buyMoreRung(s: Session, p: Position, rung: number): Promise<void> {
  const step = p.exits.buyMore![rung]!;
  p.buyMoreDone = [...(p.buyMoreDone ?? []), rung];
  s.markTouched(p);
  const usd = step.add * (p.firstCostUsd ?? p.sizeUsd);
  const name = instrumentLabel(p.instrument);
  if (s.deployment.status !== "running") return;
  if (s.rt.cashUsd < usd * 1.01) {
    s.emit("rejected", `Didn’t buy more ${name}: needs ${fmtUsd(usd)}, ${fmtUsd(s.rt.cashUsd)} left in this run`, { positionId: p.id, buyMore: rung });
    return;
  }
  const hold = await accountHold(s, usd, p.leverage);
  if (hold) {
    s.emit("rejected", `Didn’t buy more ${name}: ${hold}`, { positionId: p.id, buyMore: rung });
    return;
  }
  const key = `${p.id}:more${rung}`;
  let res;
  try {
    res = await s.deps.executor.execute(
      {
        clientId: orderId(s, key),
        instrument: p.instrument,
        instrumentKey: p.instrumentKey,
        side: p.side === "long" ? "buy" : "sell",
        phase: "open",
        notionalUsd: usd * p.leverage,
        order: { type: "market", maxSlippageBps: s.deployment.strategy.risk.defaultMaxSlippageBps },
        deploymentId: s.deployment.id,
        leverage: p.leverage,
      },
      s.now
    );
  } catch (e) {
    res = { status: "rejected" as const, reason: errMsg(e) };
  }
  if (res.status !== "filled") {
    s.emit("error", `Couldn’t buy more ${name}: ${res.reason}`, { positionId: p.id, buyMore: rung });
    return;
  }
  s.bookAdd(p, res, key, `Bought more ${name}: ${fmtQty(res.qty)} @ ${fmtPx(res.price)} (${step.add}× the first buy), fee ${fmtUsd(res.feeUsd)}`);
}

/**
 * Only the exit half of a tick: mark, liquidate and run exits on the positions, nothing else (no
 * signals, rules or new orders). For fast checks between ticks when a price moves.
 */
export async function runExitsOnly(s: Session): Promise<void> {
  if (!s.open().length) return;
  await markAll(s);
  if (s.deps.perpRealism) await ensureLiquidationPrices(s);
  await runExits(s);
}

/* ---- a2. perps: funding & liquidation ---- */

/**
 * Accrue funding on open perps for the time since the last accrual at the
 * current hourly rate (Phoenix pays hourly): notional × rate × hours,
 * longs pay when the rate is positive. Booked to cash and realized P&L at once;
 * a `notify` event (data.funding) summarises it at most once per clock hour per
 * position. Without `MarketData.getFundingRate` nothing accrues. When the rate is
 * unavailable the accrual waits, so the next good rate covers the gap.
 */
export async function settleFunding(s: Session): Promise<void> {
  const md = s.deps.marketData;
  const perps = s.open().filter((p) => p.instrument.kind === "perp");
  if (!perps.length || !md.getFundingRate) return;
  const byKey = new Map<string, Instrument>();
  for (const p of perps) {
    if (!p.fundingState) {
      // Opened before funding was modelled: start accruing now (no back-charge).
      p.fundingState = { accruedAt: s.now, lastEventAt: s.now, sinceEventUsd: 0 };
      p.fundingPaidUsd ??= 0;
      s.markTouched(p);
      continue;
    }
    if (s.now > p.fundingState.accruedAt) byKey.set(p.instrumentKey, p.instrument);
  }
  if (!byKey.size) return;
  const rates = new Map<string, number>();
  await Promise.all(
    [...byKey].map(async ([key, inst]) => {
      try {
        const r = await withTimeout(md.getFundingRate!(inst), s.deps.quoteTimeoutMs);
        if (r && Number.isFinite(r.hourlyRate)) rates.set(key, r.hourlyRate);
      } catch (e) {
        s.warn(`funding:${key}`, `No funding rate for ${instrumentLabel(inst)}: ${errMsg(e)}`, { instrumentKey: key });
      }
    })
  );
  for (const p of perps) {
    const st = p.fundingState;
    const rate = rates.get(p.instrumentKey);
    if (!st || rate == null || !s.positions.has(p.id) || !(p.markPrice > 0)) continue;
    const hours = (s.now - st.accruedAt) / HOUR_MS;
    if (!(hours > 0)) continue;
    const amount = fundingPayment(p, rate, hours);
    st.accruedAt = s.now;
    st.sinceEventUsd += amount;
    s.bookFunding(p, amount);
    if (Math.floor(s.now / HOUR_MS) > Math.floor(st.lastEventAt / HOUR_MS) && Math.abs(st.sinceEventUsd) >= 0.005) {
      const since = st.sinceEventUsd;
      s.emit(
        "notify",
        `Funding ${since >= 0 ? "paid" : "received"} on ${instrumentLabel(p.instrument)} ${p.side}: ${fmtUsd(Math.abs(since))} (rate ${(rate * 100).toFixed(4)}%/h), net funding so far ${fmtUsd(-(p.fundingPaidUsd ?? 0))}`,
        { funding: { positionId: p.id, instrumentKey: p.instrumentKey, side: p.side, amountUsd: since, totalUsd: p.fundingPaidUsd ?? 0, hourlyRate: rate, sinceTs: st.lastEventAt } }
      );
      st.lastEventAt = s.now;
      st.sinceEventUsd = 0;
    }
  }
}

/** Venue max leverage for a perp, null when unknown (the default maintenance rate applies). */
async function maxLeverageOf(s: Session, i: Instrument): Promise<number | null> {
  const md = s.deps.marketData;
  if (i.kind !== "perp" || !md.getMaxLeverage) return null;
  try {
    return await withTimeout(md.getMaxLeverage(i), s.deps.quoteTimeoutMs);
  } catch (e) {
    s.warn(`maxlev:${instrumentKey(i)}`, `No max leverage for ${instrumentLabel(i)} (using ${DEFAULT_MAINTENANCE_MARGIN * 100}% maintenance margin): ${errMsg(e)}`);
    return null;
  }
}

/** Positions opened before the liquidation model existed get their liquidation price now. */
async function ensureLiquidationPrices(s: Session): Promise<void> {
  for (const p of s.open()) {
    if (p.liquidationPrice != null || !needsLiquidationPrice(p)) continue;
    const liq = liquidationPrice(p.side, p.entryPrice, p.leverage, maintenanceMarginRate(await maxLeverageOf(s, p.instrument)));
    if (liq == null) continue;
    p.liquidationPrice = liq;
    s.markTouched(p);
  }
}

/* ---- b. signals ---- */

async function fetchSignals(s: Session): Promise<Record<string, SignalSnapshot | undefined>> {
  const strategy = s.deployment.strategy;
  const out: Record<string, SignalSnapshot | undefined> = {};
  await Promise.all(
    strategy.signals.map(async (sig) => {
      if (sig.kind === "position") {
        out[sig.id] = positionSnapshot(s, sig);
        return;
      }
      const provider = s.deps.providers.get(sig.kind);
      let snap: SignalSnapshot | null = null;
      if (!provider) {
        s.warn(`noprovider:${sig.id}`, `No provider for ${sig.kind} signal "${sig.id}"`, { signalId: sig.id });
      } else {
        try {
          snap = await withTimeout(provider.fetch(sig, s.now), s.deps.signalTimeoutMs);
        } catch (e) {
          s.warn(`signal:${sig.id}`, `Signal "${sig.id}" failed: ${errMsg(e)}`, { signalId: sig.id });
        }
      }
      if (snap && Number.isFinite(snap.asOf)) s.rt.lastSnapshots[sig.id] = snap;
      // Carry the last good snapshot forward: the evaluator's staleness budget decides if it still counts.
      out[sig.id] = s.rt.lastSnapshots[sig.id];
    })
  );
  return out;
}

function positionSnapshot(s: Session, sig: Extract<Signal, { kind: "position" }>): SignalSnapshot {
  const key = sig.params.instrument ? instrumentKey(sig.params.instrument) : null;
  const ps = s.open().filter((p) => key == null || p.instrumentKey === key);
  const size = marginOf(ps);
  const pnl = unrealizedOf(ps);
  const opened = ps.length ? Math.min(...ps.map((p) => p.openedAt)) : null;
  const snap: SignalSnapshot = {
    asOf: s.now,
    fields: {
      open: ps.length > 0,
      // How many positions, and on which side: two legs on one market (a long and a short) are
      // told apart by these.
      count: ps.length,
      longs: ps.filter((p) => p.side === "long").length,
      shorts: ps.filter((p) => p.side === "short").length,
      size_usd: size,
      pnl_usd: pnl,
      pnl_pct: size > 0 ? (pnl / size) * 100 : null,
      hours_open: opened == null ? null : (s.now - opened) / 3_600_000,
    },
  };
  s.rt.lastSnapshots[sig.id] = snap;
  return snap;
}

const MATCH_SHOWN = ["minutes_to_kickoff", "live", "finished", "minute", "team_score", "opponent_score"];
const SKY_SHOWN = ["moon_age_days", "sun_sign", "mercury_retrograde"];

function signalValues(
  refs: string[],
  snaps: Record<string, SignalSnapshot>,
  prev: Record<string, number | boolean | null>
): Record<string, number | boolean | null> {
  const out: Record<string, number | boolean | null> = {};
  for (const ref of new Set(refs)) {
    const [sid, field] = ref.split(".") as [string, string];
    const v = snaps[sid]?.fields[field];
    out[ref] = v === undefined ? (prev[ref] ?? null) : v;
  }
  return out;
}

/* ---- c. trigger events ---- */

function triggerEvents(s: Session, results: TriggerResult[]) {
  const prev = new Map(s.rt.triggers.map((t) => [t.id, t]));
  for (const t of results) {
    if (t.met && !prev.get(t.id)?.met) s.emit("trigger_met", `Conditions met: ${ruleName(s, t.id)}`, { triggerId: t.id });
    if (t.fired) s.emit("trigger_fired", `${ruleName(s, t.id)} fired`, { triggerId: t.id, ...sourceOf(s, t.id) });
  }
}

/** The newest thing a fired rule's signals saw (a post that matched), to show what set it off. */
function sourceOf(s: Session, triggerId: string): { source?: Evidence; sourceAt?: number } {
  const trig = s.deployment.strategy.triggers.find((t) => t.id === triggerId);
  if (!trig) return {};
  let best: Evidence | null = null;
  for (const r of exprRefs(trig.when)) {
    const ev = s.rt.lastSnapshots[r.ref.split(".")[0]!]?.evidence?.[0];
    if (ev && (!best || (ev.at ?? 0) > (best.at ?? 0))) best = ev;
  }
  return best ? { source: best, ...(best.at ? { sourceAt: best.at } : {}) } : {};
}

/** Links for what a copy reacted to. */
const solscanTx = (id: string) => {
  const sig = id.split(":").find((x) => x.length > 60);
  return sig ? `https://solscan.io/tx/${sig}` : undefined;
};

/* ---- d. risk inputs ---- */

async function fetchUsdPrices(s: Session, intents: Intent[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const jobs: [string, Instrument][] = Object.entries(s.deps.usdPriceInstruments);
  for (const i of intents)
    if (i.type === "open" && i.size.native != null && i.instrument.kind !== "token")
      jobs.push([i.instrumentKey, i.instrument]);
  await Promise.all(
    jobs.map(async ([k, inst]) => {
      try {
        const q = await withTimeout(s.deps.marketData.getQuote(inst), s.deps.quoteTimeoutMs);
        if (q.price > 0) out[k] = q.price;
      } catch (e) {
        s.warn(`usdprice:${k}`, `No USD price for ${k}: ${errMsg(e)}`);
      }
    })
  );
  // A dollar stablecoin is worth a dollar when its feed is down; SOL and others fail closed.
  out.USDC ??= 1;
  return out;
}

function intentUsd(i: OpenIntent, usdPrices: Record<string, number>): number | null {
  if (i.size.usd != null) return i.size.usd;
  const key = i.instrument.kind === "token" ? i.instrument.quote : i.instrumentKey;
  const px = key ? usdPrices[key] : undefined;
  return px == null ? null : i.size.native! * px;
}

async function fetchTokenFacts(s: Session, intents: Intent[], usdPrices: Record<string, number>): Promise<Record<string, TokenFacts | undefined>> {
  const out: Record<string, TokenFacts | undefined> = {};
  const provider = s.deps.tokenFacts;
  const buys = intents.filter((i): i is OpenIntent => i.type === "open" && i.instrument.kind === "token");
  if (!provider || !buys.length) return out;
  await Promise.all(
    buys.map(async (i) => {
      if (i.instrument.kind !== "token") return;
      const mint = i.instrument.mint;
      const sizeUsd = intentUsd(i, usdPrices) ?? undefined;
      try {
        out[mint] = (await withTimeout(provider.getTokenFacts(mint, { sizeUsd }), s.deps.signalTimeoutMs)) ?? undefined;
      } catch (e) {
        s.warn(`tokenfacts:${mint}`, `Token facts for ${mint} failed: ${errMsg(e)}`);
      }
    })
  );
  return out;
}

/* ---- e. execution ---- */

async function execute(s: Session, intent: Intent, usdPrices: Record<string, number>): Promise<void> {
  if (s.intentKeys.some((k) => k.key === intent.key) || (await s.deps.hasIntentKey(s.id, intent.key))) {
    s.emit("warning", `Intent ${intent.key} was already executed; skipped`, { intentKey: intent.key });
    return;
  }
  s.intentKeys.push({ key: intent.key, ts: s.now });
  // Alerts only: say what it would do, and do nothing.
  if (s.deployment.alertsOnly && intent.type !== "notify") {
    if (intent.type === "close" && !s.open().length) return;
    s.emit("notify", `${ruleName(s, intent.triggerId)}: would ${describeIntent(s, intent).replace(/^\w/, (c) => c.toLowerCase())}`, {
      channel: "telegram",
      actionId: intent.actionId,
      intentKey: intent.key,
      alertsOnly: true,
    });
    return;
  }
  switch (intent.type) {
    case "open":
      return executeOpen(s, intent, usdPrices);
    case "close":
      return executeClose(s, intent);
    case "notify":
      s.emit("notify", intent.message, { channel: intent.channel, actionId: intent.actionId, intentKey: intent.key });
      return;
  }
}

async function executeOpen(s: Session, i: OpenIntent, usdPrices: Record<string, number>): Promise<void> {
  let usd = intentUsd(i, usdPrices);
  if (usd == null || !(usd > 0)) return retryLater(s, i, "cannot size order: no USD price");
  // A share of the budget ("all of it", "half") leaves room for the fee instead of waiting for cash
  // that never comes; a stated amount is used as given.
  if (!i.size.fixed && s.rt.cashUsd < usd * 1.01) {
    const fit = s.rt.cashUsd / (1.01 + (i.instrument.kind === "token" ? 0.02 : 0.003 * i.leverage));
    if (fit >= 1) usd = Math.min(usd, fit);
  }
  if (s.rt.cashUsd < usd * 1.01) return retryLater(s, i, `insufficient cash: need ${fmtUsd(usd)}, have ${fmtUsd(s.rt.cashUsd)}`);
  const hold = await accountHold(s, usd, i.leverage);
  if (hold) return retryLater(s, i, hold);
  // Prediction markets: make sure the position could be sold straight back before buying it.
  if (i.instrument.kind === "outcome") {
    const max = s.deployment.strategy.risk.maxExitLossPct ?? 10;
    try {
      const [b, x] = await Promise.all([
        withTimeout(s.deps.marketData.getQuote(i.instrument, { side: "buy", sizeUsd: usd }), s.deps.quoteTimeoutMs),
        withTimeout(s.deps.marketData.getQuote(i.instrument, { side: "sell", sizeUsd: usd }), s.deps.quoteTimeoutMs),
      ]);
      if (b.settled) return reject(s, i, "the market has already resolved");
      const before = i.exits.closeBeforeEndMinutes ?? 0;
      if (b.closesAt != null && s.now >= b.closesAt - before * 60_000) return reject(s, i, before ? `the market stops trading in less than ${before} minutes` : "the market has stopped trading");
      const buy = b.fillPrice ?? b.ask ?? b.price;
      const sell = x.fillPrice ?? x.bid ?? x.price;
      const loss = buy > 0 ? (1 - sell / buy) * 100 : Infinity;
      if (!(loss <= max)) return retryLater(s, i, `the market is too thin: selling straight back would lose ${Number.isFinite(loss) ? `${loss.toFixed(1)}%` : "everything"} (limit ${max}%)`);
    } catch (e) {
      return retryLater(s, i, `couldn’t check how easy it is to sell back: ${errMsg(e)}`);
    }
  }
  let res;
  try {
    res = await s.deps.executor.execute(
      {
        clientId: orderId(s, i.key),
        instrument: i.instrument,
        instrumentKey: i.instrumentKey,
        side: i.side === "long" ? "buy" : "sell",
        phase: "open",
        notionalUsd: usd * i.leverage,
        order: i.order,
        deploymentId: s.deployment.id,
        leverage: i.leverage,
        ...(i.instrument.kind === "perp" && (i.exits?.takeProfit || i.exits?.stopLoss)
          ? { exits: { ...(i.exits.takeProfit ? { takeProfit: i.exits.takeProfit } : {}), ...(i.exits.stopLoss ? { stopLoss: i.exits.stopLoss } : {}) } }
          : {}),
      },
      s.now
    );
  } catch (e) {
    res = { status: "rejected" as const, reason: errMsg(e) };
  }
  const askAgain = res.status === "rejected" && res.retry;
  if (res.status !== "filled") return askAgain ? retryLater(s, i, res.reason) : reject(s, i, res.reason, res.status === "pending");
  const maxLeverage = s.deps.perpRealism && i.instrument.kind === "perp" && needsLiquidationPrice({ instrument: i.instrument, side: i.side, leverage: i.leverage }) ? await maxLeverageOf(s, i.instrument) : null;
  const exits = exitsUseMcap(i.exits) ? await mcapToPrice(s, i, res.price) : i.exits;
  const p = s.bookOpen({ instrument: i.instrument, side: i.side, leverage: i.leverage, actionId: i.actionId, intentKey: i.key, exits, res, maxLeverage });
  s.rt.opensToday = (s.rt.opensToday ?? 0) + 1;
  // Token-health exits measure drops from the moment of buying.
  if (exits.sellIf && i.instrument.kind === "token") {
    const f = await s.deps.tokenFacts?.getTokenFacts(i.instrument.mint, {}).catch(() => null);
    if (f && f.liquidity_usd > 0) p.entryLiquidityUsd = f.liquidity_usd;
    if (f?.holders != null) p.entryHolders = f.holders;
    if (f?.dev_pct != null) p.entryDevPct = f.dev_pct;
    if (f?.insiders_pct != null) p.entryInsidersPct = f.insiders_pct;
  }
}

/** Why a token's health says sell (exits.sellIf), or null. */
export function tokenHealthMiss(p: Position, f: TokenFacts | null): string | null {
  const r = p.exits.sellIf;
  if (!r || !f) return null;
  const usd = (n: number) => fmtUsd(n);
  if (r.liquidityBelowUsd != null && f.liquidity_usd > 0 && f.liquidity_usd < r.liquidityBelowUsd) return `liquidity fell to ${usd(f.liquidity_usd)}, under ${usd(r.liquidityBelowUsd)}`;
  if (r.liquidityDropPct != null && p.entryLiquidityUsd && f.liquidity_usd > 0 && f.liquidity_usd <= p.entryLiquidityUsd * (1 - r.liquidityDropPct / 100))
    return `liquidity fell ${Math.round((1 - f.liquidity_usd / p.entryLiquidityUsd) * 100)}% since the buy`;
  if (r.top10AbovePct != null && f.top10_holders_pct > r.top10AbovePct && f.top10_holders_pct < 100) return `the top 10 holders now own ${Math.round(f.top10_holders_pct)}%`;
  if (r.holdersBelow != null && f.holders != null && f.holders < r.holdersBelow) return `holders fell to ${f.holders}, under ${r.holdersBelow}`;
  if (r.holdersDropPct != null && p.entryHolders && f.holders != null && f.holders <= p.entryHolders * (1 - r.holdersDropPct / 100))
    return `holders fell ${Math.round((1 - f.holders / p.entryHolders) * 100)}% since the buy`;
  if (r.organicBelow != null && f.organic_score != null && f.organic_score < r.organicBelow) return `its organic score fell to ${Math.round(f.organic_score)}`;
  if (r.rugged && f.rugged === true) return "it's flagged as rugged";
  if (r.riskAbove != null && f.risk_score != null && f.risk_score > r.riskAbove) return `its risk score rose to ${f.risk_score}/10`;
  if (r.devSellsPct != null && p.entryDevPct && f.dev_pct != null && f.dev_pct <= p.entryDevPct * (1 - r.devSellsPct / 100))
    return `the dev sold ${Math.round((1 - f.dev_pct / p.entryDevPct) * 100)}% of their holding`;
  if (r.insidersSellPct != null && p.entryInsidersPct && f.insiders_pct != null && f.insiders_pct <= p.entryInsidersPct * (1 - r.insidersSellPct / 100))
    return `insiders sold ${Math.round((1 - f.insiders_pct / p.entryInsidersPct) * 100)}% of their holding`;
  return null;
}

/**
 * Market-cap exit levels → prices, at the moment of buying: the token's market cap and the fill price
 * give the price per $1 of market cap. A level that can't be resolved (no market cap known) is left
 * out, and the run says so; the position keeps its other exits.
 */
async function mcapToPrice(s: Session, i: OpenIntent, fillPrice: number): Promise<Exits> {
  const mint = i.instrument.kind === "token" ? i.instrument.mint : null;
  const facts = mint ? await s.deps.tokenFacts?.getTokenFacts(mint, {}).catch(() => null) : null;
  const mcap = facts?.market_cap_usd;
  const perUsd = mcap && mcap > 0 && fillPrice > 0 ? fillPrice / mcap : null;
  const conv = (l: Level | undefined): Level | undefined => (l && "mcap" in l ? (perUsd ? { price: l.mcap * perUsd } : undefined) : l);
  const e: Exits = { ...i.exits, takeProfit: conv(i.exits.takeProfit), stopLoss: conv(i.exits.stopLoss) };
  if (i.exits.takeProfits) e.takeProfits = i.exits.takeProfits.map((t) => ({ ...t, at: conv(t.at) })).filter((t): t is { at: Level; sell: number } => t.at != null);
  if (i.exits.buyMore) e.buyMore = i.exits.buyMore.map((t) => ({ ...t, at: conv(t.at) })).filter((t): t is { at: Level; add: number } => t.at != null);
  if (e.buyMore && !e.buyMore.length) delete e.buyMore;
  for (const k of ["takeProfit", "stopLoss"] as const) if (e[k] === undefined) delete e[k];
  if (e.takeProfits && !e.takeProfits.length) delete e.takeProfits;
  if (!perUsd) s.warn(`mcap:${i.actionId}`, `Couldn’t read ${instrumentLabel(i.instrument)}’s market cap, so its market-cap exits were left out`);
  return e;
}

async function executeClose(s: Session, i: CloseIntent): Promise<void> {
  const targets = s.open().filter((p) => i.target === "all" || p.instrumentKey === i.target);
  if (!targets.length) {
    s.emit("intent", `${ruleName(s, i.triggerId)} matched, but there was no open ${i.target === "all" ? "position" : `${keyLabel(s, i.target)} position`} to close`, { intentKey: i.key, triggerId: i.triggerId, noop: true });
    return;
  }
  for (const p of targets) await s.closePosition(p, i.fraction, "close_action", `${i.key}:${p.id}`, i.key);
}

/**
 * The id an order goes to the venue with. It carries the run: two runs of the same strategy (a
 * template, a copy) have the same intent keys, and an executor that remembers sent orders by id must
 * never take one run's order for another's.
 */
export function orderId(s: Session, key: string): string {
  return `${s.deployment.id}:${key}`;
}

function reject(s: Session, i: Intent, reason: string, pending = false): void {
  s.emit("rejected", `Didn’t ${lowerFirst(describeIntent(s, i))}: ${reason}`, { intentKey: i.key, reasons: [reason], ...(pending ? { pending: true } : {}) });
}

/** Rejected before anything reached the market: keep the rule live so it tries again later. */
function retryLater(s: Session, i: Intent, reason: string): void {
  refund(s, i);
  s.emit("rejected", `Didn’t ${lowerFirst(describeIntent(s, i))} yet: ${reason}`, { intentKey: i.key, reasons: [reason], retry: true }, { key: `blocked:${i.actionId}:${reason}`, gapMs: 10 * 60_000 });
}

/** Undo a fire whose order never went out: the trigger re-arms, counts drop back, the key is forgotten. */
function refund(s: Session, i: Intent): void {
  const t = s.rt.evalState.triggers[i.triggerId];
  if (t) {
    t.fires = Math.max(0, t.fires - 1);
    t.armed = true;
    // A rule with a cooldown waits it out before trying again (a full venue isn't asked every tick).
    const cooldown = s.deployment.strategy.triggers.find((x) => x.id === i.triggerId)?.cooldownMinutes ?? 0;
    if (!(cooldown > 0)) t.lastFiredAt = null;
  }
  const a = s.rt.evalState.actions[i.actionId];
  if (a) a.fires = Math.max(0, a.fires - 1);
  const k = s.intentKeys.findIndex((x) => x.key === i.key);
  if (k >= 0) s.intentKeys.splice(k, 1);
}

const lowerFirst = (t: string) => t.replace(/^\w/, (c) => c.toLowerCase());

/* ---- formatting ---- */

/** "Rule 2" or the trigger's own label: the same names the app shows. */
function ruleName(s: Session, triggerId: string): string {
  if (triggerId.startsWith("copy:")) {
    const a = s.deployment.strategy.actions.find((x) => x.id === triggerId.slice(5));
    if (a?.type === "copy") return a.label ? `Rule “${a.label}”` : "A copy rule";
  }
  const triggers = s.deployment.strategy.triggers;
  const idx = triggers.findIndex((t) => t.id === triggerId);
  const t = triggers[idx];
  if (t?.label) return `Rule “${t.label}”`;
  return idx >= 0 ? `Rule ${idx + 1}` : `Rule ${triggerId}`;
}

/** A readable name for an instrument key, from open positions or the strategy itself. */
function keyLabel(s: Session, key: string): string {
  const p = s.open().find((x) => x.instrumentKey === key);
  if (p) return instrumentLabel(p.instrument);
  for (const a of s.deployment.strategy.actions) if (a.type === "open" && instrumentKey(a.instrument) === key) return a.label ?? instrumentLabel(a.instrument);
  const tail = key.split(":").pop() ?? key;
  return tail.length > 16 ? `${tail.slice(0, 4)}…${tail.slice(-4)}` : tail;
}

function sizeText(size: { usd?: number | null; native?: number | null }, quote?: string): string {
  return size.usd != null ? fmtUsd(size.usd) : `${size.native}${quote ? ` ${quote}` : ""}`;
}

function describeIntent(s: Session, i: Intent): string {
  switch (i.type) {
    case "open": {
      const longOnly = i.instrument.kind === "token" || i.instrument.kind === "outcome" || i.instrument.kind === "spot";
      const verb = longOnly ? "Buy" : i.side === "long" ? "Go long" : "Go short";
      const quote = i.instrument.kind === "token" ? i.instrument.quote : undefined;
      return `${verb} ${instrumentLabel(i.instrument)} with ${sizeText(i.size, quote)}${i.leverage > 1 ? ` at ${i.leverage}×` : ""}`;
    }
    case "close":
      return `${i.fraction < 1 ? `Close ${Math.round(i.fraction * 100)}% of` : "Close"} ${i.target === "all" ? "every position" : keyLabel(s, i.target)}`;
    case "notify":
      return `Send a ${i.channel} alert`;
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
export const fmtUsd = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtPx = (n: number) => (Math.abs(n) >= 1 ? n.toFixed(4).replace(/\.?0+$/, "") : n.toPrecision(4));
const fmtQty = (n: number) => (Math.abs(n) >= 1 ? n.toFixed(4).replace(/\.?0+$/, "") : n.toPrecision(4));
/** Prices and sizes as a person reads them: outcome shares in whole shares and cents. */
const pxFor = (i: Instrument, n: number) => (i.kind === "outcome" ? `${(n * 100).toFixed(1)}¢` : fmtPx(n));
const qtyFor = (i: Instrument, n: number) => (i.kind === "outcome" ? Math.round(n).toLocaleString("en-US") : fmtQty(n));
