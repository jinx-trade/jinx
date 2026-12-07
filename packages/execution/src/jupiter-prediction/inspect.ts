import { PublicKey, VersionedTransaction, type AddressLookupTableAccount } from "@solana/web3.js";
import { inspectSwapTransaction, type InspectReport, type InspectRpc } from "../solana/inspect.ts";
import { associatedTokenAddress, DEFAULT_ALLOWED_PROGRAMS, JUPITER_IX, PROGRAMS, USDC_MINT } from "../solana/programs.ts";
import { JUP_PREDICTION_COSIGNERS, JUP_PREDICTION_PROGRAM, JUPUSD_MINT } from "./api.ts";

/**
 * Inspection of a Jupiter prediction transaction (buy, sell or claim) before the user's wallet is
 * asked to sign it. Mirrors `inspectSwapTransaction`, whose rules it runs first (fee payer is the
 * user, allow-listed programs only, token and ATA instructions only for the user, Jupiter swaps
 * spend only the user's tokens into the user's own accounts), then checks the prediction program's
 * own instruction against what Jinx asked for:
 *
 *  - only `create_order` (buy or sell) and `claim` are allowed;
 *  - the owner and payer are the user; the position, order and escrow accounts are the ones the API
 *    said it built; the market (by its hash), the side (YES / NO) and buy vs sell match the request;
 *  - a buy deposits no more than asked, a sell sells no more than asked;
 *  - the only other signer is Jupiter's order authority, which has already signed;
 *  - a claim pays into the user's own token account.
 *
 * Instruction layouts were read from the API's own mainnet transactions (December 2026):
 *   create_order: [owner, payer, authority, config, position, order, market, user token account,
 *                 deposit mint, order escrow, token program, ATA program, system program]
 *     data: disc(8) | string externalOrderId | string marketIdHash | isYes u8 | isBuy u8 |
 *           contracts u64 (micro) | limit price u64 (micro USD) | deposit u64 | 4 bytes
 *   claim: [owner, config/vault, position, market, user token account, vault token account, token program]
 */

/** The prediction program's allowed instructions by Anchor discriminator. */
export const PREDICTION_IX: Record<string, "create_order" | "claim"> = {
  "96ed113d3bc07c34": "create_order",
  "8dcd63cb8ee757e2": "claim",
};

/** Programs a prediction transaction may call: the swap set (USDC is swapped into JupUSD on a buy) plus the prediction program. */
export const PREDICTION_ALLOWED_PROGRAMS: readonly PublicKey[] = [...DEFAULT_ALLOWED_PROGRAMS, JUP_PREDICTION_PROGRAM];

export type PredictionExpectation =
  | {
      kind: "buy" | "sell";
      isYes: boolean;
      /** The market's hash as the API reports it (order.marketIdHash). */
      marketIdHash: string;
      position: string;
      order?: string | null;
      orderAta?: string | null;
      /** Buys: the most the order may deposit (atomic units of the order's mint). */
      maxDeposit?: bigint;
      /** Buys paid in USDC: the most a swap in the same transaction may spend. */
      maxSwapIn?: bigint;
      /** Sells: the most contracts (micro) it may sell. */
      maxContractsMicro?: bigint;
    }
  | { kind: "claim"; position: string; market?: string | null };

export interface PredictionInspectOptions {
  user: PublicKey;
  expect: PredictionExpectation;
  rpc?: InspectRpc;
  lookupTables?: AddressLookupTableAccount[];
  /** Jupiter's order authorities allowed to co-sign. Default: the known mainnet one. */
  cosigners?: readonly PublicKey[];
  maxPriorityFeeLamports?: number;
}

export interface CreateOrderData {
  externalOrderId: string;
  marketIdHash: string;
  isYes: boolean;
  isBuy: boolean;
  contractsMicro: bigint;
  limitPriceMicro: bigint;
  deposit: bigint;
}

/** Decode `create_order` data (see the layout above). Null when it doesn't parse. */
export function decodeCreateOrder(data: Uint8Array): CreateOrderData | null {
  try {
    const b = Buffer.from(data);
    let o = 8;
    const str = () => {
      const n = b.readUInt32LE(o);
      if (n > 128) throw new Error("string too long");
      const s = b.subarray(o + 4, o + 4 + n).toString("utf8");
      o += 4 + n;
      return s;
    };
    const externalOrderId = str();
    const marketIdHash = str();
    const isYes = b[o++] === 1;
    const isBuy = b[o++] === 1;
    const contractsMicro = b.readBigUInt64LE(o);
    const limitPriceMicro = b.readBigUInt64LE(o + 8);
    const deposit = b.readBigUInt64LE(o + 16);
    return { externalOrderId, marketIdHash, isYes, isBuy, contractsMicro, limitPriceMicro, deposit };
  } catch {
    return null;
  }
}

export interface PredictionInspectReport extends InspectReport {
  /** The decoded order, for buys and sells. */
  order: CreateOrderData | null;
}

export async function inspectPredictionTransaction(tx: VersionedTransaction | Uint8Array, opts: PredictionInspectOptions): Promise<PredictionInspectReport> {
  const vtx = tx instanceof VersionedTransaction ? tx : VersionedTransaction.deserialize(tx);
  const msg = vtx.message;
  const user = opts.user;
  const cosigners = new Set((opts.cosigners ?? JUP_PREDICTION_COSIGNERS).map((k) => k.toBase58()));
  const e = opts.expect;

  // Signers: the user (fee payer) plus, on orders, Jupiter's authority, already signed.
  const extraSigners: PublicKey[] = [];
  const violations: string[] = [];
  for (let i = 1; i < msg.header.numRequiredSignatures; i++) {
    const k = msg.staticAccountKeys[i]!;
    if (!cosigners.has(k.toBase58())) continue; // the generic check below reports it
    extraSigners.push(k);
    if (e.kind === "claim") violations.push(`a claim needs no co-signer, but ${k.toBase58()} signs`);
    if (!(vtx.signatures[i] ?? new Uint8Array()).some((x) => x !== 0)) violations.push(`Jupiter's order authority ${k.toBase58()} has not signed`);
  }

  // Lookup tables are resolved once and shared with the generic pass.
  let tables = opts.lookupTables;
  if (!tables && msg.addressTableLookups.length && opts.rpc) {
    tables = [];
    for (const l of msg.addressTableLookups) {
      const r = await opts.rpc.getAddressLookupTable(l.accountKey);
      if (r.value) tables.push(r.value);
    }
  }

  const base = await inspectSwapTransaction(vtx, {
    user,
    allowedPrograms: PREDICTION_ALLOWED_PROGRAMS,
    ...(tables ? { lookupTables: tables } : {}),
    ...(opts.rpc ? { rpc: opts.rpc } : {}),
    platformFeeAccount: null,
    maxPriorityFeeLamports: opts.maxPriorityFeeLamports ?? 1_000_000,
    maxWrapLamports: 0n,
    extraSigners,
  });
  violations.push(...base.violations.map((v) => v.replace("a new position account", "Jupiter's order authority")));
  const warnings = [...base.warnings];
  if (!base.instructions.length) return { ...base, ok: false, violations, warnings, order: null };

  let keys: ReturnType<typeof msg.getAccountKeys>;
  try {
    keys = msg.getAccountKeys({ addressLookupTableAccounts: tables ?? [] });
  } catch (err) {
    violations.push(`cannot resolve account keys: ${(err as Error).message}`);
    return { ...base, ok: false, violations, warnings, order: null };
  }
  const report = base.instructions;
  let order: CreateOrderData | null = null;
  let predictionIxs = 0;
  let swaps = 0;

  for (const ix of msg.compiledInstructions) {
    const pid = keys.get(ix.programIdIndex)!;
    const acc = (i: number) => {
      const k = ix.accountKeyIndexes[i];
      return k == null ? undefined : keys.get(k);
    };
    const entry = report.find((r) => r.index === msg.compiledInstructions.indexOf(ix));
    if (pid.equals(PROGRAMS.jupiterV6)) {
      // A swap only belongs in a buy paid in USDC (USDC into the user's JupUSD); never more than asked.
      const disc = Buffer.from(ix.data.subarray(0, 8)).toString("hex");
      const layout = JUPITER_IX.find((l) => l.discriminator === disc);
      if (layout?.kind !== "swap") continue; // setup instructions: the generic pass checked them
      swaps++;
      if (e.kind !== "buy") violations.push(`a ${e.kind} must not swap`);
      else if (e.maxSwapIn != null && (layout.name === "route_v2" || layout.name === "shared_accounts_route_v2")) {
        const inAmount = Buffer.from(ix.data).readBigUInt64LE(8);
        if (inAmount > e.maxSwapIn) violations.push(`the swap spends ${inAmount}, more than the ${e.maxSwapIn} asked for`);
      } else if (e.maxSwapIn != null) warnings.push(`swap ${layout.name}: amount not checked statically`);
      continue;
    }
    if (!pid.equals(JUP_PREDICTION_PROGRAM)) continue;
    predictionIxs++;
    const disc = Buffer.from(ix.data.subarray(0, 8)).toString("hex");
    const name = PREDICTION_IX[disc];
    if (entry) entry.name = name ? `prediction.${name}` : `prediction.unknown(${disc})`;
    const v = (m: string) => violations.push(`#${entry?.index ?? "?"} prediction.${name ?? "unknown"}: ${m}`);
    if (!name) {
      v("instruction not allowed (only creating an order and claiming)");
      continue;
    }
    if (name === "claim") {
      if (e.kind !== "claim") {
        v(`expected a ${e.kind}, not a claim`);
        continue;
      }
      if (!acc(0)?.equals(user)) v(`owner ${acc(0)?.toBase58()} is not the user`);
      if (acc(2)?.toBase58() !== e.position) v(`claims position ${acc(2)?.toBase58()}, not ${e.position}`);
      if (e.market && acc(3)?.toBase58() !== e.market) v(`market ${acc(3)?.toBase58()} is not ${e.market}`);
      const dest = acc(4);
      // The payout's account may be created in this same transaction, so it is matched by derivation
      // first (JupUSD, USDC) and only then by reading its mint.
      const isAtaOf = (m: PublicKey | null) => !!dest && !!m && [PROGRAMS.token, PROGRAMS.token2022].some((tp) => associatedTokenAddress(user, m, tp).equals(dest));
      const own = isAtaOf(JUPUSD_MINT) || isAtaOf(USDC_MINT) || isAtaOf(await mintOf(dest, opts.rpc));
      if (!own) v(`the payout goes to ${dest?.toBase58()}, which is not the user's token account`);
      continue;
    }
    // create_order
    if (e.kind === "claim") {
      v("expected a claim, not an order");
      continue;
    }
    const d = decodeCreateOrder(ix.data);
    if (!d) {
      v("cannot decode the order");
      continue;
    }
    order = d;
    if (!acc(0)?.equals(user)) v(`owner ${acc(0)?.toBase58()} is not the user`);
    if (!acc(1)?.equals(user)) v(`payer ${acc(1)?.toBase58()} is not the user`);
    if (!acc(2) || !cosigners.has(acc(2)!.toBase58())) v(`authority ${acc(2)?.toBase58()} is not Jupiter's order authority`);
    if (acc(4)?.toBase58() !== e.position) v(`position ${acc(4)?.toBase58()} is not ${e.position}`);
    if (e.order && acc(5)?.toBase58() !== e.order) v(`order account ${acc(5)?.toBase58()} is not ${e.order}`);
    if (e.orderAta && acc(9)?.toBase58() !== e.orderAta) v(`order escrow ${acc(9)?.toBase58()} is not ${e.orderAta}`);
    const userToken = acc(7), mint = acc(8), tokenProgram = acc(10);
    if (!userToken || !mint || !tokenProgram || !associatedTokenAddress(user, mint, tokenProgram).equals(userToken)) v(`token account ${userToken?.toBase58()} is not the user's`);
    if (d.marketIdHash !== e.marketIdHash) v(`market ${d.marketIdHash} is not the one asked for (${e.marketIdHash})`);
    if (d.isYes !== e.isYes) v(`side is ${d.isYes ? "YES" : "NO"}, asked for ${e.isYes ? "YES" : "NO"}`);
    if (d.isBuy !== (e.kind === "buy")) v(`it ${d.isBuy ? "buys" : "sells"}, asked to ${e.kind}`);
    if (d.limitPriceMicro > 1_000_000n) v(`limit price ${d.limitPriceMicro} is above $1`);
    if (e.kind === "buy" && e.maxDeposit != null && d.deposit > e.maxDeposit) v(`deposits ${d.deposit}, more than the ${e.maxDeposit} asked for`);
    if (e.kind === "sell" && e.maxContractsMicro != null && d.contractsMicro > e.maxContractsMicro) v(`sells ${d.contractsMicro} micro contracts, more than the ${e.maxContractsMicro} asked for`);
    if (e.kind === "sell" && d.deposit !== 0n) v("a sell must not deposit anything");
  }
  if (predictionIxs !== 1) violations.push(`expected exactly one prediction instruction, found ${predictionIxs}`);
  if (swaps > 1) violations.push(`expected at most one swap, found ${swaps}`);
  return { ...base, ok: violations.length === 0, violations, warnings, instructions: report, order };
}

/** The mint of a token account (SPL layout: mint at byte 0). */
async function mintOf(acct: PublicKey | undefined, rpc?: InspectRpc): Promise<PublicKey | null> {
  if (!acct || !rpc?.getAccountInfo) return null;
  const info = await rpc.getAccountInfo(acct).catch(() => null);
  if (!info || info.data.length < 64) return null;
  if (!info.owner.equals(PROGRAMS.token) && !info.owner.equals(PROGRAMS.token2022)) return null;
  return new PublicKey(info.data.subarray(0, 32));
}
