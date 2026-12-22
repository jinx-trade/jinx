import { createPhoenixClient, type PhoenixClient } from "@ellipsis-labs/rise";

export { parseTransactionError as parsePhoenixTransactionError } from "@ellipsis-labs/rise";
import { ComputeBudgetProgram, PublicKey, type TransactionInstruction, type VersionedTransaction } from "@solana/web3.js";
import type { ExecutionResult, Executor, OrderRequest } from "../types.ts";
import type { Signer } from "../solana/signer.ts";
import { associatedTokenAddress } from "../solana/programs.ts";
import {
  PHOENIX_API_URL,
  apiToWeb3Instruction,
  compileV0,
  phoenixLevelToPrice,
  parseTraderState,
  toWeb3Instruction,
  type ApiInstruction,
  type KitInstruction,
  type PhoenixFill,
  type PhoenixMarketParams,
  type PhoenixTraderState,
  type RawTraderState,
} from "./client.ts";

/** The slice of a Solana RPC connection the executor needs (a web3.js `Connection` fits). */
export interface PhoenixRpc {
  getLatestBlockhash(commitment?: "confirmed" | "finalized"): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  simulateTransaction(tx: VersionedTransaction, opts?: { sigVerify?: boolean; replaceRecentBlockhash?: boolean; commitment?: "confirmed" | "processed" }): Promise<{ value: { err: unknown; logs: string[] | null; unitsConsumed?: number } }>;
  sendRawTransaction?(raw: Uint8Array, opts?: { skipPreflight?: boolean; maxRetries?: number }): Promise<string>;
  confirmTransaction?(strategy: { signature: string; blockhash: string; lastValidBlockHeight: number }, commitment?: "confirmed" | "finalized"): Promise<{ value: { err: unknown } }>;
}

/** One Phoenix market's configuration, as `/v1/view/exchange/markets` lists it. */
export interface PhoenixMarketConfig extends PhoenixMarketParams {
  symbol: string;
  takerFee: number;
  maxLeverage: number;
  isolatedOnly: boolean;
  status: string;
}

export interface PhoenixExecutorConfig {
  /** The user's Solana trading wallet (a Privy wallet with Jinx as a limited signer). */
  signer: Signer;
  rpc: PhoenixRpc;
  apiUrl?: string;
  /** An existing Rise client (tests, or to share one); one is created on `apiUrl` otherwise. */
  client?: PhoenixClient;
  /**
   * Jinx's Flight builder: orders go through Flight, which pays Jinx `feeBps` of each fill into the
   * builder's own Phoenix trader account. Null: no builder fee (plain Phoenix orders).
   */
  builder?: { authority: string; pdaIndex?: number; subaccountIndex?: number } | null;
  /** Worst fill vs the mark for market opens when the order has no limit. Default 100 bps. */
  defaultSlippageBps?: number;
  /** Worst fill vs the mark for closes. Default 500 bps. */
  closeSlippageBps?: number;
  /** How far past the trigger price a fired take-profit / stop-loss may fill. Default 500 bps. */
  triggerSlippageBps?: number;
  /** Extra USDC moved into the isolated position beyond the margin, as a share of notional (covers fees). Default 0.002. */
  marginBuffer?: number;
  /** Priority fee, micro-lamports per compute unit. Default 20,000 (0.000004 SOL at 200k CU). */
  priorityMicroLamports?: number;
  /** Build and simulate only; never sign or send. */
  dryRun?: boolean;
  /** Sends on mainnet need this set (a guard against tests and scripts sending by accident). */
  allowSend?: boolean;
  /** Withdrawals to the user's own wallet still send when trading is switched off. */
  allowWithdraw?: boolean;
  /** Durable record of sent orders by clientId: a restart can never send the same order twice. */
  sentStore?: { get(clientId: string): string | null; set(clientId: string, signature: string): void };
  fetch?: typeof globalThis.fetch;
  log?: (msg: string) => void;
}

export interface BuiltPhoenixOrder {
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  /** Mark price used as the reference for size and slippage. */
  mark: number;
  /** USDC moved into the isolated position (opens), in USD. */
  transferUsd: number;
  takeProfit?: number;
  stopLoss?: number;
  instructions: TransactionInstruction[];
  tx: VersionedTransaction;
  blockhash: { blockhash: string; lastValidBlockHeight: number };
}

const isBuy = (s: "buy" | "sell") => s === "buy";
const MAX_CU = 1_400_000;

/**
 * Live Phoenix perps executor (Solana). Every open is an ISOLATED market order: Phoenix's API
 * builds the instructions (allocating an isolated subaccount, moving the margin from the user's
 * cross account, and attaching a take-profit / stop-loss conditional when the strategy has one),
 * Jinx compiles them into a v0 transaction, the user's wallet signs, and it is sent and confirmed.
 * The fill is read back from Phoenix's trade history (price, size, fees).
 *
 * Idempotency: a blockhash-bound transaction lands at most once, and `clientId`s already sent are
 * refused (in memory and in `sentStore`).
 */
export class PhoenixExecutor implements Executor {
  readonly mode = "live" as const;
  readonly client: PhoenixClient;
  private readonly cfg: PhoenixExecutorConfig;
  private readonly apiUrl: string;
  private readonly sent = new Map<string, string>();
  private marketsAt = 0;
  private marketsCache = new Map<string, PhoenixMarketConfig>();

  constructor(cfg: PhoenixExecutorConfig) {
    this.cfg = cfg;
    this.apiUrl = (cfg.apiUrl ?? PHOENIX_API_URL).replace(/\/$/, "");
    this.client =
      cfg.client ??
      createPhoenixClient({
        apiUrl: this.apiUrl,
        ws: false,
        exchangeMetadata: { stream: false },
        ...(cfg.builder ? { flight: { builderAuthority: cfg.builder.authority as never, builderPdaIndex: cfg.builder.pdaIndex ?? 0, builderSubaccountIndex: cfg.builder.subaccountIndex ?? 0 } } : {}),
      });
  }

  get authority(): string {
    return this.cfg.signer.publicKey.toBase58();
  }

  private async getJson<T>(path: string): Promise<T> {
    const f = this.cfg.fetch ?? globalThis.fetch;
    const r = await f(`${this.apiUrl}${path}`, { headers: { accept: "application/json" } });
    const text = await r.text();
    if (!r.ok) throw new Error(`phoenix ${path}: HTTP ${r.status} ${text.slice(0, 200)}`);
    return JSON.parse(text) as T;
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    const f = this.cfg.fetch ?? globalThis.fetch;
    const r = await f(`${this.apiUrl}${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`phoenix ${path}: HTTP ${r.status} ${text.slice(0, 300)}`);
    return JSON.parse(text) as T;
  }

  /* ------------------------------ reads ------------------------------ */

  async markets(): Promise<Map<string, PhoenixMarketConfig>> {
    if (Date.now() - this.marketsAt < 5 * 60_000 && this.marketsCache.size) return this.marketsCache;
    const raw = await this.getJson<{ symbol: string; tickSize: number; baseLotsDecimals: number; takerFee: number; isolatedOnly?: boolean; marketStatus?: string; leverageTiers?: { maxLeverage: number }[] }[]>("/v1/view/exchange/markets");
    const m = new Map<string, PhoenixMarketConfig>();
    for (const x of raw)
      m.set(x.symbol.toUpperCase(), {
        symbol: x.symbol,
        tickSize: x.tickSize,
        baseLotsDecimals: x.baseLotsDecimals,
        takerFee: x.takerFee,
        isolatedOnly: !!x.isolatedOnly,
        status: x.marketStatus ?? "active",
        maxLeverage: Math.max(1, ...(x.leverageTiers ?? []).map((t) => t.maxLeverage)),
      });
    this.marketsCache = m;
    this.marketsAt = Date.now();
    return m;
  }

  async market(symbol: string): Promise<PhoenixMarketConfig> {
    const m = (await this.markets()).get(symbol.toUpperCase().replace(/-PERP$/, ""));
    if (!m) throw new Error(`Phoenix has no ${symbol} market`);
    if (m.status !== "active") throw new Error(`Phoenix's ${m.symbol} market is ${m.status}`);
    return m;
  }

  async mark(symbol: string): Promise<number> {
    const s = await this.getJson<{ mark_price?: number }>(`/v1/market/${encodeURIComponent(symbol)}/stats/latest`);
    if (!(Number(s.mark_price) > 0)) throw new Error(`no Phoenix mark price for ${symbol}`);
    return Number(s.mark_price);
  }

  /** The user's Phoenix account: whether it can trade, its USDC, and its open positions. */
  async traderState(authority = this.authority): Promise<PhoenixTraderState> {
    const [raw, markets] = await Promise.all([this.getJson<RawTraderState>(`/v1/trader/state/${authority}`), this.markets()]);
    return parseTraderState(raw, (sym) => markets.get(sym.toUpperCase()) ?? null);
  }

  /** The fills of one transaction (Phoenix indexes them within seconds). */
  async fillsOf(signature: string, authority = this.authority): Promise<PhoenixFill[]> {
    const r = await this.getJson<{ data?: PhoenixFill[] }>(`/v1/trader/${authority}/trades-history?limit=50`);
    return (r.data ?? []).filter((f) => f.signature === signature);
  }

  /* ------------------------------ building ------------------------------ */

  /**
   * Built with the 1.4M compute-unit ceiling: Phoenix settles funding on every open position of the
   * account, so an account with many positions needs far more than a fresh one. `signAndSend` lowers
   * the limit to what the simulation used before signing.
   */
  private priorityIxs(units = MAX_CU): TransactionInstruction[] {
    return [
      ComputeBudgetProgram.setComputeUnitLimit({ units }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.cfg.priorityMicroLamports ?? 20_000 }),
    ];
  }

  private async compile(kit: KitInstruction[]): Promise<{ instructions: TransactionInstruction[]; tx: VersionedTransaction; blockhash: { blockhash: string; lastValidBlockHeight: number } }> {
    const own = kit.map(toWeb3Instruction);
    const hasBudget = own.some((ix) => ix.programId.equals(ComputeBudgetProgram.programId));
    const instructions = [...(hasBudget ? [] : this.priorityIxs()), ...own];
    const blockhash = await this.cfg.rpc.getLatestBlockhash("confirmed");
    return { instructions, tx: compileV0(this.cfg.signer.publicKey, instructions, blockhash.blockhash), blockhash };
  }

  /**
   * An isolated market open: `notionalUsd` of `symbol` at `leverage`, the margin moved from the
   * cross account, with an optional take-profit and stop-loss on the whole position.
   */
  async buildOpen(p: {
    symbol: string;
    side: "buy" | "sell";
    notionalUsd?: number;
    qty?: number;
    leverage: number;
    takeProfit?: number;
    stopLoss?: number;
    maxSlippageBps?: number;
  }): Promise<BuiltPhoenixOrder> {
    const m = await this.market(p.symbol);
    const lev = Math.max(1, p.leverage);
    if (lev > m.maxLeverage) throw new Error(`Phoenix allows up to ${m.maxLeverage}x on ${m.symbol}`);
    const mark = await this.mark(m.symbol);
    const lot = 10 ** -m.baseLotsDecimals;
    const rawQty = p.qty ?? p.notionalUsd! / mark;
    const qty = Math.floor(rawQty / lot + 1e-9) * lot;
    if (!(qty > 0)) throw new Error(`the order is smaller than one lot of ${m.symbol} (${lot})`);
    const notional = qty * mark;
    const transferUsd = notional / lev + notional * (this.cfg.marginBuffer ?? 0.002);
    const buy = isBuy(p.side);
    const slip = (p.maxSlippageBps ?? this.cfg.defaultSlippageBps ?? 100) / 10_000;
    const limit = buy ? mark * (1 + slip) : mark * (1 - slip);
    const exit = buy ? "sell" : "buy";
    // Triggers must sit on the right side of the mark, or they would fire at once.
    const above = (x: number) => x > mark;
    const tp = p.takeProfit, sl = p.stopLoss;
    if (tp != null && above(tp) !== buy) throw new Error(`take-profit ${tp} is on the wrong side of ${mark} for a ${buy ? "long" : "short"}`);
    if (sl != null && above(sl) === buy) throw new Error(`stop-loss ${sl} is on the wrong side of ${mark} for a ${buy ? "long" : "short"}`);
    const greater = buy ? tp : sl, less = buy ? sl : tp;
    // A fired trigger sends an IOC close no worse than `triggerSlippageBps` past the trigger price.
    const tslip = (this.cfg.triggerSlippageBps ?? 500) / 10_000;
    const trigger = (px: number) => ({
      side: exit,
      triggerPrice: px,
      executionPriceInTicks: Math.max(1, Math.round(this.usdToTicks(exit === "sell" ? px * (1 - tslip) : px * (1 + tslip), m))),
    });
    const kit = (await this.client.api.orders().placeIsolatedMarketOrder({
      authority: this.authority,
      symbol: m.symbol,
      side: buy ? "buy" : "sell",
      quantity: Number(qty.toFixed(Math.max(0, m.baseLotsDecimals))),
      transferAmount: Math.ceil(transferUsd * 1e6),
      // Jinx's position lives in its own isolated subaccount, beside anything the user holds in cross.
      allowCrossAndIsolatedForAsset: true,
      maxPriceInTicks: Math.max(1, Math.round(this.usdToTicks(limit, m))),
      ...(greater != null || less != null
        ? {
            sizePercent: 100 as const,
            ...(greater != null ? { greaterTrigger: trigger(greater) } : {}),
            ...(less != null ? { lessTrigger: trigger(less) } : {}),
          }
        : {}),
    })) as unknown as KitInstruction[];
    return { symbol: m.symbol, side: p.side, qty, mark, transferUsd, ...(tp != null ? { takeProfit: tp } : {}), ...(sl != null ? { stopLoss: sl } : {}), ...(await this.compile(kit)) };
  }

  /** Reduce-only market close of (part of) the isolated position in `symbol`; its margin goes back to the cross account. */
  async buildClose(p: { symbol: string; qty?: number; fraction?: number; maxSlippageBps?: number }): Promise<BuiltPhoenixOrder | null> {
    const m = await this.market(p.symbol);
    const st = await this.traderState();
    // Jinx opens isolated positions (subaccount > 0); a cross position the user opened elsewhere is left alone.
    const same = st.positions.filter((x) => x.symbol.toUpperCase() === m.symbol.toUpperCase());
    const pos = same.find((x) => x.subaccountIndex > 0) ?? null;
    if (!pos) return null;
    const held = Math.abs(pos.qty);
    const lot = 10 ** -m.baseLotsDecimals;
    const want = p.qty != null ? Math.min(p.qty, held) : held * (p.fraction ?? 1);
    // Closing all of it: exactly what is held, so nothing is left behind by rounding.
    const qty = want >= held - lot / 2 ? held : Math.floor(want / lot + 1e-9) * lot;
    if (!(qty > 0)) return null;
    const mark = await this.mark(m.symbol);
    const side: "buy" | "sell" = pos.side === "long" ? "sell" : "buy";
    const slip = (p.maxSlippageBps ?? this.cfg.closeSlippageBps ?? 500) / 10_000;
    const limit = isBuy(side) ? mark * (1 + slip) : mark * (1 - slip);
    const kit = (await this.client.api.orders().placeIsolatedMarketOrder({
      authority: this.authority,
      symbol: m.symbol,
      side,
      quantity: Number(qty.toFixed(Math.max(0, m.baseLotsDecimals))),
      isReduceOnly: true,
      maxPriceInTicks: Math.max(1, Math.round(this.usdToTicks(limit, m))),
    })) as unknown as KitInstruction[];
    return { symbol: m.symbol, side, qty, mark, transferUsd: 0, ...(await this.compile(kit)) };
  }

  /** USD → ticks on the market's grid (inverse of `ticksToUsd`). */
  private usdToTicks(usd: number, m: PhoenixMarketParams): number {
    const d = m.baseLotsDecimals;
    return d >= 0 ? (usd * 1e6) / (m.tickSize * 10 ** d) : (usd * 1e6 * 10 ** -d) / m.tickSize;
  }

  /* ------------------------------ onboarding ------------------------------ */

  /**
   * Registers a new wallet with Phoenix (no referral code needed): Phoenix's API returns the
   * register + onboard instructions; the user's wallet pays the rent and signs as fee payer; Phoenix
   * co-signs as onboarder and sends it (`/v1/exchange/send-register-ixs`).
   */
  async buildRegistration(): Promise<{ tx: VersionedTransaction; includeRegisterTrader: boolean; traderPda: string } | null> {
    const st = await this.traderState().catch(() => null);
    if (st && st.state !== "uninitialized") return null;
    const r = await this.postJson<{ instructions: ApiInstruction[]; includeRegisterTrader: boolean; traderPda: string }>("/v1/exchange/build-register-ixs", {
      traderAuthority: this.authority,
      txFeePayer: this.authority,
    });
    const { blockhash } = await this.cfg.rpc.getLatestBlockhash("finalized");
    return { tx: compileV0(this.cfg.signer.publicKey, r.instructions.map(apiToWeb3Instruction), blockhash), includeRegisterTrader: r.includeRegisterTrader, traderPda: r.traderPda };
  }

  async register(): Promise<{ signature: string; traderPda: string } | null> {
    const built = await this.buildRegistration();
    if (!built) return null;
    if (this.cfg.dryRun || !this.cfg.allowSend) throw new Error("dry run: registration built, not sent");
    const signed = await this.cfg.signer.signTransaction(built.tx);
    const r = await this.postJson<{ signature: string; traderPda: string }>("/v1/exchange/send-register-ixs", {
      transaction: Buffer.from(signed.serialize()).toString("base64"),
      traderAuthority: this.authority,
      txFeePayer: this.authority,
      traderPdaIndex: 0,
      traderSubaccountIndex: 0,
    });
    return r;
  }

  /**
   * USDC from the wallet into the Phoenix cross account: create the Phoenix collateral token account
   * if needed, convert USDC with Ember, deposit with Phoenix.
   */
  async buildDeposit(usd: number): Promise<{ tx: VersionedTransaction; instructions: TransactionInstruction[]; blockhash: { blockhash: string; lastValidBlockHeight: number } }> {
    if (!(usd > 0)) throw new Error("deposit amount must be positive");
    const amount = BigInt(Math.floor(usd * 1e6));
    const authority = this.authority as never;
    const snap = await this.client.exchange.ready();
    const canonical = new PublicKey((snap.exchange as { canonicalMint: string }).canonicalMint);
    const [ember, deposit] = await Promise.all([this.client.ixs.buildEmberDeposit({ authority, amount }), this.client.ixs.buildDepositFunds({ authority, amount })]);
    const owner = this.cfg.signer.publicKey;
    const ata = createAtaIdempotent(owner, owner, canonical);
    const kit = [ember, deposit] as unknown as KitInstruction[];
    const instructions = [...this.priorityIxs(), ata, ...kit.map(toWeb3Instruction)];
    const blockhash = await this.cfg.rpc.getLatestBlockhash("confirmed");
    return { instructions, tx: compileV0(owner, instructions, blockhash.blockhash), blockhash };
  }

  async deposit(usd: number): Promise<string> {
    const b = await this.buildDeposit(usd);
    return this.signAndSend(b, `deposit:${Date.now()}`);
  }

  /**
   * USDC from the Phoenix cross account back to the same wallet: Phoenix releases its collateral
   * token, Ember turns it into USDC. Both token accounts are the wallet's own.
   */
  async buildWithdraw(usd: number): Promise<{ tx: VersionedTransaction; instructions: TransactionInstruction[]; blockhash: { blockhash: string; lastValidBlockHeight: number } }> {
    const amount = BigInt(Math.floor(usd * 1e6 + 1e-6));
    if (!(amount > 0n)) throw new Error("withdrawal amount must be positive");
    const authority = this.authority as never;
    const snap = await this.client.exchange.ready();
    const { canonicalMint, usdcMint } = snap.exchange as { canonicalMint: string; usdcMint: string };
    const [release, ember] = await Promise.all([this.client.ixs.buildWithdrawFunds({ authority, amount }), this.client.ixs.buildEmberWithdraw({ authority, amount })]);
    const owner = this.cfg.signer.publicKey;
    const atas = [canonicalMint, usdcMint].map((m) => createAtaIdempotent(owner, owner, new PublicKey(m)));
    const kit = [release, ember] as unknown as KitInstruction[];
    const instructions = [...this.priorityIxs(), ...atas, ...kit.map(toWeb3Instruction)];
    const blockhash = await this.cfg.rpc.getLatestBlockhash("confirmed");
    return { instructions, tx: compileV0(owner, instructions, blockhash.blockhash), blockhash };
  }

  /** Checks what is free to leave first, so an amount tied up in a position gets a plain answer. */
  async withdraw(usd: number): Promise<string> {
    const { withdrawableUsd } = await this.traderState();
    if (usd > withdrawableUsd + 1e-6) throw new Error(`only $${(Math.floor(withdrawableUsd * 100) / 100).toFixed(2)} is free to move out right now; the rest is in open positions`);
    return this.signAndSend(await this.buildWithdraw(usd), `withdraw:${Date.now()}`, this.cfg.allowWithdraw);
  }

  /* ------------------------------ sending ------------------------------ */

  async simulate(tx: VersionedTransaction) {
    return (await this.cfg.rpc.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" })).value;
  }

  private async signAndSend(built: { tx: VersionedTransaction; instructions: TransactionInstruction[]; blockhash: { blockhash: string; lastValidBlockHeight: number } }, clientId: string, always = false): Promise<string> {
    if (!always && (this.cfg.dryRun || !this.cfg.allowSend)) throw new Error("dry run: built and checked, not sent");
    const rpc = this.cfg.rpc;
    if (!rpc.sendRawTransaction || !rpc.confirmTransaction) throw new Error("this RPC cannot send transactions");
    const bh = built.blockhash;
    let tx = built.tx;
    const sim = await this.simulate(tx);
    if (sim.err) throw new Error(`Phoenix would refuse this order: ${JSON.stringify(sim.err)} ${(sim.logs ?? []).filter((l) => /error|failed|insufficient/i.test(l)).slice(-3).join(" | ")}`);
    // Pay priority only on the compute the order needs (+15%), not on the ceiling.
    const units = Number(sim.unitsConsumed);
    const first = built.instructions[0];
    if (units > 0 && first?.programId.equals(ComputeBudgetProgram.programId) && first.data[0] === 2) {
      const tuned = [ComputeBudgetProgram.setComputeUnitLimit({ units: Math.min(MAX_CU, Math.ceil(units * 1.15) + 10_000) }), ...built.instructions.slice(1)];
      tx = compileV0(this.cfg.signer.publicKey, tuned, bh.blockhash);
    }
    const signed = await this.cfg.signer.signTransaction(tx);
    const raw = signed.serialize();
    const sig = await rpc.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 3 });
    this.sent.set(clientId, sig);
    this.cfg.sentStore?.set(clientId, sig);
    const conf = await rpc.confirmTransaction({ signature: sig, ...bh }, "confirmed");
    if (conf.value.err) throw new Error(`Phoenix transaction ${sig} failed: ${JSON.stringify(conf.value.err)}`);
    return sig;
  }

  /** What Phoenix filled in `sig` (size-weighted price and fees), retried while the indexer catches up. */
  private async fillOf(sig: string, fallback: { qty: number; price: number }): Promise<{ qty: number; price: number; feeUsd: number }> {
    for (let i = 0; i < 5; i++) {
      const fills = await this.fillsOf(sig).catch(() => []);
      if (fills.length) {
        let q = 0, n = 0, fee = 0;
        for (const f of fills) {
          const d = Math.abs(Number(f.baseLotsDelta));
          q += d;
          n += d * Number(f.price);
          fee += Number(f.fees) || 0;
        }
        if (q > 0) return { qty: q, price: n / q, feeUsd: fee };
      }
      await new Promise((r) => setTimeout(r, 1_500));
    }
    this.cfg.log?.(`[phoenix] fills for ${sig} not indexed yet: booked at the mark`);
    return { ...fallback, feeUsd: 0 };
  }

  /**
   * The venue-side close of `symbol` (a trigger or liquidation fired) in the last 24 hours, read from
   * the trade history: the reduce fills on the closing `side` with realized P&L.
   */
  async venueClose(symbol: string, side: "buy" | "sell"): Promise<ExecutionResult | null> {
    const r = await this.getJson<{ data?: (PhoenixFill & { timestamp?: string | number; baseLotsBefore?: string; baseLotsAfter?: string })[] }>(`/v1/trader/${this.authority}/trades-history?limit=50`);
    const since = Date.now() - 24 * 3_600_000;
    const fills = (r.data ?? []).filter((f) => {
      if (f.marketSymbol.toUpperCase() !== symbol.toUpperCase()) return false;
      const d = Number(f.baseLotsDelta);
      if (side === "buy" ? !(d > 0) : !(d < 0)) return false;
      // A reducing fill: the position got smaller.
      if (f.baseLotsBefore != null && f.baseLotsAfter != null && !(Math.abs(Number(f.baseLotsAfter)) < Math.abs(Number(f.baseLotsBefore)))) return false;
      const t = f.timestamp != null ? (typeof f.timestamp === "number" ? f.timestamp : Date.parse(f.timestamp)) : NaN;
      return !Number.isFinite(t) || (t < 1e12 ? t * 1000 : t) >= since;
    });
    if (!fills.length) return null;
    const sig = fills[0]!.signature;
    const same = fills.filter((f) => f.signature === sig);
    let q = 0, n = 0, fee = 0;
    for (const f of same) {
      const d = Math.abs(Number(f.baseLotsDelta));
      q += d;
      n += d * Number(f.price);
      fee += Number(f.fees) || 0;
    }
    if (!(q > 0)) return null;
    return { status: "filled", qty: q, price: n / q, markPrice: n / q, feeUsd: fee, builderFeeUsd: 0, slippageBps: 0, venueId: sig };
  }

  /* ------------------------------ engine Executor ------------------------------ */

  async execute(req: OrderRequest, _now: number): Promise<ExecutionResult> {
    try {
      const i = req.instrument;
      if (i.kind !== "perp" || i.venue === "hyperliquid") return { status: "rejected", reason: `PhoenixExecutor cannot trade ${i.kind === "perp" ? "Hyperliquid perps" : i.kind}` };
      if (req.order?.type === "limit") return { status: "rejected", reason: "limit orders on Phoenix aren't supported yet; use a market order with a slippage limit" };
      const already = this.sent.get(req.clientId) ?? this.cfg.sentStore?.get(req.clientId) ?? null;
      if (already) return { status: "rejected", reason: `duplicate: ${req.clientId} already sent as ${already}` };

      let built: BuiltPhoenixOrder | null;
      if (req.phase === "open") {
        if (req.notionalUsd == null && req.qty == null) return { status: "rejected", reason: "open needs notionalUsd or qty" };
        const st = await this.traderState();
        if (!st.canTrade) return { status: "rejected", reason: st.state === "uninitialized" ? "set up your Phoenix account first (one signature on the Wallets page)" : `your Phoenix account can't trade right now (${st.state})` };
        const lev = Math.max(1, req.leverage ?? 1);
        const mark = await this.mark(i.symbol);
        const isLong = req.side === "buy";
        const tp = req.exits?.takeProfit ? phoenixLevelToPrice(req.exits.takeProfit, mark, isLong, "tp", lev) : undefined;
        const sl = req.exits?.stopLoss ? phoenixLevelToPrice(req.exits.stopLoss, mark, isLong, "sl", lev) : undefined;
        const need = (req.notionalUsd ?? req.qty! * mark) / lev;
        if (st.crossCollateralUsd + 1e-6 < need)
          return { status: "rejected", reason: `your Phoenix account has $${st.crossCollateralUsd.toFixed(2)} of USDC; this trade needs $${need.toFixed(2)} of margin. Add USDC on the Wallets page.` };
        built = await this.buildOpen({ symbol: i.symbol, side: req.side, notionalUsd: req.notionalUsd, qty: req.qty, leverage: lev, takeProfit: tp, stopLoss: sl, maxSlippageBps: req.order?.maxSlippageBps });
      } else {
        if (req.qty == null) return { status: "rejected", reason: "close needs qty" };
        built = await this.buildClose({ symbol: i.symbol, qty: req.qty });
        if (!built) {
          // Phoenix's own take-profit / stop-loss (or a liquidation) already closed it: book that fill.
          const done = await this.venueClose(i.symbol, req.side).catch(() => null);
          if (done) return done;
          return { status: "rejected", reason: `no open ${i.symbol} position on Phoenix to close` };
        }
      }

      if (this.cfg.dryRun || !this.cfg.allowSend) {
        const sim = await this.simulate(built.tx);
        return { status: "pending", reason: `dry run: ${sim.err ? `simulation failed ${JSON.stringify(sim.err)}` : `simulated ok (${sim.unitsConsumed ?? "?"} CU)`}, not sent` };
      }
      const sig = await this.signAndSend(built, req.clientId);
      const fill = await this.fillOf(sig, { qty: built.qty, price: built.mark });
      const buy = req.side === "buy";
      const slippageBps = ((buy ? fill.price - built.mark : built.mark - fill.price) / built.mark) * 10_000;
      // Phoenix reports one fee per fill, the Flight builder share included.
      return { status: "filled", qty: fill.qty, price: fill.price, markPrice: built.mark, feeUsd: fill.feeUsd, builderFeeUsd: 0, slippageBps, venueId: sig };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { status: "rejected", reason: msg, ...(/429|rate limit|timed out|ECONNRESET|fetch failed/i.test(msg) ? { retry: true } : {}) };
    }
  }
}

/** Create-idempotent of an associated token account (SPL ATA program, instruction 1). */
function createAtaIdempotent(payer: PublicKey, owner: PublicKey, mint: PublicKey): TransactionInstruction {
  const ata = associatedTokenAddress(owner, mint);
  return toWeb3Instruction({
    programAddress: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    accounts: [
      { address: payer.toBase58(), role: 3 },
      { address: ata.toBase58(), role: 1 },
      { address: owner.toBase58(), role: 0 },
      { address: mint.toBase58(), role: 0 },
      { address: "11111111111111111111111111111111", role: 0 },
      { address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", role: 0 },
    ],
    data: Uint8Array.from([1]),
  });
}
