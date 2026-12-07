// Proves Jinx can trade Jupiter prediction markets without spending anything: picks a live market,
// asks Jupiter for a buy order for a wallet, inspects the unsigned transaction the way the live
// executor does, and SIMULATES it on mainnet. Nothing is signed or sent.
// When the wallet holds an open position, its sell (close) is built, inspected and simulated too.
//
// Usage: node --env-file-if-exists=.env scripts/prediction-check.ts --owner <wallet address>
//          [--market <marketId>] [--side yes|no] [--usd 5] [--mint usdc|jupusd] [--skip-buy]
//        --owner auto: borrow the address of a recent trader that holds USDC (read-only, public data)
import { Connection, PublicKey, VersionedTransaction } from "@solana/web3.js";
import {
  JupiterPredictionApi,
  JUPUSD_MINT,
  USDC_MINT,
  inspectPredictionTransaction,
  marketState,
  micro,
  positionMicro,
  type PredictionExpectation,
} from "@jinx/execution";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const env = process.env;
const api = new JupiterPredictionApi({ apiKey: env.JUPITER_API_KEY || null });
const BASE = "https://api.jup.ag/prediction/v1";
const headers: Record<string, string> = env.JUPITER_API_KEY ? { "x-api-key": env.JUPITER_API_KEY } : {};

async function connection(): Promise<Connection> {
  for (const url of [env.SOLANA_RPC_URL, "https://api.mainnet-beta.solana.com"].filter(Boolean) as string[]) {
    const c = new Connection(url, "confirmed");
    try {
      await c.getSlot();
      console.log(`rpc: ${new URL(url).host}`);
      return c;
    } catch (e) {
      console.log(`rpc ${new URL(url).host} unusable (${(e as Error).message.slice(0, 60)}), trying the next`);
    }
  }
  throw new Error("no working Solana RPC");
}

async function usdcOf(conn: Connection, owner: PublicKey, mint = USDC_MINT): Promise<bigint> {
  const r = await conn.getParsedTokenAccountsByOwner(owner, { mint });
  return r.value.reduce((n, a) => n + BigInt((a.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount), 0n);
}

async function pickOwner(conn: Connection, need: bigint): Promise<string> {
  const t = (await (await fetch(`${BASE}/trades`, { headers })).json()) as { data: { ownerPubkey: string }[] };
  for (const o of [...new Set(t.data.map((x) => x.ownerPubkey))]) {
    const pk = new PublicKey(o);
    const [sol, usdc] = await Promise.all([conn.getBalance(pk), usdcOf(conn, pk)]);
    if (usdc >= need && sol >= 5_000_000) return o;
  }
  throw new Error("no recent trader holds enough USDC; pass --owner");
}

type RawEvent = { eventId: string; metadata?: { title?: string }; markets?: { marketId: string; status?: string; title: string; pricing?: { buyYesPriceUsd?: number | null; sellYesPriceUsd?: number | null } }[] };
async function pickMarket(): Promise<{ marketId: string; title: string }> {
  const r = (await (await fetch(`${BASE}/events?filter=trending&includeMarkets=true&start=0&end=20`, { headers })).json()) as { data: RawEvent[] };
  for (const e of r.data)
    for (const m of e.markets ?? []) {
      const ask = (m.pricing?.buyYesPriceUsd ?? 0) / 1e6, bid = (m.pricing?.sellYesPriceUsd ?? 0) / 1e6;
      if (m.status === "open" && ask > 0.1 && ask < 0.9 && ask - bid <= 0.02) return { marketId: m.marketId, title: `${e.metadata?.title ?? e.eventId}: ${m.title}` };
    }
  throw new Error("no liquid open market among the trending events");
}

async function simulate(conn: Connection, label: string, tx: VersionedTransaction) {
  // The user's signature slot is empty: the RPC simulates without checking signatures, on a fresh blockhash.
  const sim = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
  const logs = sim.value.logs ?? [];
  console.log(`\n${label} simulation: ${sim.value.err ? `FAILED ${JSON.stringify(sim.value.err)}` : "OK"}, ${sim.value.unitsConsumed ?? "?"} compute units`);
  for (const l of logs.filter((l) => / invoke \[1\]| success$| failed|Error|insufficient/i.test(l)).slice(0, 24)) console.log(`  ${l}`);
  return !sim.value.err;
}

function printReport(label: string, r: Awaited<ReturnType<typeof inspectPredictionTransaction>>) {
  console.log(`\n${label} inspection: ${r.ok ? "PASSED" : "FAILED"}`);
  for (const ix of r.instructions) console.log(`  #${ix.index} ${ix.name.padEnd(36)} ${ix.programId}`);
  for (const v of r.violations) console.log(`  violation: ${v}`);
  for (const w of r.warnings) console.log(`  note: ${w}`);
  if (r.order) console.log(`  order: ${r.order.isBuy ? "buy" : "sell"} ${r.order.isYes ? "YES" : "NO"}, ${Number(r.order.contractsMicro) / 1e6} contracts, limit $${Number(r.order.limitPriceMicro) / 1e6}, deposit ${Number(r.order.deposit) / 1e6}`);
}

const conn = await connection();
const usd = Number(arg("usd") ?? 5);
const amount = BigInt(Math.round(usd * 1e6));
const isYes = (arg("side") ?? "yes").toLowerCase() !== "no";
const mint = (arg("mint") ?? "usdc").toLowerCase() === "jupusd" ? JUPUSD_MINT : USDC_MINT;
let ownerArg = arg("owner");
if (!ownerArg) throw new Error("usage: --owner <wallet address> | --owner auto");
if (ownerArg === "auto") {
  ownerArg = await pickOwner(conn, amount + 1_000_000n);
  console.log(`owner: ${ownerArg} (a recent trader's public address, used read-only for the simulation)`);
} else console.log(`owner: ${ownerArg}`);
const owner = new PublicKey(ownerArg);
const [sol, usdc, jupusd] = await Promise.all([conn.getBalance(owner), usdcOf(conn, owner), usdcOf(conn, owner, JUPUSD_MINT)]);
console.log(`wallet: ${(sol / 1e9).toFixed(4)} SOL, ${(Number(usdc) / 1e6).toFixed(2)} USDC, ${(Number(jupusd) / 1e6).toFixed(2)} JupUSD`);
console.log(`trading active: ${await api.tradingActive()}`);

const market = arg("market") ? { marketId: arg("market")!, title: (await api.market(arg("market")!)).title ?? "" } : await pickMarket();
const m = await api.market(market.marketId);
console.log(`market: ${market.marketId} ${market.title} (status ${m.status}, YES ask $${((m.pricing?.buyYesPriceUsd ?? 0) / 1e6).toFixed(3)}, NO ask $${((m.pricing?.buyNoPriceUsd ?? 0) / 1e6).toFixed(3)})`);

let ok = true;
const rpc = { getAddressLookupTable: (k: PublicKey) => conn.getAddressLookupTable(k), getAccountInfo: (k: PublicKey) => conn.getAccountInfo(k) };
if (!process.argv.includes("--skip-buy")) {
const built = await api.buildBuy({ owner, marketId: market.marketId, isYes, depositAmount: amount, depositMint: mint });
const o = built.order;
console.log(`\nbuy ${isYes ? "YES" : "NO"} for $${usd} in ${mint.equals(USDC_MINT) ? "USDC" : "JupUSD"}: ${micro(o.contractsMicro ?? null)} contracts, max price $${micro(o.maxBuyPriceUsd)}, cost $${micro(o.orderCostUsd)}, fee ~$${micro(o.estimatedTotalFeeUsd)}`);
console.log(`  position ${o.positionPubkey}, order ${o.orderPubkey}, signers ${built.requiredSigners.join(", ")}`);
const expect: PredictionExpectation = {
  kind: "buy",
  isYes,
  marketIdHash: o.marketIdHash,
  position: o.positionPubkey,
  order: o.orderPubkey,
  orderAta: o.orderAtaPubkey,
  maxDeposit: mint.equals(USDC_MINT) ? (amount * 101n) / 100n : amount,
  ...(mint.equals(USDC_MINT) ? { maxSwapIn: amount } : {}),
};
const report = await inspectPredictionTransaction(built.transaction, { user: owner, expect, rpc });
printReport("buy", report);
ok = report.ok && ok;
ok = (await simulate(conn, "buy", built.transaction)) && ok;

// Tampering is caught: the same transaction checked against a different position must fail.
const tampered = await inspectPredictionTransaction(built.transaction, { user: owner, expect: { ...expect, position: PublicKey.default.toBase58() }, rpc });
console.log(`\nsame buy checked against another position: ${tampered.ok ? "PASSED (wrong)" : "refused, as it should be"}`);
ok = !tampered.ok && ok;
}

// A sell of an open position, when the wallet has one.
const positions = await api.positions(owner).catch(() => []);
const open = positions.find((p) => marketState(p) === "open" && positionMicro(p) > 0n);
const claimable = positions.find((p) => marketState(p) === "won" && p.claimable);
console.log(`\npositions: ${positions.length} (${positions.filter((p) => marketState(p) === "open").length} open, ${positions.filter((p) => p.claimable && !p.claimed).length} claimable)`);
if (open) {
  try {
    const sell = await api.buildClose({ owner, positionPubkey: open.pubkey });
    console.log(`sell all of ${open.marketId} ${open.isYes ? "YES" : "NO"}: ${micro(sell.order.contractsMicro ?? null)} contracts, min price $${micro(sell.order.minSellPriceUsd)}`);
    const r = await inspectPredictionTransaction(sell.transaction, {
      user: owner,
      rpc,
      expect: { kind: "sell", isYes: open.isYes, marketIdHash: open.marketIdHash, position: open.pubkey, order: sell.order.orderPubkey, orderAta: sell.order.orderAtaPubkey, maxContractsMicro: positionMicro(open) },
    });
    printReport("sell", r);
    ok = r.ok && (await simulate(conn, "sell", sell.transaction)) && ok;
  } catch (e) {
    console.log(`sell not built: ${(e as Error).message}`);
  }
}
if (claimable) {
  const c = await api.buildClaim({ owner, positionPubkey: claimable.pubkey });
  const r = await inspectPredictionTransaction(c.transaction, { user: owner, rpc, expect: { kind: "claim", position: claimable.pubkey, market: c.position.marketPubkey } });
  printReport("claim", r);
  ok = r.ok && (await simulate(conn, "claim", c.transaction)) && ok;
}
console.log(`\n${ok ? "OK" : "PROBLEMS"}: nothing was signed or sent.`);
process.exit(ok ? 0 : 1);
