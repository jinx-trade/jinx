import { describe, expect, it } from "vitest";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { OutcomeInstrument } from "@jinx/strategy";
import {
  associatedTokenAddress,
  contractsToMicro,
  decodeCreateOrder,
  fillOf,
  inspectPredictionTransaction,
  JUP_PREDICTION_COSIGNERS,
  JUP_PREDICTION_PROGRAM,
  JupiterPredictionExecutor,
  JUPUSD_MINT,
  PROGRAMS,
  RoutingExecutor,
  USDC_MINT,
  type BuiltPredictionOrder,
  type Executor,
  type JupiterPredictionApi,
  type OrderRequest,
  type PredictionExpectation,
  type PredictionPosition,
} from "../src/index.ts";

const user = Keypair.generate().publicKey;
const stranger = Keypair.generate().publicKey;
const COSIGNER = JUP_PREDICTION_COSIGNERS[0]!;
const CONFIG = Keypair.generate().publicKey;
const POSITION = Keypair.generate().publicKey;
const ORDER = Keypair.generate().publicKey;
const ORDER_ATA = Keypair.generate().publicKey;
const MARKET = Keypair.generate().publicKey;
const VAULT = Keypair.generate().publicKey;
const HASH = "3ad4e8c7e959d19fdf105ba99fd0fe3b";
const userJup = associatedTokenAddress(user, JUPUSD_MINT, PROGRAMS.token);
const BLOCKHASH = new PublicKey(Buffer.alloc(32, 7)).toBase58();

function orderData(o: { isYes: boolean; isBuy: boolean; contracts: bigint; limit: bigint; deposit: bigint; hash?: string }) {
  const b = Buffer.alloc(8 + 36 + 36 + 2 + 24 + 4);
  Buffer.from("96ed113d3bc07c34", "hex").copy(b, 0);
  let off = 8;
  for (const s of ["5712094707974f7eb0d4bc39c86997f3", o.hash ?? HASH]) {
    b.writeUInt32LE(32, off);
    b.write(s, off + 4, "utf8");
    off += 36;
  }
  b[off++] = o.isYes ? 1 : 0;
  b[off++] = o.isBuy ? 1 : 0;
  b.writeBigUInt64LE(o.contracts, off);
  b.writeBigUInt64LE(o.limit, off + 8);
  b.writeBigUInt64LE(o.deposit, off + 16);
  return b;
}

const ataIx = (owner: PublicKey, mint: PublicKey) =>
  new TransactionInstruction({
    programId: PROGRAMS.associatedToken,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: associatedTokenAddress(owner, mint, PROGRAMS.token), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: PROGRAMS.token, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });

function orderIx(o: { isYes?: boolean; isBuy?: boolean; deposit?: bigint; contracts?: bigint; position?: PublicKey; owner?: PublicKey; hash?: string; programId?: PublicKey }) {
  const acct = (pubkey: PublicKey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
  return new TransactionInstruction({
    programId: o.programId ?? JUP_PREDICTION_PROGRAM,
    keys: [
      acct(o.owner ?? user, true, true),
      acct(user, true, true),
      acct(COSIGNER, true),
      acct(CONFIG),
      acct(o.position ?? POSITION, false, true),
      acct(ORDER, false, true),
      acct(MARKET),
      acct(userJup, false, true),
      acct(JUPUSD_MINT),
      acct(ORDER_ATA, false, true),
      acct(PROGRAMS.token),
      acct(PROGRAMS.associatedToken),
      acct(SystemProgram.programId),
    ],
    data: orderData({ isYes: o.isYes ?? true, isBuy: o.isBuy ?? true, contracts: o.contracts ?? 14_290_000n, limit: 340_000n, deposit: o.deposit ?? 4_995_049n, ...(o.hash ? { hash: o.hash } : {}) }),
  });
}

const claimIx = (dest = userJup) =>
  new TransactionInstruction({
    programId: JUP_PREDICTION_PROGRAM,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: CONFIG, isSigner: false, isWritable: true },
      { pubkey: POSITION, isSigner: false, isWritable: true },
      { pubkey: MARKET, isSigner: false, isWritable: false },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: VAULT, isSigner: false, isWritable: true },
      { pubkey: PROGRAMS.token, isSigner: false, isWritable: false },
    ],
    data: Buffer.from("8dcd63cb8ee757e2", "hex"),
  });

function tx(ixs: TransactionInstruction[], cosign = true): VersionedTransaction {
  const t = new VersionedTransaction(new TransactionMessage({ payerKey: user, recentBlockhash: BLOCKHASH, instructions: ixs }).compileToV0Message());
  const i = t.message.staticAccountKeys.findIndex((k) => k.equals(COSIGNER));
  if (cosign && i > 0) t.signatures[i] = new Uint8Array(64).fill(1);
  return t;
}

const BUY: PredictionExpectation = { kind: "buy", isYes: true, marketIdHash: HASH, position: POSITION.toBase58(), order: ORDER.toBase58(), orderAta: ORDER_ATA.toBase58(), maxDeposit: 5_000_000n };
const inspect = (t: VersionedTransaction, expect: PredictionExpectation = BUY) => inspectPredictionTransaction(t, { user, expect });

describe("inspectPredictionTransaction", () => {
  it("passes a buy that does what was asked", async () => {
    const r = await inspect(tx([ataIx(user, JUPUSD_MINT), orderIx({})]));
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.order).toMatchObject({ isYes: true, isBuy: true, contractsMicro: 14_290_000n, deposit: 4_995_049n, marketIdHash: HASH });
    expect(r.instructions.map((i) => i.name)).toEqual(["ata.createIdempotent", "prediction.create_order"]);
  });

  it("refuses a buy for another position, market, side, or a bigger deposit", async () => {
    expect((await inspect(tx([orderIx({ position: stranger })]))).violations.join()).toMatch(/position/);
    expect((await inspect(tx([orderIx({ hash: "f9329d8ef607c2be370e25ff7a943a77" })]))).violations.join()).toMatch(/market/);
    expect((await inspect(tx([orderIx({ isYes: false })]))).violations.join()).toMatch(/side is NO/);
    expect((await inspect(tx([orderIx({ deposit: 9_000_000n })]))).violations.join()).toMatch(/deposits/);
    expect((await inspect(tx([orderIx({ isBuy: false })]))).violations.join()).toMatch(/sells, asked to buy/);
  });

  it("refuses an order for someone else, an unsigned co-signer, extra programs and transfers out", async () => {
    expect((await inspect(tx([orderIx({ owner: stranger })]))).ok).toBe(false);
    expect((await inspect(tx([orderIx({})], false))).violations.join()).toMatch(/has not signed/);
    const evil = new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [], data: Buffer.alloc(0) });
    expect((await inspect(tx([orderIx({}), evil]))).violations.join()).toMatch(/not allow-listed/);
    const drain = SystemProgram.transfer({ fromPubkey: user, toPubkey: stranger, lamports: 1_000_000 });
    expect((await inspect(tx([orderIx({}), drain]))).violations.join()).toMatch(/does not own/);
    const unknown = new TransactionInstruction({ programId: JUP_PREDICTION_PROGRAM, keys: [{ pubkey: user, isSigner: true, isWritable: true }], data: Buffer.alloc(8, 9) });
    expect((await inspect(tx([unknown]))).violations.join()).toMatch(/not allowed/);
  });

  it("checks sells by quantity and claims by where the money goes", async () => {
    const sell: PredictionExpectation = { kind: "sell", isYes: true, marketIdHash: HASH, position: POSITION.toBase58(), maxContractsMicro: 5_000_000n };
    expect((await inspect(tx([orderIx({ isBuy: false, deposit: 0n, contracts: 5_000_000n })]), sell)).ok).toBe(true);
    expect((await inspect(tx([orderIx({ isBuy: false, deposit: 0n, contracts: 6_000_000n })]), sell)).violations.join()).toMatch(/more than/);
    const claim: PredictionExpectation = { kind: "claim", position: POSITION.toBase58(), market: MARKET.toBase58() };
    expect((await inspect(tx([ataIx(user, JUPUSD_MINT), claimIx()]), claim)).ok).toBe(true);
    expect((await inspect(tx([claimIx(associatedTokenAddress(stranger, JUPUSD_MINT))]), claim)).violations.join()).toMatch(/payout goes to/);
    expect((await inspect(tx([orderIx({})]), claim)).ok).toBe(false);
  });

  it("decodes order data and rounds sells to 0.01 contracts", () => {
    expect(decodeCreateOrder(orderData({ isYes: false, isBuy: true, contracts: 7_370_000n, limit: 661_000n, deposit: 4_995_049n }))).toMatchObject({ isYes: false, isBuy: true, contractsMicro: 7_370_000n, limitPriceMicro: 661_000n });
    expect(contractsToMicro(5.03789)).toBe(5_030_000n);
    expect(contractsToMicro(0.004)).toBe(0n);
  });
});

/* ---------------- executor ---------------- */

const JUP: OutcomeInstrument = { kind: "outcome", venue: "jupiter", market: "POLY-1", outcome: "YES" };

function position(over: Partial<PredictionPosition> = {}): PredictionPosition {
  return {
    pubkey: POSITION.toBase58(),
    ownerPubkey: user.toBase58(),
    market: MARKET.toBase58(),
    marketId: "POLY-1",
    marketIdHash: HASH,
    isYes: true,
    contracts: "14",
    contractsMicro: "14290000",
    totalCostUsd: "4858600",
    markPriceUsd: "350000",
    claimable: false,
    claimed: false,
    marketMetadata: { status: "open", result: null },
    ...over,
  };
}

function fakeApi(o: { held?: PredictionPosition | null; buyTx?: VersionedTransaction } = {}) {
  const calls: string[] = [];
  const built = (t: VersionedTransaction, isBuy: boolean): BuiltPredictionOrder => ({
    transaction: t,
    blockhash: BLOCKHASH,
    lastValidBlockHeight: 1,
    requiredSigners: [user.toBase58()],
    order: {
      orderPubkey: ORDER.toBase58(),
      orderAtaPubkey: ORDER_ATA.toBase58(),
      userPubkey: user.toBase58(),
      marketId: "POLY-1",
      marketIdHash: HASH,
      positionPubkey: POSITION.toBase58(),
      isBuy,
      isYes: true,
      maxBuyPriceUsd: "340000",
      minSellPriceUsd: null,
      orderCostUsd: "4995049",
      newAvgPriceUsd: "340000",
      estimatedTotalFeeUsd: "129242",
      externalOrderId: null,
      slippageBps: 0,
    },
    executionContext: { type: "create_order" },
    executionModel: null,
    raw: {},
  });
  const api = {
    calls,
    async buildBuy(p: { depositMint: PublicKey }) {
      calls.push(`buy:${p.depositMint.toBase58() === USDC_MINT.toBase58() ? "usdc" : "jupusd"}`);
      return built(o.buyTx ?? tx([ataIx(user, JUPUSD_MINT), orderIx({})]), true);
    },
    async buildClose() {
      calls.push("close");
      return built(tx([orderIx({ isBuy: false, deposit: 0n })]), false);
    },
    async buildSell(p: { contractsMicro: bigint }) {
      calls.push(`sell:${p.contractsMicro}`);
      return built(tx([orderIx({ isBuy: false, deposit: 0n, contracts: p.contractsMicro })]), false);
    },
    async buildClaim() {
      calls.push("claim");
      return { transaction: tx([claimIx()]), blockhash: BLOCKHASH, lastValidBlockHeight: 1, position: { positionPubkey: POSITION.toBase58(), marketPubkey: MARKET.toBase58(), ownerPubkey: user.toBase58(), isYes: true, payoutAmountUsd: "14290000" }, executionContext: { type: "claim_payout" } };
    },
    executed: [] as VersionedTransaction[],
    async execute(signed: VersionedTransaction) {
      api.executed.push(signed);
      calls.push("execute");
      return { status: "Success", signature: "SIG" };
    },
    async orderStatus() {
      return { orderPubkey: ORDER.toBase58(), status: "filled", latestEventType: "order_closed", latestSignature: "x", history: [{ eventType: "order_filled", status: "filled", signature: "x", fillInfo: { filledContractsMicro: "14290000", avgFillPriceUsd: "340000", feeUsd: "129242" } }] };
    },
    async positions() {
      return o.held ? [o.held] : [];
    },
    async position() {
      if (!o.held) throw new Error("not found");
      return o.held;
    },
  };
  return api;
}

function executor(api: ReturnType<typeof fakeApi>, balances: { usdc?: bigint; jupusd?: bigint } = { usdc: 100_000_000n }, dryRun = false) {
  return new JupiterPredictionExecutor({
    api: api as unknown as JupiterPredictionApi,
    signer: {
      publicKey: user,
      // Like a remote signer that hands back only its own signature: the co-signature must survive.
      signTransaction: async (t) => {
        const out = VersionedTransaction.deserialize(t.serialize());
        out.signatures = out.signatures.map((_, i) => (i === 0 ? new Uint8Array(64).fill(2) : new Uint8Array(64)));
        return out;
      },
    },
    rpc: {
      getAccountInfo: async () => null,
      getAddressLookupTable: async () => ({ value: null }),
      tokenBalance: async (_o, mint) => (mint.equals(JUPUSD_MINT) ? (balances.jupusd ?? 0n) : (balances.usdc ?? 0n)),
    },
    sleep: async () => {},
    dryRun,
  });
}

const req = (over: Partial<OrderRequest>): OrderRequest => ({ clientId: `c${Math.random()}`, instrument: JUP, instrumentKey: "jup:outcome:POLY-1:YES", side: "buy", phase: "open", notionalUsd: 5, ...over });

describe("JupiterPredictionExecutor", () => {
  it("buys with USDC, inspects, executes through Jupiter and reports the keeper's fill", async () => {
    const api = fakeApi();
    const r = await executor(api).execute(req({}), 0);
    expect(r).toMatchObject({ status: "filled", qty: 14.29, price: 0.34, venueId: POSITION.toBase58() });
    expect(r.status === "filled" && r.feeUsd).toBeCloseTo(0.129242, 6);
    expect(api.calls).toEqual(["buy:usdc", "execute"]);
    // What went to Jupiter carries the user's signature and Jupiter's own.
    expect(api.executed[0]!.signatures.every((x) => x.some((b) => b !== 0))).toBe(true);
  });

  it("pays in JupUSD when the wallet has enough, refuses when it has neither, and never sends twice", async () => {
    const api = fakeApi();
    const ex = executor(api, { jupusd: 10_000_000n });
    const once = req({ clientId: "same" });
    expect((await ex.execute(once, 0)).status).toBe("filled");
    expect(api.calls[0]).toBe("buy:jupusd");
    expect(await ex.execute(once, 0)).toMatchObject({ status: "rejected", reason: expect.stringMatching(/duplicate/) });
    expect(await executor(fakeApi(), { usdc: 1_000_000n }).execute(req({}), 0)).toMatchObject({ status: "rejected", reason: expect.stringMatching(/not enough USDC/) });
    expect(await executor(fakeApi()).execute(req({ notionalUsd: 3 }), 0)).toMatchObject({ status: "rejected", reason: expect.stringMatching(/\$5/) });
  });

  it("refuses a transaction that fails inspection, and stops at a dry run", async () => {
    const bad = fakeApi({ buyTx: tx([orderIx({ position: stranger })]) });
    expect(await executor(bad).execute(req({}), 0)).toMatchObject({ status: "rejected", reason: expect.stringMatching(/inspection/) });
    expect(bad.calls).not.toContain("execute");
    const dry = fakeApi();
    expect((await executor(dry, undefined, true).execute(req({}), 0)).status).toBe("pending");
    expect(dry.calls).not.toContain("execute");
  });

  it("closes: sells everything with DELETE, part of it in 0.01 steps", async () => {
    const api = fakeApi({ held: position() });
    const close = req({ side: "sell", phase: "close", notionalUsd: undefined, qty: 14.29, position: { entryPrice: 0.34, leverage: 1, side: "long", sizeUsd: 4.86, venueId: POSITION.toBase58() } });
    expect((await executor(api).execute(close, 0)).status).toBe("filled");
    expect(api.calls).toEqual(["close", "execute"]);
    const part = fakeApi({ held: position() });
    await executor(part).execute({ ...close, clientId: "p", qty: 5.0379 }, 0);
    expect(part.calls[0]).toBe("sell:5030000");
  });

  it("after resolution: claims a win, books a claimed win at $1 and a loss at $0 without a transaction", async () => {
    const close = req({ side: "sell", phase: "close", notionalUsd: undefined, qty: 14.29 });
    const won = fakeApi({ held: position({ claimable: true, marketMetadata: { status: "closed", result: "yes" } }) });
    expect(await executor(won).execute(close, 0)).toMatchObject({ status: "filled", price: 1, feeUsd: 0 });
    expect(won.calls).toEqual(["claim", "execute"]);
    const auto = fakeApi({ held: position({ claimed: true, marketMetadata: { status: "closed", result: "yes" } }) });
    expect(await executor(auto).execute({ ...close, clientId: "a" }, 0)).toMatchObject({ status: "filled", price: 1 });
    expect(auto.calls).toEqual([]);
    const lost = fakeApi({ held: position({ marketMetadata: { status: "closed", result: "no" } }) });
    expect(await executor(lost).execute({ ...close, clientId: "l" }, 0)).toMatchObject({ status: "filled", price: 0 });
    expect(lost.calls).toEqual([]);
    const waiting = fakeApi({ held: position({ marketMetadata: { status: "closed", result: null } }) });
    expect(await executor(waiting).execute({ ...close, clientId: "w" }, 0)).toMatchObject({ status: "rejected", retry: true });
  });

  it("sums fills from an order's history", () => {
    expect(fillOf({ orderPubkey: "o", status: "partially_filled", latestEventType: "order_closed", latestSignature: "", history: [{ eventType: "order_created", status: "created", signature: "" }, { eventType: "order_filled", status: "partially_filled", signature: "", fillInfo: { filledContractsMicro: "879410000", avgFillPriceUsd: "6879" } }] })).toMatchObject({ qty: 879.41, price: 0.006879 });
  });
});

describe("RoutingExecutor", () => {
  it("routes Jupiter outcomes to the prediction executor and nothing else there", async () => {
    const seen: string[] = [];
    const mk = (name: string): Executor => ({ mode: "live", execute: async () => (seen.push(name), { status: "rejected", reason: name }) });
    const r = new RoutingExecutor({ phoenix: mk("phx"), jupiterPrediction: mk("jup") });
    await r.execute(req({}), 0);
    expect(await r.execute(req({ instrument: { ...JUP, venue: "polymarket" } }), 0)).toMatchObject({ status: "rejected" });
    expect(seen).toEqual(["jup"]);
    expect(await new RoutingExecutor({}).execute(req({}), 0)).toMatchObject({ status: "rejected" });
  });
});
