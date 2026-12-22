// Proves Jinx can trade Phoenix perps without spending anything: reads Phoenix's markets, then builds an
// ISOLATED SOL market order with a take-profit and a stop-loss for a wallet, exactly as the live executor
// does, and SIMULATES it on mainnet (sigVerify false). Nothing is signed or sent.
// With --close, the reduce-only close of the wallet's open SOL position is built and simulated too.
// With --deposit <usd>, the USDC deposit into the Phoenix account is built and simulated.
// With --withdraw <usd>, moving USDC from the Phoenix account back to the wallet is built and simulated.
// With --register <address>, the onboarding transaction for a new wallet is built (not sent).
//
// Usage: node --env-file-if-exists=.env scripts/phoenix-check.ts [--wallet <address>|auto] [--usd 20]
//          [--leverage 2] [--side buy|sell] [--tp-pct 10] [--sl-pct 5] [--close] [--deposit 5] [--register <address>]
//        --wallet auto (default): borrow the address of a recent Phoenix trader whose cross account holds
//        enough USDC for the margin (read-only, public data).
import { Connection, PublicKey, type VersionedTransaction } from "@solana/web3.js";
import { PhoenixExecutor, PHOENIX_API_URL, parsePhoenixTransactionError, type Signer } from "@jinx/execution";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const flag = (name: string) => process.argv.includes(`--${name}`);
const env = process.env;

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

/** A signer that only names the wallet: this script never signs. */
const watchOnly = (address: string): Signer => ({
  publicKey: new PublicKey(address),
  signTransaction: async () => {
    throw new Error("phoenix-check never signs");
  },
});

async function pickWallet(conn: Connection, needUsd: number): Promise<string> {
  const r = (await (await fetch(`${PHOENIX_API_URL}/v1/trades/SOL/fills?limit=60`)).json()) as { data: { transactionSignature: string }[] };
  const seen = new Set<string>();
  for (const sig of [...new Set(r.data.map((f) => f.transactionSignature))].slice(0, 25)) {
    const tx = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }).catch(() => null);
    const payer = tx?.transaction.message.staticAccountKeys[0]?.toBase58();
    if (!payer || seen.has(payer)) continue;
    seen.add(payer);
    const ex = new PhoenixExecutor({ signer: watchOnly(payer), rpc: conn });
    const st = await ex.traderState().catch(() => null);
    if (st?.canTrade && st.crossCollateralUsd >= needUsd) {
      console.log(`wallet: ${payer} (a recent Phoenix trader with $${st.crossCollateralUsd.toFixed(2)} in its cross account)`);
      return payer;
    }
  }
  throw new Error("no recent trader has enough USDC in their Phoenix cross account; pass --wallet");
}

async function simulate(label: string, ex: PhoenixExecutor, tx: VersionedTransaction) {
  const sim = await ex.simulate(tx);
  const bytes = tx.serialize().length;
  const programs = [...new Set(tx.message.compiledInstructions.map((i) => tx.message.staticAccountKeys[i.programIdIndex]!.toBase58()))];
  console.log(`\n${label}: ${tx.message.compiledInstructions.length} instructions, ${bytes} bytes, programs ${programs.join(", ")}`);
  if (sim.err) {
    let decoded = "";
    try {
      decoded = JSON.stringify(parsePhoenixTransactionError({ err: sim.err, logs: sim.logs ?? [] } as never));
    } catch {
      /* not a Phoenix error */
    }
    console.log(`  simulation FAILED: ${JSON.stringify(sim.err)}${decoded ? ` (${decoded})` : ""}`);
  } else console.log(`  simulation OK, ${sim.unitsConsumed ?? "?"} compute units`);
  const logs = flag("logs") ? (sim.logs ?? []) : (sim.logs ?? []).filter((l) => /Program log: |invoke \[1\]|success|failed|error/i.test(l)).slice(-14);
  for (const l of logs) console.log(`  | ${l.slice(0, 160)}`);
  return !sim.err;
}

async function main() {
  const conn = await connection();
  const usd = Number(arg("usd") ?? 20);
  const leverage = Number(arg("leverage") ?? 2);
  const side = (arg("side") ?? "buy") as "buy" | "sell";
  const tpPct = Number(arg("tp-pct") ?? 10);
  const slPct = Number(arg("sl-pct") ?? 5);

  // 1. Markets
  const reader = new PhoenixExecutor({ signer: watchOnly("11111111111111111111111111111111"), rpc: conn });
  const markets = await reader.markets();
  const stats = (await (await fetch(`${PHOENIX_API_URL}/v1/markets/stats/latest`)).json()) as { markets: { symbol: string; mark_price: number; prev_day_mark_price: number; open_interest: number; current_funding_rate: number; day_volume_usd: number }[] };
  const active = [...markets.values()].filter((m) => m.status === "active");
  console.log(`markets: ${markets.size} listed, ${active.length} active`);
  for (const sym of ["SOL", "BTC", "ETH", "NVDA", "GOLD"]) {
    const m = markets.get(sym), s = stats.markets.find((x) => x.symbol === sym);
    if (!m || !s) continue;
    const ch = ((s.mark_price / s.prev_day_mark_price - 1) * 100).toFixed(2);
    console.log(`  ${sym.padEnd(5)} mark ${s.mark_price}  24h ${ch}%  funding ${s.current_funding_rate}%/h  OI $${Math.round(s.open_interest * s.mark_price).toLocaleString("en-US")}  max ${m.maxLeverage}x  taker ${(m.takerFee * 1e4).toFixed(1)} bps`);
  }

  // 2. The wallet
  const w = arg("wallet");
  const wallet = !w || w === "auto" ? await pickWallet(conn, usd / leverage + 1) : w;
  const ex = new PhoenixExecutor({ signer: watchOnly(wallet), rpc: conn, dryRun: true });
  const st = await ex.traderState();
  console.log(`\nPhoenix account of ${wallet}: state ${st.state}, can trade ${st.canTrade}, cross $${st.crossCollateralUsd.toFixed(2)}, portfolio $${st.portfolioUsd.toFixed(2)}`);
  if (st.positions.length > 8) console.log(`  ${st.positions.length} open positions, the first 8:`);
  for (const p of st.positions.slice(0, 8)) console.log(`  ${p.side} ${Math.abs(p.qty)} ${p.symbol} @ ${p.entryPrice} (isolated #${p.subaccountIndex}, liq ${p.liquidationPrice ?? "n/a"}${p.triggers.length ? `, triggers ${p.triggers.join(" / ")}` : ""})`);

  // 3. Isolated SOL market open with TP/SL
  const mark = await ex.mark("SOL");
  const long = side === "buy";
  const tp = mark * (1 + ((long ? 1 : -1) * tpPct) / 100);
  const sl = mark * (1 - ((long ? 1 : -1) * slPct) / 100);
  let ok = false;
  try {
    const open = await ex.buildOpen({ symbol: "SOL", side, notionalUsd: usd, leverage, takeProfit: tp, stopLoss: sl });
    console.log(`\nopen: ${side} ${open.qty} SOL (~$${(open.qty * open.mark).toFixed(2)}) at ${leverage}x, mark ${open.mark}, margin moved $${open.transferUsd.toFixed(4)}, TP ${tp.toFixed(3)}, SL ${sl.toFixed(3)}`);
    ok = await simulate("isolated SOL market order + TP/SL", ex, open.tx);
  } catch (e) {
    console.log(`\nopen: Phoenix refused to build it: ${(e as Error).message.split("\n").slice(-1)[0]}`);
  }

  // 4. Close (when the wallet holds SOL)
  if (flag("close")) {
    const close = await ex.buildClose({ symbol: "SOL" });
    if (!close) console.log("\nclose: the wallet has no open SOL position");
    else ok = (await simulate(`reduce-only close of ${close.qty} SOL (${close.side})`, ex, close.tx)) && ok;
  }

  // 5. Deposit
  const dep = arg("deposit");
  if (dep) ok = (await simulate(`deposit $${dep} USDC into Phoenix`, ex, (await ex.buildDeposit(Number(dep))).tx)) && ok;

  // 5b. Withdrawal back to the wallet
  const out = arg("withdraw");
  if (out) ok = (await simulate(`withdraw $${out} USDC to the wallet`, ex, (await ex.buildWithdraw(Number(out))).tx)) && ok;

  // 6. Onboarding a new wallet (built only; Phoenix co-signs and sends it in the live flow)
  const reg = arg("register");
  if (reg) {
    const r = await new PhoenixExecutor({ signer: watchOnly(reg), rpc: conn, dryRun: true }).buildRegistration();
    if (!r) console.log(`\nregister: ${reg} is already registered with Phoenix`);
    else {
      const progs = [...new Set(r.tx.message.compiledInstructions.map((i) => r.tx.message.staticAccountKeys[i.programIdIndex]!.toBase58()))];
      const signers = r.tx.message.staticAccountKeys.slice(0, r.tx.message.header.numRequiredSignatures).map((k) => k.toBase58());
      console.log(`\nregister ${reg}: trader PDA ${r.traderPda}, new trader ${r.includeRegisterTrader}, ${r.tx.message.compiledInstructions.length} instructions, programs ${progs.join(", ")}, signers ${signers.join(", ")} (not sent)`);
    }
  }

  console.log(`\n${ok ? "PASS" : "FAIL"}: nothing was signed or sent`);
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack : e);
  process.exit(1);
});
