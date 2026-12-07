import { PublicKey, type AccountInfo, type VersionedTransaction } from "@solana/web3.js";
import type { ExecutionResult, Executor, OrderRequest } from "../types.ts";
import type { InspectRpc } from "../solana/inspect.ts";
import { USDC_MINT } from "../solana/programs.ts";
import type { Signer } from "../solana/signer.ts";
import {
  contractsToMicro,
  JUPUSD_MINT,
  micro,
  MIN_ORDER_USD,
  PredictionApiError,
  positionMicro,
  type BuiltPredictionOrder,
  type JupiterPredictionApi,
  type PredictionOrderStatus,
  type PredictionPosition,
} from "./api.ts";
import { inspectPredictionTransaction, type PredictionExpectation, type PredictionInspectReport } from "./inspect.ts";

export interface PredictionRpc extends InspectRpc {
  getAccountInfo(key: PublicKey): Promise<AccountInfo<Buffer> | null>;
  /** The user's balance of `mint` in atomic units (all token accounts). */
  tokenBalance(owner: PublicKey, mint: PublicKey): Promise<bigint>;
  /** Fallback when Jupiter's /execute is unavailable (claims, mostly). */
  sendRawTransaction?(raw: Uint8Array, opts?: { skipPreflight?: boolean; maxRetries?: number }): Promise<string>;
  confirmTransaction?(
    strategy: { signature: string; blockhash: string; lastValidBlockHeight: number },
    commitment?: "confirmed" | "finalized",
  ): Promise<{ value: { err: unknown } }>;
}

export interface JupiterPredictionExecutorConfig {
  api: JupiterPredictionApi;
  /** The user's Solana trading wallet (Privy in production). */
  signer: Signer;
  rpc: PredictionRpc;
  /** Build and inspect only; never sign or send. */
  dryRun?: boolean;
  /** How long to wait for Jupiter's keeper to fill an order. Default 60 s. */
  fillTimeoutMs?: number;
  /** Between order-status polls. Default 1.5 s. */
  pollMs?: number;
  maxPriorityFeeLamports?: number;
  /** Durable record of sent orders by clientId: a restart never sends the same order twice. */
  sentStore?: { get(clientId: string): string | null; set(clientId: string, signature: string): void };
  onBuilt?: (b: { clientId: string; kind: "buy" | "sell" | "claim"; report: PredictionInspectReport }) => void;
  log?: (m: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** What a market looks like to the executor right now (from the position or the market). */
type MarketState = "open" | "closed" | "won" | "lost" | "claimed" | "cancelled";

/**
 * Engine `Executor` for Jupiter prediction markets (instrument `outcome`, venue `jupiter`), signed by
 * the user's own Solana trading wallet:
 *
 *  - open (buy YES or NO with a USD amount): pays in JupUSD when the wallet holds enough, otherwise
 *    USDC (swapped to JupUSD inside the same transaction); market orders only, the API caps the price;
 *  - close: sells the contracts while the market is open (all of them through DELETE /positions when
 *    the close is (nearly) the whole position); after the market resolves it claims a win ($1 per
 *    contract, no fee), books a loss at $0, and books a win Jupiter already claimed for the user;
 *  - every transaction goes through `inspectPredictionTransaction` before the wallet signs it, is
 *    submitted through Jupiter's /execute, and the result is the keeper's actual fill.
 */
export class JupiterPredictionExecutor implements Executor {
  readonly mode = "live" as const;
  private readonly cfg: JupiterPredictionExecutorConfig;
  private readonly sent = new Map<string, string>();
  constructor(cfg: JupiterPredictionExecutorConfig) {
    this.cfg = cfg;
  }

  get owner(): PublicKey {
    return this.cfg.signer.publicKey;
  }

  private sleep(ms: number) {
    return this.cfg.sleep ? this.cfg.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms));
  }

  async execute(req: OrderRequest, _now: number): Promise<ExecutionResult> {
    try {
      const i = req.instrument;
      if (i.kind !== "outcome" || i.venue !== "jupiter") return { status: "rejected", reason: `JupiterPredictionExecutor cannot trade ${i.kind}` };
      const side = yesNo(i.outcome);
      if (side == null) return { status: "rejected", reason: `a Jupiter prediction outcome is YES or NO, not ${i.outcome}` };
      const already = this.sent.get(req.clientId) ?? this.cfg.sentStore?.get(req.clientId) ?? null;
      if (already) return { status: "rejected", reason: `duplicate: ${req.clientId} already sent as ${already}` };
      if (req.phase === "open") {
        if (req.side !== "buy") return { status: "rejected", reason: "prediction outcomes can only be bought" };
        return await this.buy(req, i.market, side === "YES");
      }
      return await this.close(req, i.market, side === "YES");
    } catch (e) {
      if (e instanceof PredictionApiError && /buyers|liquidity|try again/i.test(e.message)) return { status: "rejected", reason: e.message, retry: true };
      if (e instanceof PredictionApiError && e.code === "unsupported_region") return { status: "rejected", reason: "Jupiter doesn't take prediction orders from this server's region" };
      return { status: "rejected", reason: e instanceof Error ? e.message : String(e) };
    }
  }

  /* ---------------- buy ---------------- */

  private async buy(req: OrderRequest, marketId: string, isYes: boolean): Promise<ExecutionResult> {
    if (req.order?.type === "limit") return { status: "rejected", reason: "Jupiter prediction orders are market orders (Jupiter caps the price); use a market order" };
    const usd = req.notionalUsd;
    if (!(usd != null && usd > 0)) return { status: "rejected", reason: "a prediction buy needs a USD amount" };
    if (usd < MIN_ORDER_USD) return { status: "rejected", reason: `Jupiter's smallest prediction order is $${MIN_ORDER_USD}` };
    const amount = BigInt(Math.floor(usd * 1e6));
    // JupUSD first (what sells and claims pay out), USDC otherwise.
    const [jup, usdc] = await Promise.all([
      this.cfg.rpc.tokenBalance(this.owner, JUPUSD_MINT).catch(() => 0n),
      this.cfg.rpc.tokenBalance(this.owner, USDC_MINT).catch(() => 0n),
    ]);
    const mint = jup >= amount ? JUPUSD_MINT : usdc >= amount ? USDC_MINT : null;
    if (!mint) return { status: "rejected", reason: `not enough USDC in the trading wallet: needs $${usd.toFixed(2)}, has $${(Number(usdc) / 1e6).toFixed(2)}${jup > 0n ? ` (and $${(Number(jup) / 1e6).toFixed(2)} JupUSD)` : ""}` };

    const before = await this.heldPosition(marketId, isYes);
    const built = await this.cfg.api.buildBuy({ owner: this.owner, marketId, isYes, depositAmount: amount, depositMint: mint });
    if (built.order.marketId !== marketId) return { status: "rejected", reason: `Jupiter built an order for ${built.order.marketId}, not ${marketId}` };
    const maxSlip = req.order?.maxSlippageBps;
    if (maxSlip != null && (built.order.slippageBps ?? 0) > maxSlip) return { status: "rejected", reason: `price impact ${built.order.slippageBps} bps above max ${maxSlip} bps`, retry: true };
    const report = await this.inspect(req.clientId, "buy", built, {
      kind: "buy",
      isYes,
      marketIdHash: built.order.marketIdHash,
      position: built.order.positionPubkey,
      order: built.order.orderPubkey,
      orderAta: built.order.orderAtaPubkey,
      // USDC is swapped into JupUSD first: the order deposits what the swap returns (about 1:1).
      maxDeposit: mint.equals(USDC_MINT) ? (amount * 101n) / 100n : amount,
      ...(mint.equals(USDC_MINT) ? { maxSwapIn: amount } : {}),
    });
    if (!report.ok) return { status: "rejected", reason: `prediction order failed inspection: ${report.violations.join("; ")}` };
    if (this.cfg.dryRun) return { status: "pending", reason: "dry run: order built and inspected, not signed" };

    const sig = await this.signAndExecute(req.clientId, built.transaction, built.executionContext, built.blockhash, built.lastValidBlockHeight);
    const fill = await this.awaitFill(built.order.orderPubkey);
    const after = await this.heldPosition(marketId, isYes).catch(() => null);
    let qty = fill?.qty ?? 0;
    let price = fill?.price ?? 0;
    // No fill info: what the position gained is what was bought.
    if (!(qty > 0) && after) {
      qty = micro(positionMicro(after).toString()) - (before ? micro(positionMicro(before).toString()) : 0);
      const cost = micro(after.totalCostUsd) - (before ? micro(before.totalCostUsd) : 0);
      price = qty > 0 ? cost / qty : 0;
    }
    if (!(qty > 0) || !(price > 0)) {
      if (fill?.final || !fill) return { status: "rejected", reason: `Jupiter didn't fill the order (${fill?.status ?? "no status"}; ${sig}); the deposit stays in the wallet` };
      return { status: "pending", reason: `order ${sig} sent; Jupiter hasn't filled it yet` };
    }
    const feeUsd = fill?.feeUsd ?? micro(built.order.estimatedTotalFeeUsd);
    const mark = micro(after?.markPriceUsd ?? null);
    this.cfg.log?.(`bought ${qty} ${isYes ? "YES" : "NO"} of ${marketId} at ${price.toFixed(4)} (${sig})`);
    return {
      status: "filled",
      qty,
      price,
      markPrice: Number.isFinite(mark) && mark > 0 ? mark : price,
      feeUsd: Number.isFinite(feeUsd) ? feeUsd : 0,
      builderFeeUsd: 0,
      venueId: built.order.positionPubkey,
      slippageBps: built.order.slippageBps ?? 0,
    };
  }

  /* ---------------- close: sell, claim or book the result ---------------- */

  private async close(req: OrderRequest, marketId: string, isYes: boolean): Promise<ExecutionResult> {
    const pos = req.position?.venueId ? await this.cfg.api.position(req.position.venueId).catch(() => null) : null;
    const p = pos ?? (await this.heldPosition(marketId, isYes));
    const want = req.qty ?? 0;
    if (!p) return { status: "rejected", reason: `no ${isYes ? "YES" : "NO"} position in ${marketId} in the wallet` };
    const state = marketState(p);
    switch (state) {
      case "won":
        if (p.claimable) return this.claim(req, p, want);
        // Resolved in its favour but not claimable yet: the payout is certain, so the run books it now
        // and the claim sweep (or Jupiter itself, after 24 hours) collects it once it opens.
        this.cfg.log?.(`${p.marketId} won; its claim opens later and is collected then`);
        return { status: "filled", qty: want || micro(positionMicro(p).toString()), price: 1, markPrice: 1, feeUsd: 0, builderFeeUsd: 0, slippageBps: 0 };
      case "claimed":
        // Jupiter's keeper claims a win for the user after 24 hours: the money is already in the wallet.
        return { status: "filled", qty: want || micro(positionMicro(p).toString()), price: 1, markPrice: 1, feeUsd: 0, builderFeeUsd: 0, slippageBps: 0 };
      case "lost":
        return { status: "filled", qty: want || micro(positionMicro(p).toString()), price: 0, markPrice: 0, feeUsd: 0, builderFeeUsd: 0, slippageBps: 0 };
      case "cancelled": {
        // A cancelled market refunds the position at cost.
        const px = micro(p.avgPriceUsd ?? null);
        const price = Number.isFinite(px) && px > 0 ? px : (req.position?.entryPrice ?? 0);
        return { status: "filled", qty: want || micro(positionMicro(p).toString()), price, markPrice: price, feeUsd: 0, builderFeeUsd: 0, slippageBps: 0 };
      }
      case "closed":
        return { status: "rejected", reason: "the market has closed and waits for its result; it is settled when the result is in", retry: true };
      case "open":
        return this.sell(req, p, want, isYes);
    }
  }

  private async sell(req: OrderRequest, p: PredictionPosition, want: number, isYes: boolean): Promise<ExecutionResult> {
    const held = positionMicro(p);
    if (held <= 0n) return { status: "rejected", reason: "nothing left to sell in the wallet" };
    let qtyMicro = contractsToMicro(want);
    // Never more than is there; (nearly) everything sells everything, dust included.
    const all = qtyMicro >= held || qtyMicro * 100n >= held * 98n;
    if (all) qtyMicro = held;
    if (qtyMicro <= 0n) return { status: "rejected", reason: "the amount to sell rounds to zero (Jupiter sells in 0.01-contract steps)" };
    const built = all
      ? await this.cfg.api.buildClose({ owner: this.owner, positionPubkey: p.pubkey })
      : await this.cfg.api.buildSell({ owner: this.owner, positionPubkey: p.pubkey, isYes, contractsMicro: qtyMicro });
    const report = await this.inspect(req.clientId, "sell", built, {
      kind: "sell",
      isYes,
      marketIdHash: p.marketIdHash,
      position: p.pubkey,
      order: built.order.orderPubkey,
      orderAta: built.order.orderAtaPubkey,
      maxContractsMicro: all ? held : qtyMicro,
    });
    if (!report.ok) return { status: "rejected", reason: `prediction sell failed inspection: ${report.violations.join("; ")}` };
    if (this.cfg.dryRun) return { status: "pending", reason: "dry run: sell built and inspected, not signed" };
    const sig = await this.signAndExecute(req.clientId, built.transaction, built.executionContext, built.blockhash, built.lastValidBlockHeight);
    const fill = await this.awaitFill(built.order.orderPubkey);
    if (!fill || !(fill.qty > 0)) {
      if (fill?.final) return { status: "rejected", reason: `Jupiter couldn't sell (${fill.status}; ${sig})`, retry: true };
      return { status: "pending", reason: `sell ${sig} sent; Jupiter hasn't filled it yet` };
    }
    this.cfg.log?.(`sold ${fill.qty} ${isYes ? "YES" : "NO"} of ${p.marketId} at ${fill.price.toFixed(4)} (${sig})`);
    const feeUsd = fill.feeUsd ?? micro(built.order.estimatedTotalFeeUsd);
    return { status: "filled", qty: fill.qty, price: fill.price, markPrice: fill.price, feeUsd: Number.isFinite(feeUsd) ? feeUsd : 0, builderFeeUsd: 0, slippageBps: built.order.slippageBps ?? 0 };
  }

  private async claim(req: OrderRequest, p: PredictionPosition, want: number): Promise<ExecutionResult> {
    let r: Awaited<ReturnType<JupiterPredictionExecutor["claimPosition"]>>;
    try {
      r = await this.claimPosition(p, req.clientId);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      // Some markets pay out by themselves: nothing to claim, the money is in the wallet.
      if (/no claim/i.test(m)) return { status: "filled", qty: want || micro(positionMicro(p).toString()), price: 1, markPrice: 1, feeUsd: 0, builderFeeUsd: 0, slippageBps: 0 };
      return { status: "rejected", reason: `couldn't claim yet: ${m}`, retry: true };
    }
    if (r.status !== "claimed" && r.status !== "dry_run") return { status: "rejected", reason: r.reason, retry: true };
    if (r.status === "dry_run") return { status: "pending", reason: "dry run: claim built and inspected, not signed" };
    return { status: "filled", qty: want || r.contracts, price: 1, markPrice: 1, feeUsd: 0, builderFeeUsd: 0, slippageBps: 0 };
  }

  /**
   * Claim one winning position ($1 a contract, no fee). Used by closes after resolution and by the
   * auto-claim sweep. Inspected like every order before the wallet signs.
   */
  async claimPosition(p: PredictionPosition, clientId = `claim:${p.pubkey}`): Promise<{ status: "claimed"; signature: string; contracts: number; payoutUsd: number } | { status: "dry_run" | "failed"; reason: string; contracts: number }> {
    const contracts = micro(positionMicro(p).toString());
    const built = await this.cfg.api.buildClaim({ owner: this.owner, positionPubkey: p.pubkey });
    const report = await inspectPredictionTransaction(built.transaction, {
      user: this.owner,
      expect: { kind: "claim", position: p.pubkey, market: built.position.marketPubkey ?? null },
      rpc: this.cfg.rpc,
      maxPriorityFeeLamports: this.cfg.maxPriorityFeeLamports ?? 1_000_000,
    });
    this.cfg.onBuilt?.({ clientId, kind: "claim", report });
    if (!report.ok) return { status: "failed", reason: `claim failed inspection: ${report.violations.join("; ")}`, contracts };
    if (this.cfg.dryRun) return { status: "dry_run", reason: "dry run", contracts };
    const sig = await this.signAndExecute(clientId, built.transaction, built.executionContext, built.blockhash, built.lastValidBlockHeight);
    const payoutUsd = micro(built.position.payoutAmountUsd);
    this.cfg.log?.(`claimed $${payoutUsd.toFixed(2)} from ${p.marketId} (${sig})`);
    return { status: "claimed", signature: sig, contracts, payoutUsd };
  }

  /** The wallet's winning positions not claimed yet. */
  async claimable(): Promise<PredictionPosition[]> {
    return (await this.cfg.api.positions(this.owner)).filter((p) => p.claimable === true && p.claimed !== true);
  }

  /* ---------------- shared ---------------- */

  private async heldPosition(marketId: string, isYes: boolean): Promise<PredictionPosition | null> {
    const ps = await this.cfg.api.positions(this.owner, { marketId, isYes });
    return ps.find((p) => p.marketId === marketId && p.isYes === isYes && positionMicro(p) > 0n) ?? ps.find((p) => p.marketId === marketId && p.isYes === isYes) ?? null;
  }

  private async inspect(clientId: string, kind: "buy" | "sell", built: BuiltPredictionOrder, expect: PredictionExpectation): Promise<PredictionInspectReport> {
    const report = await inspectPredictionTransaction(built.transaction, {
      user: this.owner,
      expect,
      rpc: this.cfg.rpc,
      maxPriorityFeeLamports: this.cfg.maxPriorityFeeLamports ?? 1_000_000,
    });
    this.cfg.onBuilt?.({ clientId, kind, report });
    return report;
  }

  /** Sign with the user's wallet, then submit through Jupiter (or the RPC when /execute is unavailable). */
  private async signAndExecute(clientId: string, tx: VersionedTransaction, context: Record<string, unknown> | null, blockhash: string, lastValidBlockHeight: number): Promise<string> {
    const cosigned = tx.signatures.map((s) => Uint8Array.from(s));
    const signed = await this.cfg.signer.signTransaction(tx);
    // Jupiter's authority signed before us; a signer that only returns its own signature must not drop it
    // (the message is byte-identical, so the co-signature is still valid).
    for (let i = 1; i < cosigned.length; i++) if (cosigned[i]!.some((b) => b !== 0) && !signed.signatures[i]?.some((b) => b !== 0)) signed.signatures[i] = cosigned[i]!;
    if (!signed.signatures[0]?.some((b) => b !== 0)) throw new Error("the wallet returned the transaction unsigned");
    let sig: string | null = null;
    try {
      const r = await this.cfg.api.execute(signed, context, clientId.slice(0, 64));
      if (r.status !== "Success") throw new Error(`Jupiter couldn't land the transaction: ${r.error ?? r.status}`);
      sig = r.signature ?? null;
    } catch (e) {
      // Jupiter refused it outright: only fall back to our own RPC when /execute itself is down.
      if (!(e instanceof PredictionApiError && e.status >= 500) || !this.cfg.rpc.sendRawTransaction || !this.cfg.rpc.confirmTransaction) throw e;
      sig = await this.cfg.rpc.sendRawTransaction(signed.serialize(), { skipPreflight: false, maxRetries: 3 });
      const conf = await this.cfg.rpc.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
      if (conf.value.err) throw new Error(`transaction ${sig} failed: ${JSON.stringify(conf.value.err)}`);
    }
    sig ??= "unknown";
    this.sent.set(clientId, sig);
    this.cfg.sentStore?.set(clientId, sig);
    return sig;
  }

  /**
   * Follow the order until the keeper is done with it: filled, failed, or closed after a partial fill.
   * Null when the order can't be followed (no order account).
   */
  private async awaitFill(orderPubkey: string | null): Promise<{ qty: number; price: number; feeUsd: number | null; status: string; final: boolean } | null> {
    if (!orderPubkey) return null;
    const deadline = Date.now() + (this.cfg.fillTimeoutMs ?? 60_000);
    let last: PredictionOrderStatus | null = null;
    while (Date.now() < deadline) {
      await this.sleep(this.cfg.pollMs ?? 1_500);
      last = await this.cfg.api.orderStatus(orderPubkey).catch(() => last);
      if (!last) continue;
      const st = last.status.replace(/_/g, "").toLowerCase();
      const final = st === "filled" || st === "failed" || last.latestEventType === "order_closed";
      if (final) return { ...fillOf(last), status: last.status, final: true };
    }
    return last ? { ...fillOf(last), status: last.status, final: false } : null;
  }
}

/** Sum of the fills in an order's history. */
export function fillOf(s: PredictionOrderStatus): { qty: number; price: number; feeUsd: number | null } {
  let qty = 0;
  let cost = 0;
  let fee: number | null = null;
  for (const h of s.history ?? []) {
    const f = h.fillInfo;
    if (h.eventType !== "order_filled" || !f) continue;
    const q = micro(f.filledContractsMicro ?? null);
    const px = micro(f.avgFillPriceUsd ?? null);
    if (!(q > 0) || !(px > 0)) continue;
    // Each fill event reports the order's cumulative fill so far: keep the latest.
    qty = q;
    cost = q * px;
    const fu = micro(f.feeUsd ?? null);
    if (Number.isFinite(fu)) fee = fu;
  }
  return { qty, price: qty > 0 ? cost / qty : 0, feeUsd: fee };
}

export function marketState(p: PredictionPosition): MarketState {
  const m = p.marketMetadata ?? {};
  const status = (m.status ?? "open").toLowerCase();
  if (p.claimed) return "claimed";
  if (p.claimable) return "won";
  if (status === "cancelled") return "cancelled";
  const result = (m.result ?? "").toLowerCase();
  if (result === "yes" || result === "no") return (result === "yes") === p.isYes ? "won" : "lost";
  return status === "open" ? "open" : "closed";
}

function yesNo(outcome: string): "YES" | "NO" | null {
  const o = outcome.trim().toUpperCase();
  return o === "YES" || o === "Y" ? "YES" : o === "NO" || o === "N" ? "NO" : null;
}
