import { Connection, PublicKey } from "@solana/web3.js";
import { JupiterPredictionApi, JupiterPredictionExecutor, type PredictionRpc, type Signer } from "@jinx/execution";
import type { Engine } from "@jinx/engine";
import type { Strategy } from "@jinx/strategy";
import type { Accounts } from "../lib/accounts.ts";
import type { SolanaLive } from "./solana.ts";
import { rpcSender } from "../lib/user-rpc.ts";

/**
 * Live trading of Jupiter prediction markets from the user's own Solana trading wallet (the same
 * Privy wallet and limited signer as Phoenix perps). Orders run on the Solana engine; this builds the
 * per-user executor and claims winnings once markets resolve.
 *
 * Jinx's signer policy must allow Jupiter's prediction program (`SolanaLive.ensurePredictionPolicy`),
 * and every transaction is inspected first (`inspectPredictionTransaction`).
 */

/** True when a strategy buys Jupiter prediction outcomes. */
export function tradesJupiterPredictions(s: Strategy): boolean {
  return s.actions.some((a) => a.type === "open" && a.instrument.kind === "outcome" && a.instrument.venue === "jupiter");
}

export class PredictionLive {
  private readonly solana: SolanaLive;
  private readonly accounts: Accounts;
  private readonly conn: Connection;
  readonly api: JupiterPredictionApi;
  private readonly executors = new Map<string, JupiterPredictionExecutor>();

  constructor(solana: SolanaLive, accounts: Accounts, conn?: Connection) {
    this.solana = solana;
    this.accounts = accounts;
    this.conn = conn ?? new Connection(solana.cfg.rpcUrl, "confirmed");
    this.api = new JupiterPredictionApi({ apiKey: solana.cfg.jupiterApiKey ?? null });
  }

  /** The user's prediction executor, signing with their Jinx Solana wallet. */
  executorFor(userId: string): JupiterPredictionExecutor {
    const w = this.solana.walletSigner(userId);
    if (!w) throw new Error("no Solana trading wallet for this user");
    const key = `${userId}|${w.address}`;
    const hit = this.executors.get(key);
    if (hit) return hit;
    const signer: Signer = { publicKey: new PublicKey(w.address), signTransaction: (tx) => w.sign(tx) };
    const conn = this.conn;
    const rpc: PredictionRpc = {
      getAccountInfo: (k) => conn.getAccountInfo(k),
      getAddressLookupTable: (k) => conn.getAddressLookupTable(k),
      // Their own RPC, when they added one, gets every signed transaction too (checks stay on Jinx's).
      sendRawTransaction: (raw, o) => {
        const own = this.solana.userRpc?.(userId);
        if (own) void rpcSender(own)(raw);
        return conn.sendRawTransaction(raw, o);
      },
      confirmTransaction: (s, c) => conn.confirmTransaction(s, c),
      tokenBalance: async (owner, mint) => {
        const r = await conn.getParsedTokenAccountsByOwner(owner, { mint });
        return r.value.reduce((n, a) => n + BigInt((a.account.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } }).parsed?.info?.tokenAmount?.amount ?? "0"), 0n);
      },
    };
    const tag = `[predictions ${w.address.slice(0, 6)}]`;
    const ex = new JupiterPredictionExecutor({
      api: this.api,
      signer,
      rpc,
      maxPriorityFeeLamports: 1_000_000,
      sentStore: {
        get: (id) => this.accounts.kvGet(`predsent:${id}`) || null,
        set: (id, sig) => this.accounts.kvSet(`predsent:${id}`, sig),
      },
      onBuilt: ({ kind, report }) => {
        if (!report.ok) console.warn(`${tag} ${kind} refused: ${report.violations.join("; ")}`);
      },
      log: (m) => console.log(`${tag} ${m}`),
    });
    this.executors.set(key, ex);
    return ex;
  }

  /**
   * Claim every winning position in the wallets of users with live prediction runs. The engine also
   * claims when it settles a run's position; this catches the rest (positions from stopped runs, a
   * claim that failed once). Jupiter claims for the user after 24 hours anyway.
   */
  async claimAll(engine: Engine): Promise<{ claimed: number; usd: number; failed: string[] }> {
    const owners = new Set<string>();
    for (const d of await engine.listDeployments()) {
      if (d.mode !== "live" || !tradesJupiterPredictions(d.strategy)) continue;
      const owner = this.accounts.deploymentOwner(d.id);
      if (owner) owners.add(owner);
    }
    let claimed = 0;
    let usd = 0;
    const failed: string[] = [];
    for (const owner of owners) {
      let ex: JupiterPredictionExecutor;
      try {
        ex = this.executorFor(owner);
      } catch {
        continue;
      }
      for (const p of await ex.claimable().catch(() => [])) {
        const r = await ex.claimPosition(p).catch((e: Error) => ({ status: "failed" as const, reason: e.message, contracts: 0 }));
        if (r.status === "claimed") {
          claimed++;
          usd += r.payoutUsd;
        } else failed.push(`${p.marketId}: ${r.reason}`);
      }
    }
    return { claimed, usd, failed };
  }
}
