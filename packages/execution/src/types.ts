import type { Instrument, Level, OrderSpec } from "@jinx/strategy";

/**
 * Structural mirror of the engine's executor contract (`packages/engine/src/executor.ts`).
 *
 * `@jinx/execution` deliberately does NOT depend on `@jinx/engine` (the engine will depend on
 * this package to route live intents, and a cycle would follow). TypeScript is structural, so
 * every executor here is assignable to the engine's `Executor`; `test/engine-conformance.test.ts`
 * proves it against the engine's actual source at type-check time.
 */
export interface Executor {
  readonly mode: "paper" | "live";
  execute(req: OrderRequest, now: number): Promise<ExecutionResult>;
}

export interface OrderRequest {
  /** Deterministic idempotency id (derived from the intent key / position id). */
  clientId: string;
  instrument: Instrument;
  instrumentKey: string;
  side: "buy" | "sell";
  /** "open" adds to a position, "close" reduces one (reduce-only; never blocked by slippage limits). */
  phase: "open" | "close";
  /** Opens: USD notional to trade (perps: margin × leverage). */
  notionalUsd?: number;
  /** Closes and option legs: units to trade. */
  qty?: number;
  order?: Partial<OrderSpec>;
  /** Paper only: price to use if no quote is available. Ignored by live executors. */
  fallbackPrice?: number;
  /** The deployment placing the order (routing to the right user's account/agent). */
  deploymentId?: string;
  /** Opens on perps: leverage to set on the venue before trading. */
  leverage?: number;
  /** Perp opens: the strategy's take-profit / stop-loss, for venues that hold them on their side (Phoenix). */
  exits?: { takeProfit?: Level; stopLoss?: Level };
  /** Closes: the position being closed. */
  position?: { entryPrice: number; leverage: number; side: "long" | "short"; sizeUsd: number; venueId?: string };
}

export type ExecutionResult =
  | {
      status: "filled";
      qty: number;
      price: number;
      markPrice: number;
      feeUsd: number;
      builderFeeUsd: number;
      /** The venue's id for the position this opened, when it has one. */
      venueId?: string;
      slippageBps: number;
    }
  /** `retry`: nothing reached the market and the cause may pass (a rate limit, a lender short of cash), so the rule tries again later. */
  | { status: "rejected" | "pending"; reason: string; retry?: boolean };

/** The slice of `fetch` the signers use (injectable in tests). */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;
