import { z } from "zod";

/**
 * Instruments: everything a strategy can trade, identified unambiguously.
 *
 * Jinx trades two kinds: Phoenix perps (`perp`; stocks, commodities and FX are perps with their
 * own `assetClass`) and Jupiter prediction outcomes (`outcome`). The other kinds and venues stay
 * in the schema only so older saved strategies still load; `scopeProblems` refuses them for trading.
 */

export const AssetClass = z.enum(["crypto", "equity", "commodity", "fx", "index", "other"]);
export type AssetClass = z.infer<typeof AssetClass>;

/** Base58 SPL mint address. Tickers are ambiguous on Solana; mints are not. */
export const SolanaMint = z
  .string()
  .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "must be a base58 Solana mint address");

/**
 * A perpetual future. Phoenix (Solana) is Jinx's perps venue: crypto, stocks, commodities and FX
 * perps, all margined in USDC. `hyperliquid` remains only so older saved strategies still parse.
 */
export const PerpInstrument = z.object({
  kind: z.literal("perp"),
  venue: z.enum(["phoenix", "hyperliquid"]).default("phoenix"),
  dex: z.string().min(1).optional().describe("Legacy field from older strategies; never set for Phoenix"),
  symbol: z.string().min(1).describe("Market symbol as Phoenix lists it, e.g. SOL, BTC, NVDA, GOLD"),
  assetClass: AssetClass.default("crypto"),
});

/** Legacy: a spot pair from older strategies (not traded). */
export const SpotInstrument = z.object({
  kind: z.literal("spot"),
  venue: z.literal("hyperliquid"),
  symbol: z.string().min(1).describe("Spot pair, e.g. HYPE/USDC"),
  assetClass: AssetClass.default("crypto"),
});

/** Legacy: a Solana token from older strategies (watch-only; not traded). */
export const TokenInstrument = z.object({
  kind: z.literal("token"),
  chain: z.literal("solana"),
  mint: SolanaMint,
  symbol: z.string().min(1).optional().describe("Display only; the mint is the identity"),
  quote: z.enum(["SOL", "USDC"]).default("SOL"),
  route: z
    .enum(["auto", "jupiter", "pumpfun", "meteora", "raydium"])
    .default("auto")
    .describe("Legacy field from older strategies"),
  assetClass: AssetClass.default("crypto"),
});

/** A single outcome of a prediction market (Jupiter Prediction; Polymarket for watch-only odds). Prices are probabilities 0–1. */
export const OutcomeInstrument = z.object({
  kind: z.literal("outcome"),
  venue: z.enum(["hyperliquid", "jupiter", "polymarket"]).describe("polymarket: watch-only odds (signals), not tradable yet"),
  market: z.string().min(1).describe("Venue market id"),
  outcome: z.string().min(1).describe("Outcome to hold, e.g. YES or NO"),
  question: z.string().optional().describe("Display only"),
});

/**
 * Legacy: a synthetic perp from older strategies (not traded).
 */
export const SynthInstrument = z.object({
  kind: z.literal("synth"),
  venue: z.literal("papertrade"),
  symbol: z.enum(["BTC", "ETH"]),
  assetClass: AssetClass.default("crypto"),
});

export const Instrument = z.discriminatedUnion("kind", [
  PerpInstrument,
  SpotInstrument,
  TokenInstrument,
  OutcomeInstrument,
  SynthInstrument,
]);

/** Instruments a plain `open` action may trade. */
export const TradableInstrument = z.discriminatedUnion("kind", [
  PerpInstrument,
  SpotInstrument,
  TokenInstrument,
  OutcomeInstrument,
  SynthInstrument,
]);

export type PerpInstrument = z.infer<typeof PerpInstrument>;
export type SpotInstrument = z.infer<typeof SpotInstrument>;
export type TokenInstrument = z.infer<typeof TokenInstrument>;
export type OutcomeInstrument = z.infer<typeof OutcomeInstrument>;
export type SynthInstrument = z.infer<typeof SynthInstrument>;
export type Instrument = z.infer<typeof Instrument>;
export type TradableInstrument = z.infer<typeof TradableInstrument>;

/** Canonical, stable key for an instrument, used for positions and idempotency. */
export function instrumentKey(i: Instrument): string {
  switch (i.kind) {
    case "perp":
      return i.venue === "hyperliquid" ? `hl:perp:${i.dex ? `${i.dex}:` : ""}${i.symbol}` : `phx:perp:${i.symbol}`;
    case "spot":
      return `hl:spot:${i.symbol}`;
    case "token":
      return `sol:token:${i.mint}`;
    case "outcome":
      return `${i.venue === "hyperliquid" ? "hl" : i.venue === "polymarket" ? "pm" : "jup"}:outcome:${i.market}:${i.outcome}`;
    case "synth":
      return `papertrade:synth:${i.symbol}`;
  }
}

/** Short human label for UIs and logs. */
export function instrumentLabel(i: Instrument): string {
  switch (i.kind) {
    case "perp":
      return `${i.symbol}-PERP`;
    case "spot":
      return i.symbol;
    case "token":
      return i.symbol ? `$${i.symbol}` : `${i.mint.slice(0, 4)}…${i.mint.slice(-4)}`;
    case "outcome":
      return `${i.outcome} · ${i.question ?? i.market}`;
    case "synth":
      return `${i.symbol} (retired)`;
  }
}

/** Instruments that can only be bought (no shorting): spot, tokens, outcome shares. */
export function isLongOnly(i: Instrument): boolean {
  return i.kind === "spot" || i.kind === "token" || i.kind === "outcome";
}
