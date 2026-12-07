import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction, type AddressLookupTableAccount } from "@solana/web3.js";
import type { Level } from "@jinx/strategy";
import { DEFAULT_ALLOWED_PROGRAMS, PROGRAMS } from "../solana/programs.ts";

/**
 * Phoenix (Ellipsis Labs) perps on Solana: shared helpers for the executor and the live service.
 *
 * Phoenix's official SDK (`@ellipsis-labs/rise`) speaks `@solana/kit` instructions; Jinx signs
 * `@solana/web3.js` transactions through the user's Privy wallet. `toWeb3Instruction` bridges the
 * two (the account roles map 1:1), and `compileV0` builds the transaction the user's wallet signs.
 */

export const PHOENIX_API_URL = "https://perp-api.phoenix.trade";

/** Programs a Phoenix order, deposit or onboarding transaction calls (for the signer's allow-list). */
export const PHOENIX_PROGRAMS = {
  /** Phoenix perps ("Eternal"). */
  phoenix: new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"),
  /** Flight: builder-fee routing in front of Phoenix order instructions. */
  flight: new PublicKey("F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W"),
  /** Ember: USDC into Phoenix's canonical collateral token and back. */
  ember: new PublicKey("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy"),
  flicker: new PublicKey("FLickryJ5sBSyBRj7sSzMnsP93jvPxEqNKjvG49q9CEU"),
} as const;

/** A `@solana/kit` instruction as the Rise SDK returns it (structural, so no kit import is needed). */
export interface KitInstruction {
  programAddress: string;
  accounts?: readonly { address: string; role: number }[];
  data?: Uint8Array | readonly number[];
}

/** kit AccountRole: 0 readonly, 1 writable, 2 readonly signer, 3 writable signer. */
export function toWeb3Instruction(ix: KitInstruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    keys: (ix.accounts ?? []).map((a) => ({ pubkey: new PublicKey(a.address), isSigner: a.role >= 2, isWritable: (a.role & 1) === 1 })),
    data: Buffer.from(ix.data ?? []),
  });
}

/** The API's JSON instruction shape (`/v1/exchange/build-register-ixs`). */
export interface ApiInstruction {
  programId: string;
  keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: number[];
}

export function apiToWeb3Instruction(ix: ApiInstruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: Buffer.from(ix.data),
  });
}

export function compileV0(payer: PublicKey, instructions: TransactionInstruction[], blockhash: string, luts: AddressLookupTableAccount[] = []): VersionedTransaction {
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions }).compileToV0Message(luts);
  return new VersionedTransaction(msg);
}

/* ------------------------------------------------------------------ */
/* Trader state (GET /v1/trader/state/{authority})                      */
/* ------------------------------------------------------------------ */

export interface PhoenixPosition {
  symbol: string;
  subaccountIndex: number;
  /** Signed base units (negative = short). */
  qty: number;
  side: "long" | "short";
  entryPrice: number | null;
  liquidationPrice: number | null;
  /** Venue-side take-profit / stop-loss trigger prices on this position, when set. */
  triggers: number[];
}

export interface PhoenixTraderState {
  authority: string;
  /** "uninitialized" until the wallet is registered with Phoenix. */
  state: string;
  /** Market orders are accepted right now (registered and activated). */
  canTrade: boolean;
  /** USDC in the cross-margin account (subaccount 0), free to fund new isolated positions. */
  crossCollateralUsd: number;
  /** USDC withdrawable from subaccount 0. */
  withdrawableUsd: number;
  /** Portfolio value across subaccounts (collateral + unrealized P&L). */
  portfolioUsd: number;
  positions: PhoenixPosition[];
}

type Ui = { value?: number; decimals?: number; ui?: string } | undefined;
const ui = (x: Ui): number | null => (x?.ui != null && Number.isFinite(Number(x.ui)) ? Number(x.ui) : null);

interface RawSubaccount {
  subaccountIndex: number;
  collateral?: string;
  margin?: {
    withdrawableQuoteCollateral?: Ui;
    portfolioValue?: Ui;
    positions?: Record<string, { liquidationPrice?: Ui }>;
  };
  positions?: {
    symbol: string;
    basePositionLots: string;
    entryPriceUsd?: string;
    takeProfitTriggers?: unknown[];
    stopLossTriggers?: unknown[];
    conditionalTakeProfitTriggers?: { trigger?: { triggerPriceTicks?: string }; status?: string }[];
    conditionalStopLossTriggers?: { trigger?: { triggerPriceTicks?: string }; status?: string }[];
  }[];
}

export interface RawTraderState {
  authority: string;
  snapshot?: {
    capabilities?: { state?: string; capabilities?: { placeMarketOrder?: { immediate?: boolean } } };
    subaccounts?: RawSubaccount[];
  };
}

/** A market's lot and tick grid (from `/v1/view/exchange/markets`). */
export interface PhoenixMarketParams {
  tickSize: number;
  baseLotsDecimals: number;
}

/** Ticks → USD on a market's grid (same as the SDK's `ticksToUsdWithMarketParams`). */
export function ticksToUsd(t: number, m: PhoenixMarketParams): number {
  const d = m.baseLotsDecimals;
  return d >= 0 ? (t * m.tickSize * 10 ** d) / 1e6 : (t * m.tickSize) / (10 ** -d * 1e6);
}

/**
 * Parse a trader-state snapshot. Position sizes come in base lots; the market's `baseLotsDecimals`
 * turns them into units (SOL: 2 → 1061 lots = 10.61 SOL).
 */
export function parseTraderState(raw: RawTraderState, marketOf: (symbol: string) => PhoenixMarketParams | null): PhoenixTraderState {
  const caps = raw.snapshot?.capabilities;
  const subs = raw.snapshot?.subaccounts ?? [];
  const cross = subs.find((s) => s.subaccountIndex === 0);
  const positions: PhoenixPosition[] = [];
  let portfolio = 0;
  for (const s of subs) {
    portfolio += ui(s.margin?.portfolioValue) ?? 0;
    for (const p of s.positions ?? []) {
      const m = marketOf(p.symbol);
      const lots = Number(p.basePositionLots);
      if (m == null || !Number.isFinite(lots) || lots === 0) continue;
      const qty = lots / 10 ** m.baseLotsDecimals;
      const trig = [...(p.conditionalTakeProfitTriggers ?? []), ...(p.conditionalStopLossTriggers ?? [])]
        .map((t) => ticksToUsd(Number(t.trigger?.triggerPriceTicks), m))
        .filter((n) => Number.isFinite(n) && n > 0);
      positions.push({
        symbol: p.symbol,
        subaccountIndex: s.subaccountIndex,
        qty,
        side: qty > 0 ? "long" : "short",
        entryPrice: p.entryPriceUsd != null && Number(p.entryPriceUsd) > 0 ? Number(p.entryPriceUsd) : null,
        liquidationPrice: ui(s.margin?.positions?.[p.symbol]?.liquidationPrice),
        triggers: trig,
      });
    }
  }
  return {
    authority: raw.authority,
    state: caps?.state ?? "unknown",
    canTrade: caps?.capabilities?.placeMarketOrder?.immediate === true,
    crossCollateralUsd: cross?.collateral != null ? Number(cross.collateral) / 1e6 : 0,
    withdrawableUsd: ui(cross?.margin?.withdrawableQuoteCollateral) ?? 0,
    portfolioUsd: portfolio,
    positions,
  };
}

/* ------------------------------------------------------------------ */
/* Exit levels                                                          */
/* ------------------------------------------------------------------ */

/**
 * Strategy exit level → absolute trigger price. `pct` is a favourable (TP) / adverse (SL) price move
 * from `ref`; `positionPct` is gain/loss on the margin, so the price move is positionPct / leverage.
 */
export function phoenixLevelToPrice(level: Level, ref: number, isLong: boolean, kind: "tp" | "sl", leverage = 1): number {
  if ("price" in level) return level.price;
  if ("prob" in level) return level.prob;
  if ("mcap" in level) throw new Error("market-cap levels apply to Solana tokens only");
  const move = "pct" in level ? level.pct : level.positionPct / Math.max(1, leverage);
  const up = (kind === "tp") === isLong;
  return ref * (1 + ((up ? 1 : -1) * move) / 100);
}

/** Phoenix fills for one transaction (`/v1/trader/{authority}/trades-history`). */
export interface PhoenixFill {
  signature: string;
  marketSymbol: string;
  baseLotsDelta: string;
  price: string;
  fees: string;
  realizedPnl?: string;
}

/* ------------------------------------------------------------------ */
/* Inspection before signing                                            */
/* ------------------------------------------------------------------ */

/** Phoenix's onboarder: co-signs (and pays for its side of) a new wallet's registration. */
export const PHOENIX_ONBOARDER = new PublicKey("EzkM8YbCkBLaCqX2cdxtMyxfTLpKui3mWQWnhe5w2P4Z");

/** What Jinx's signer policy must allow for Phoenix: the swap set plus Phoenix, Flight and Ember. */
export const PHOENIX_ALLOWED_PROGRAMS: readonly PublicKey[] = [...DEFAULT_ALLOWED_PROGRAMS, PHOENIX_PROGRAMS.phoenix, PHOENIX_PROGRAMS.flight, PHOENIX_PROGRAMS.ember];

/**
 * Checks a Phoenix transaction before the user's wallet signs it: the user pays and is the only
 * signer (Phoenix's onboarder may co-sign a registration), and every top-level instruction is Compute
 * Budget, an idempotent token-account creation, or Phoenix / Flight / Ember. No direct SOL or token
 * transfers: money only moves inside Phoenix's own programs, between the user's own accounts.
 */
export function inspectPhoenixTransaction(tx: VersionedTransaction, authority: string): { ok: boolean; violations: string[] } {
  const v: string[] = [];
  const msg = tx.message;
  const keys = msg.staticAccountKeys;
  if (keys[0]?.toBase58() !== authority) v.push("the fee payer is not the user's wallet");
  for (const k of keys.slice(0, msg.header.numRequiredSignatures)) {
    const s = k.toBase58();
    if (s !== authority && !k.equals(PHOENIX_ONBOARDER)) v.push(`unexpected signer ${s}`);
  }
  if (msg.addressTableLookups.length) v.push("uses address lookup tables");
  const venue = [PHOENIX_PROGRAMS.phoenix, PHOENIX_PROGRAMS.flight, PHOENIX_PROGRAMS.ember];
  for (const ix of msg.compiledInstructions) {
    const p = keys[ix.programIdIndex];
    if (!p) {
      v.push("instruction with an unknown program");
      continue;
    }
    if (p.equals(PROGRAMS.computeBudget) || venue.some((x) => x.equals(p))) continue;
    if (p.equals(PROGRAMS.associatedToken) && ix.data.length === 1 && ix.data[0] === 1) continue;
    v.push(`instruction to ${p.toBase58()} is not allowed in a Phoenix transaction`);
  }
  return { ok: v.length === 0, violations: v };
}
