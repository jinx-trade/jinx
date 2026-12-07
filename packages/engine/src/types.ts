/**
 * CONTRACT: the engine's public surface, consumed by the API server and the web app.
 * Implementation details are free; these shapes are stable.
 */
import type { Deployment, Exits, Instrument, RiskCaps, Strategy, TriggerResult } from "@jinx/strategy";

export type DeploymentStatus = "running" | "paused" | "stopped" | "killed";

export interface DeploymentRecord {
  id: string;
  strategy: Strategy;
  mode: Deployment["mode"];
  allocationUsd: number;
  caps: RiskCaps;
  status: DeploymentStatus;
  /** Seconds between ticks. */
  intervalSec: number;
  createdAt: number;
  updatedAt: number;
  /** Watch only: every trade the strategy would make becomes an alert instead. */
  alertsOnly?: boolean;
}

export interface Position {
  id: string;
  deploymentId: string;
  actionId: string;
  instrument: Instrument;
  instrumentKey: string;
  side: "long" | "short";
  /** Units of the instrument (contracts, tokens, shares). */
  qty: number;
  entryPrice: number;
  /** Margin / cost basis in USD. */
  sizeUsd: number;
  leverage: number;
  exits: Exits;
  openedAt: number;
  markPrice: number;
  markedAt: number;
  unrealizedPnlUsd: number;
  unrealizedPnlPct: number;
  /** Best price seen since entry, for trailing stops. */
  peakPrice: number;
  /** Optional (additive): quantity when opened, for take-profit ladders (rungs sell shares of it). */
  initialQty?: number;
  /** Optional (additive): ladder rungs (indexes into exits.takeProfits) that have sold. */
  ladderDone?: number[];
  /** Optional (additive): the first buy's price, for exits.buyMore rungs measured from it. */
  firstEntryPrice?: number;
  /** Optional (additive): what the first buy cost (margin, USD), for exits.buyMore rungs sized as multiples of it. */
  firstCostUsd?: number;
  /** Optional (additive): buy-more rungs (indexes into exits.buyMore) that have run. */
  buyMoreDone?: number[];
  /** Optional (additive), tokens with exits.sellIf: liquidity and holders when bought, for "dropped X%" checks. */
  entryLiquidityUsd?: number;
  entryHolders?: number;
  entryDevPct?: number;
  entryInsidersPct?: number;
  /**
   * Optional (additive): set on legs of a multi-leg options position. Legs that
   * share `group.id` are monitored and exited together.
   */
  group?: PositionGroup;
  /**
   * Optional (additive), perps on paper: net funding paid by this position, USD
   * (positive = paid, negative = received). Already booked to cash and to the
   * deployment's realized P&L as it accrues; reduced pro rata on partial closes.
   */
  fundingPaidUsd?: number;
  /**
   * Optional (additive), leveraged perps on paper: estimated liquidation price
   * (isolated margin, maintenance = 1 / (2 × venue max leverage), 3 % if unknown).
   * The position is closed at this price with reason `liquidation` when the mark crosses it.
   */
  liquidationPrice?: number;
  /** Optional (additive): engine bookkeeping for funding accrual. Not for display. */
  fundingState?: PositionFundingState;
  /** Optional (additive): the venue's own id for this position when it has one. */
  venueId?: string;
  /** Prediction outcomes: when the market stops trading (ms since epoch), from the latest quote. */
  marketClosesAt?: number;
  /** Prediction outcomes: the market has resolved; the mark is the payout (1 won, 0 lost). */
  settled?: boolean;
}

/** Funding accrual bookkeeping (additive, optional). */
export interface PositionFundingState {
  /** Funding has been accrued up to this time (ms). */
  accruedAt: number;
  /** Last time a funding event was emitted for this position (ms). */
  lastEventAt: number;
  /** Funding accrued since that event, USD (positive = paid). */
  sinceEventUsd: number;
}

/** Multi-leg grouping for options positions (additive, optional). */
export interface PositionGroup {
  /** Shared by every leg; equals the intent key that opened it. */
  id: string;
  /** Number of spread units opened (leg qty = units × ratio). */
  units: number;
  /** This leg's ratio within one unit. */
  ratio: number;
  /** Best net value per unit seen since entry, for trailing stops on the group. */
  peakValue: number;
}

export type FillReason =
  | "entry"
  | "take_profit"
  | "stop_loss"
  | "trailing_stop"
  | "time_exit"
  | "close_action"
  | "kill"
  | "manual"
  /** Tokens left the wallet outside Jinx (sold or moved by hand): booked at the mark, no order sent. */
  | "outside"
  /** Paper perps: the mark crossed the estimated liquidation price; filled at that price. */
  | "liquidation"
  /** Liquidity: the price stayed outside the range for longer than the strategy allows. */
  | "out_of_range"
  /** Solana tokens: the token's health turned (exits.sellIf): liquidity, holders, concentration. */
  | "token_health"
  /** The owner wrote it off at $0: nothing could be sold (no buyers left). The tokens stay in the wallet. */
  | "write_off"
  /** Prediction outcomes: the market resolved; a win is paid (claimed) at $1 a contract, a loss is booked at $0. */
  | "resolved";

export interface Fill {
  id: string;
  deploymentId: string;
  positionId: string;
  intentKey?: string;
  instrumentKey: string;
  side: "buy" | "sell";
  qty: number;
  price: number;
  feeUsd: number;
  /** Realized P&L for closing fills. */
  realizedPnlUsd?: number;
  reason: FillReason;
  ts: number;
  /**
   * Optional (additive), closing perp fills: funding paid by the closed part over
   * its life, USD (positive = paid). Already included in the deployment's realized
   * P&L as it accrued, so it is NOT subtracted again from `realizedPnlUsd`.
   */
  fundingUsd?: number;
  /** Optional (additive): the part of `feeUsd` that is Jinx's own fee (builder / platform fee). */
  builderFeeUsd?: number;
}

export type EngineEventType =
  | "status"
  | "tick"
  | "trigger_met"
  | "trigger_fired"
  | "intent"
  | "rejected"
  | "fill"
  | "notify"
  | "warning"
  | "error";

export interface EngineEvent {
  id: string;
  deploymentId: string;
  ts: number;
  type: EngineEventType;
  message: string;
  data?: Record<string, unknown>;
}

export interface DeploymentSnapshot {
  deployment: DeploymentRecord;
  equityUsd: number;
  cashUsd: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  /** (equity − allocation) / allocation × 100 */
  returnPct: number;
  positions: Position[];
  /** Results from the last tick. */
  triggers: TriggerResult[];
  /** Latest value per signal ref, for the UI ("nino.value" → 1.7). */
  signalValues: Record<string, number | boolean | null>;
  lastTickAt: number | null;
  /** Equity curve samples [ts, equityUsd]. */
  equityCurve: [number, number][];
  /** Optional (additive): total fees paid, USD (venue + builder/platform + network). */
  feesUsd?: number;
  /**
   * Optional (additive): Jinx's share of fees, USD (the builder fee on
   * Phoenix perps and Jupiter prediction markets).
   */
  builderFeesUsd?: number;
  /** Optional (additive): net perp funding paid, USD (positive = paid, negative = received). Included in realizedPnlUsd. */
  fundingUsd?: number;
  /**
   * Optional (additive): the most money that was in positions at once, USD (null before anything
   * opened). Returns on this read the same while positions are open and after they close.
   */
  investedUsd?: number | null;
  /** Optional (additive): buys waiting for the owner's yes, oldest first. */
  pending?: { key: string; at: number; expiresAt: number; text: string; approved: boolean }[];
}

export interface CreateDeploymentInput {
  strategy: Strategy;
  /** Must match the engine's executor ("paper" by default). */
  mode?: "paper" | "live";
  allocationUsd: number;
  caps?: RiskCaps;
  intervalSec?: number;
  /** Watch only: trades become alerts, nothing is bought or sold. */
  alertsOnly?: boolean;
}

export interface Engine {
  createDeployment(input: CreateDeploymentInput): Promise<DeploymentRecord>;
  listDeployments(): Promise<DeploymentRecord[]>;
  getSnapshot(id: string): Promise<DeploymentSnapshot | null>;
  getEvents(id: string, opts?: { sinceTs?: number; limit?: number }): Promise<EngineEvent[]>;
  getFills(id: string): Promise<Fill[]>;
  pause(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  /** Kill switch: close every position at market, then stop. */
  kill(id: string): Promise<void>;
  /** Run one tick now (also used by tests and the "Run now" button). */
  tick(id: string, now?: number): Promise<void>;
  /** Start/stop the background scheduler. */
  start(): void;
  shutdown(): Promise<void>;
  /** Live event stream (SSE in the API). Returns an unsubscribe function. */
  subscribe(listener: (e: EngineEvent) => void): () => void;
  /** Record an outside observation on a deployment (e.g. venue reconciliation). */
  note?(id: string, type: "warning" | "error" | "notify", message: string, data?: Record<string, unknown>): Promise<void>;
  /**
   * Check exits now, between ticks (mark, liquidate, stops and targets; no rules, no new orders).
   * `prices` (instrument key → price) are used instead of fetching quotes when given.
   */
  checkExits?(id: string, prices?: Record<string, number>): Promise<void>;
  /** Owner: book a position that can't be sold (no buyers) as closed at $0; works on stopped runs too. */
  writeOff?(id: string, positionId: string): Promise<boolean>;
  /** The owner sells `fraction` (0–1] of one open position at market, now. Resolves false if nothing filled. */
  closePosition?(id: string, positionId: string, fraction: number): Promise<boolean>;
  /**
   * Operator repair: let a rule that fired but placed nothing fire again (its next fire gets a new
   * key, so nothing already sent can be reused). Refused while the run holds positions.
   */
  rearmTrigger?(id: string, triggerId: string, note: string): Promise<void>;
  /**
   * The owner answers a buy that waits for their yes (a copy action with `confirm`): yes runs it on
   * the next check (right away), no drops it. Resolves false when it's no longer waiting.
   */
  decide?(id: string, key: string, approve: boolean): Promise<boolean>;
  /** Change the exits of open positions (all, or the listed ones). `null` clears a level. */
  setExits?(id: string, patch: ExitsPatch, positionIds?: string[]): Promise<number>;
  /** Replace a running deployment's rules, keeping its positions, cash and history. */
  updateStrategy?(id: string, strategy: Strategy): Promise<void>;
  /**
   * The wallet holds less of a position than the engine thinks (moved or sold outside Jinx): book the
   * difference out at the current mark without sending an order. Returns the quantity booked out.
   */
  reconcilePosition?(id: string, positionId: string, heldQty: number): Promise<number>;
}

/** Changes to a position's exits: a value sets it, `null` removes it, absent keeps it. */
export type ExitsPatch = { [K in keyof Exits]?: Exits[K] | null };
