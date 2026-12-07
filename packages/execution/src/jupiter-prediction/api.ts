import { PublicKey, VersionedTransaction } from "@solana/web3.js";

/**
 * Jupiter Prediction Market API (beta), the trading half: build buy and sell orders, claims, read
 * positions and order status, submit signed transactions. Every builder returns an UNSIGNED
 * transaction for the user's own wallet; nothing here holds a key.
 *
 * Docs: https://developers.jup.ag/docs/prediction/index.md (base https://api.jup.ag/prediction/v1).
 * Prices and USD amounts are micro USD (1_000_000 = $1); contract quantities are micro contracts
 * (1_000_000 = 1 contract) and fill in 0.01-contract steps.
 */

export const JUP_PREDICTION_URL = "https://api.jup.ag/prediction/v1";
/** Jupiter's prediction program (orders, positions, claims), read from the API's own transactions. */
export const JUP_PREDICTION_PROGRAM = new PublicKey("3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp");
/** JupUSD: what the program holds positions in. USDC deposits are swapped into it in the same transaction. */
export const JUPUSD_MINT = new PublicKey("JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD");
/** Jupiter's order authority: co-signs every order transaction before it is handed to the user. */
export const JUP_PREDICTION_COSIGNERS: readonly PublicKey[] = [new PublicKey("AJooF3xRkSx1PUC5Y9dNZHy9LMHcx5xKhPxj4iW4jepf")];
/** The API's minimum order. */
export const MIN_ORDER_USD = 5;
/** Sell quantities fill in 0.01-contract steps. */
export const CONTRACT_STEP_MICRO = 10_000n;

export type PredictionFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface PredictionOrder {
  orderPubkey: string | null;
  orderAtaPubkey: string | null;
  userPubkey: string;
  marketId: string;
  marketIdHash: string;
  positionPubkey: string;
  isBuy: boolean;
  isYes: boolean;
  contractsMicro?: string;
  contractsDecimal?: string;
  newContractsMicro?: string;
  maxBuyPriceUsd: string | null;
  minSellPriceUsd: string | null;
  orderCostUsd: string;
  newAvgPriceUsd: string;
  estimatedTotalFeeUsd: string;
  slippageBps?: number;
  maxSlippageBps?: number | null;
  externalOrderId: string | null;
}

/** What POST /orders and DELETE /positions/{pk} return. */
export interface BuiltPredictionOrder {
  transaction: VersionedTransaction;
  blockhash: string;
  lastValidBlockHeight: number;
  requiredSigners: string[];
  order: PredictionOrder;
  /** Pass unchanged to POST /execute. */
  executionContext: Record<string, unknown> | null;
  executionModel: string | null;
  raw: Record<string, unknown>;
}

export interface BuiltPredictionClaim {
  transaction: VersionedTransaction;
  blockhash: string;
  lastValidBlockHeight: number;
  position: { positionPubkey: string; marketPubkey: string; ownerPubkey: string; isYes: boolean; contractsMicro?: string; payoutAmountUsd: string };
  executionContext: Record<string, unknown> | null;
}

export interface PredictionPosition {
  pubkey: string;
  ownerPubkey: string;
  market: string;
  marketId: string;
  marketIdHash: string;
  isYes: boolean;
  contractsMicro?: string;
  contractsDecimal?: string;
  contracts: string;
  totalCostUsd: string;
  avgPriceUsd?: string;
  markPriceUsd?: string | null;
  sellPriceUsd?: string | null;
  valueUsd?: string | null;
  pnlUsd?: string | null;
  feesPaidUsd?: string;
  claimable?: boolean;
  claimed?: boolean;
  claimedUsd?: string;
  payoutUsd?: string;
  openOrders?: number;
  settlementDate?: number | null;
  marketMetadata?: { status?: string; result?: string | null; closeTime?: number; title?: string };
}

export interface PredictionOrderStatus {
  orderPubkey: string;
  /** created | partially_filled | filled | failed (the API also writes partiallyfilled). */
  status: string;
  latestEventType: string;
  latestSignature: string;
  history: {
    eventType: string;
    status: string;
    signature: string;
    fillInfo?: { filledContractsMicro?: string; avgFillPriceUsd?: string; feeUsd?: string | null; contractsMicro?: string };
  }[];
}

export class PredictionApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface JupiterPredictionApiOptions {
  apiKey?: string | null;
  baseUrl?: string;
  fetch?: PredictionFetch;
  timeoutMs?: number;
}

/** Micro units (string or number) to a plain number. Safe for amounts this API deals in (< 2^53). */
export const micro = (x: string | number | null | undefined): number => (x == null || x === "" ? NaN : Number(x) / 1e6);

export class JupiterPredictionApi {
  private readonly o: JupiterPredictionApiOptions;
  constructor(o: JupiterPredictionApiOptions = {}) {
    this.o = o;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const f = this.o.fetch ?? (globalThis.fetch as unknown as PredictionFetch);
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.o.apiKey) headers["x-api-key"] = this.o.apiKey;
    const url = `${(this.o.baseUrl ?? JUP_PREDICTION_URL).replace(/\/$/, "")}${path}`;
    const timeoutMs = this.o.timeoutMs ?? 15_000;
    const res = await Promise.race([
      f(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`jupiter prediction ${method} ${path} timed out after ${timeoutMs} ms`)), timeoutMs).unref?.()),
    ]);
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const j = (json ?? {}) as { message?: string; code?: string; error?: string };
      throw new PredictionApiError(res.status, j.code ?? null, `jupiter prediction ${method} ${path.split("?")[0]}: ${res.status} ${j.message ?? j.error ?? text.slice(0, 200)}`);
    }
    return json as T;
  }

  tradingActive(): Promise<boolean> {
    return this.call<{ trading_active?: boolean }>("GET", "/trading-status").then((r) => r.trading_active === true);
  }

  market(marketId: string): Promise<{ marketId: string; status?: string; result?: string | null; closeTime?: number | null; title?: string; pricing?: Record<string, number | null> }> {
    return this.call("GET", `/markets/${encodeURIComponent(marketId)}`);
  }

  /** Buy YES or NO contracts with `depositAmount` (atomic units of `depositMint`, USDC or JupUSD; at least $5). */
  async buildBuy(p: { owner: PublicKey | string; marketId: string; isYes: boolean; depositAmount: bigint; depositMint: PublicKey | string }): Promise<BuiltPredictionOrder> {
    return this.built(
      await this.call("POST", "/orders", {
        ownerPubkey: String(p.owner),
        marketId: p.marketId,
        isYes: p.isYes,
        isBuy: true,
        depositAmount: p.depositAmount.toString(),
        depositMint: String(p.depositMint),
      }),
    );
  }

  /** Sell `contractsMicro` (whole 0.01 steps) of a position before the market resolves. */
  async buildSell(p: { owner: PublicKey | string; positionPubkey: string; isYes: boolean; contractsMicro: bigint }): Promise<BuiltPredictionOrder> {
    return this.built(
      await this.call("POST", "/orders", {
        ownerPubkey: String(p.owner),
        positionPubkey: p.positionPubkey,
        isYes: p.isYes,
        isBuy: false,
        contractsMicro: p.contractsMicro.toString(),
      }),
    );
  }

  /** Sell every contract of a position. */
  async buildClose(p: { owner: PublicKey | string; positionPubkey: string }): Promise<BuiltPredictionOrder> {
    return this.built(await this.call("DELETE", `/positions/${encodeURIComponent(p.positionPubkey)}`, { ownerPubkey: String(p.owner) }));
  }

  /** Claim $1 per winning contract after the market resolved in the position's favour. */
  async buildClaim(p: { owner: PublicKey | string; positionPubkey: string }): Promise<BuiltPredictionClaim> {
    const r = await this.call<Record<string, unknown>>("POST", `/positions/${encodeURIComponent(p.positionPubkey)}/claim`, { ownerPubkey: String(p.owner) });
    const tx = r.transaction as string | undefined;
    const meta = r.txMeta as { blockhash: string; lastValidBlockHeight: number } | undefined;
    if (!tx || !meta) throw new Error(`jupiter prediction claim: ${(r.message as string) ?? "no transaction returned (no claim needed?)"}`);
    return {
      transaction: VersionedTransaction.deserialize(Buffer.from(tx, "base64")),
      blockhash: meta.blockhash,
      lastValidBlockHeight: meta.lastValidBlockHeight,
      position: r.position as BuiltPredictionClaim["position"],
      executionContext: ((r.execution as { context?: Record<string, unknown> } | undefined)?.context ?? null) as Record<string, unknown> | null,
    };
  }

  private built(r: Record<string, unknown>): BuiltPredictionOrder {
    const tx = r.transaction as string | null | undefined;
    const meta = r.txMeta as { blockhash: string; lastValidBlockHeight: number } | null | undefined;
    if (!tx || !meta) throw new Error("jupiter prediction: no transaction in the order response");
    const exec = r.execution as { context?: Record<string, unknown> } | undefined;
    return {
      transaction: VersionedTransaction.deserialize(Buffer.from(tx, "base64")),
      blockhash: meta.blockhash,
      lastValidBlockHeight: meta.lastValidBlockHeight,
      requiredSigners: (r.requiredSigners as string[] | undefined) ?? [],
      order: r.order as PredictionOrder,
      executionContext: exec?.context ?? null,
      executionModel: (r.executionModel as string | null | undefined) ?? null,
      raw: r,
    };
  }

  /** Submit a signed order transaction through Jupiter (it lands it and starts the keeper fill). */
  execute(signed: VersionedTransaction, context: Record<string, unknown> | null, requestId?: string): Promise<{ status: string; signature?: string | null; error?: string | null }> {
    return this.call("POST", "/execute", {
      signedTransaction: Buffer.from(signed.serialize()).toString("base64"),
      ...(context ? { context } : {}),
      ...(requestId ? { requestId } : {}),
    });
  }

  async positions(owner: PublicKey | string, filter: { marketId?: string; isYes?: boolean } = {}): Promise<PredictionPosition[]> {
    const out: PredictionPosition[] = [];
    for (let start = 0; start < 1_000; start += 100) {
      const qs = new URLSearchParams({ ownerPubkey: String(owner), start: String(start), end: String(start + 100) });
      if (filter.marketId) qs.set("marketId", filter.marketId);
      if (filter.isYes != null) qs.set("isYes", String(filter.isYes));
      const r = await this.call<{ data: PredictionPosition[]; pagination?: { hasNext?: boolean } }>("GET", `/positions?${qs}`);
      out.push(...(r.data ?? []));
      if (!r.pagination?.hasNext) break;
    }
    return out;
  }

  position(positionPubkey: string): Promise<PredictionPosition> {
    return this.call("GET", `/positions/${encodeURIComponent(positionPubkey)}`);
  }

  orderStatus(orderPubkey: string): Promise<PredictionOrderStatus> {
    return this.call("GET", `/orders/status/${encodeURIComponent(orderPubkey)}`);
  }
}

/** Contracts (a decimal) to micro contracts, rounded DOWN to the 0.01 step the venue fills in. */
export function contractsToMicro(contracts: number): bigint {
  if (!(contracts > 0) || !Number.isFinite(contracts)) return 0n;
  const raw = BigInt(Math.floor(contracts * 1e6 + 1e-6));
  return (raw / CONTRACT_STEP_MICRO) * CONTRACT_STEP_MICRO;
}

/** A position's contracts in micro units (prefers the exact field; the legacy one is floored). */
export function positionMicro(p: Pick<PredictionPosition, "contractsMicro" | "contracts">): bigint {
  if (p.contractsMicro != null && p.contractsMicro !== "") return BigInt(p.contractsMicro);
  return BigInt(Math.floor(Number(p.contracts || 0))) * 1_000_000n;
}
