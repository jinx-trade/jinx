import type { Instrument } from "@jinx/strategy";

/**
 * Fee schedule for paper fills. Defaults mirror what a live Jinx order pays:
 *
 * - Phoenix perps (Solana): taker 3.5 bps (Phoenix's taker fee on crypto and stock perps) + Jinx's
 *   Flight builder fee 10 bps, on notional, both sides. Funding is hourly (see perps.ts).
 * - Jupiter prediction outcomes: 0 bps venue fee to open (close configurable, default 0) + Jinx's
 *   fee 10 bps.
 * - Kinds that only older strategies hold (tokens, spot, synthetic perps) are never filled any more;
 *   they get the perps schedule (tokens: a platform fee) so old records still add up.
 *
 * "builder" fees are Jinx's take and are tracked separately per deployment.
 */
export interface FeeSchedule {
  /** Phoenix perps: venue taker fee + Jinx's Flight builder fee, bps of notional. */
  phoenix: { takerBps: number; builderBps: number };
  outcome: { openBps: number; closeBps: number; builderBps: number };
  solana: { platformBps: number; networkFeeUsd: number };
}

export type FeeOverrides = { [K in keyof FeeSchedule]?: Partial<FeeSchedule[K]> };

export const DEFAULT_FEES: FeeSchedule = {
  phoenix: { takerBps: 3.5, builderBps: 10 },
  outcome: { openBps: 0, closeBps: 0, builderBps: 10 },
  solana: { platformBps: 100, networkFeeUsd: 0.002 },
};

export function resolveFees(o: FeeOverrides = {}): FeeSchedule {
  return {
    phoenix: { ...DEFAULT_FEES.phoenix, ...o.phoenix },
    outcome: { ...DEFAULT_FEES.outcome, ...o.outcome },
    solana: { ...DEFAULT_FEES.solana, ...o.solana },
  };
}

export interface FeeQuote {
  /** Everything paid on this fill, USD (includes builderFeeUsd). */
  feeUsd: number;
  /** Jinx's share, USD. */
  builderFeeUsd: number;
}

/**
 * @param notionalUsd qty × fill price (perps: leveraged notional)
 * @param qty units filled
 */
export function computeFee(
  fees: FeeSchedule,
  instrument: Instrument,
  phase: "open" | "close",
  notionalUsd: number,
  _qty: number
): FeeQuote {
  const bps = (n: number) => (notionalUsd * n) / 10_000;
  switch (instrument.kind) {
    case "outcome": {
      const builder = bps(fees.outcome.builderBps);
      const venue = bps(phase === "open" ? fees.outcome.openBps : fees.outcome.closeBps);
      return { feeUsd: venue + builder, builderFeeUsd: builder };
    }
    case "token": {
      const platform = bps(fees.solana.platformBps);
      return { feeUsd: platform + fees.solana.networkFeeUsd, builderFeeUsd: platform };
    }
    case "synth":
      return { feeUsd: 0, builderFeeUsd: 0 };
    default: {
      const builder = bps(fees.phoenix.builderBps);
      return { feeUsd: bps(fees.phoenix.takerBps) + builder, builderFeeUsd: builder };
    }
  }
}
