import { Connection, PublicKey } from "@solana/web3.js";
import { PhoenixExecutor, inspectPhoenixTransaction, type PhoenixRpc, type PhoenixTraderState, type Signer } from "@jinx/execution";
import type { Strategy } from "@jinx/strategy";
import type { Accounts } from "../lib/accounts.ts";
import type { SolanaLive } from "./solana.ts";
import { rpcSender } from "../lib/user-rpc.ts";

/**
 * Live Phoenix perps (Ellipsis Labs, Solana) from the user's own Solana trading wallet: the same
 * Privy wallet and limited signer as prediction markets. Orders run on the Solana
 * engine; every open is an isolated position with its margin moved from the user's Phoenix cross
 * account, and the strategy's take-profit / stop-loss sit on Phoenix itself.
 *
 * Before the first trade the wallet is registered with Phoenix (one signature; Phoenix co-signs and
 * sends it) and USDC is deposited into its Phoenix account. Jinx's signer policy must allow the
 * Phoenix, Flight and Ember programs (`SolanaLive.ensurePhoenixPolicy`), and every transaction is
 * inspected before signing (`inspectPhoenixTransaction`).
 */

export interface PhoenixLiveConfig {
  /** Real orders. Off: runs are refused at deploy time and orders are only simulated. */
  enabled: boolean;
  /** Jinx's Flight builder authority, once registered: Phoenix pays Jinx its builder fee on each fill. */
  builderAuthority: string | null;
  apiUrl?: string;
}

export function phoenixConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PhoenixLiveConfig {
  return {
    enabled: env.JINX_PHOENIX_LIVE === "1",
    builderAuthority: env.PHOENIX_BUILDER_AUTHORITY?.trim() || null,
    ...(env.PHOENIX_API_URL ? { apiUrl: env.PHOENIX_API_URL } : {}),
  };
}

/** True when a strategy opens Phoenix perps. */
export function tradesPhoenix(s: Strategy): boolean {
  return s.actions.some((a) => a.type === "open" && a.instrument.kind === "perp" && a.instrument.venue === "phoenix");
}

/** The one-run-per-market key a live Phoenix run holds in the user's wallet. */
export const phoenixRunKey = (symbol: string) => `phx:${symbol.toUpperCase()}`;

export interface PhoenixStatus {
  enabled: boolean;
  wallet: string | null;
  /** The Phoenix account: null when it could not be read. */
  account: (Omit<PhoenixTraderState, "authority"> & { registered: boolean }) | null;
  /** What still stands between the user and a live Phoenix run. */
  blockers: string[];
}

export class PhoenixLive {
  readonly cfg: PhoenixLiveConfig;
  private readonly solana: SolanaLive;
  private readonly accounts: Accounts;
  private readonly conn: Connection;
  private readonly executors = new Map<string, PhoenixExecutor>();

  constructor(cfg: PhoenixLiveConfig, solana: SolanaLive, accounts: Accounts, conn?: Connection) {
    this.cfg = cfg;
    this.solana = solana;
    this.accounts = accounts;
    this.conn = conn ?? new Connection(solana.cfg.rpcUrl, "confirmed");
  }

  /** The user's Phoenix executor, signing with their Jinx Solana wallet after inspecting each transaction. */
  executorFor(userId: string): PhoenixExecutor {
    const w = this.solana.walletSigner(userId);
    if (!w) throw new Error("no Solana trading wallet for this user");
    const key = `${userId}|${w.address}`;
    const hit = this.executors.get(key);
    if (hit) return hit;
    const tag = `[phoenix ${w.address.slice(0, 6)}]`;
    const signer: Signer = {
      publicKey: new PublicKey(w.address),
      signTransaction: async (tx) => {
        const report = inspectPhoenixTransaction(tx, w.address);
        if (!report.ok) {
          console.warn(`${tag} refused: ${report.violations.join("; ")}`);
          throw new Error(`Jinx refused to sign this Phoenix transaction: ${report.violations.join("; ")}`);
        }
        return w.sign(tx);
      },
    };
    const conn = this.conn;
    const rpc: PhoenixRpc = {
      getLatestBlockhash: (c) => conn.getLatestBlockhash(c ?? "confirmed"),
      simulateTransaction: (tx, o) => conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", ...o }),
      // Their own RPC, when they added one, gets every signed transaction too (checks stay on Jinx's).
      sendRawTransaction: (raw, o) => {
        const own = this.solana.userRpc?.(userId);
        if (own) void rpcSender(own)(raw);
        return conn.sendRawTransaction(raw, o);
      },
      confirmTransaction: (s, c) => conn.confirmTransaction(s, c),
    };
    const ex = new PhoenixExecutor({
      signer,
      rpc,
      ...(this.cfg.apiUrl ? { apiUrl: this.cfg.apiUrl } : {}),
      builder: this.cfg.builderAuthority ? { authority: this.cfg.builderAuthority } : null,
      allowSend: this.cfg.enabled,
      dryRun: !this.cfg.enabled,
      allowWithdraw: true,
      sentStore: {
        get: (id) => this.accounts.kvGet(`phxsent:${id}`) || null,
        set: (id, sig) => this.accounts.kvSet(`phxsent:${id}`, sig),
      },
      log: (m) => console.log(`${tag} ${m}`),
    });
    this.executors.set(key, ex);
    return ex;
  }

  async status(userId: string): Promise<PhoenixStatus> {
    const w = this.solana.walletSigner(userId);
    const blockers: string[] = [];
    if (!this.cfg.enabled) blockers.push("Phoenix perps run as practice on this server for now");
    if (!w) return { enabled: this.cfg.enabled, wallet: null, account: null, blockers: [...blockers, "set up your Solana trading wallet first"] };
    let account: PhoenixStatus["account"] = null;
    try {
      const { authority: _a, ...st } = await this.executorFor(userId).traderState();
      account = { ...st, registered: st.state !== "uninitialized" };
      if (!account.registered) blockers.push("connect your wallet to Phoenix (one signature)");
      else if (!st.canTrade) blockers.push(`your Phoenix account can't trade right now (${st.state})`);
      if (account.registered && st.crossCollateralUsd < 1) blockers.push("add USDC to your Phoenix account");
    } catch (e) {
      blockers.push(`couldn't read your Phoenix account: ${(e as Error).message.slice(0, 120)}`);
    }
    return { enabled: this.cfg.enabled, wallet: w.address, account, blockers };
  }

  /** Registers the user's wallet with Phoenix (no-op when it already is). */
  async register(userId: string): Promise<{ signature: string | null; already: boolean }> {
    const r = await this.executorFor(userId).register();
    return r ? { signature: r.signature, already: false } : { signature: null, already: true };
  }

  /** Moves `usd` of USDC from the wallet into its Phoenix account. */
  async deposit(userId: string, usd: number): Promise<{ signature: string }> {
    return { signature: await this.executorFor(userId).deposit(usd) };
  }

  /** Moves `usd` of free USDC from the Phoenix account back to the same wallet, also when trading is off. */
  async withdraw(userId: string, usd: number): Promise<{ signature: string }> {
    return { signature: await this.executorFor(userId).withdraw(usd) };
  }

  /** A run can deploy: Phoenix is on, the wallet is registered and its Phoenix account holds USDC. */
  async assertReady(userId: string, allocationUsd: number): Promise<void> {
    if (!this.cfg.enabled) throw new Error("Phoenix perps run as practice for now. Live trading is coming.");
    const st = await this.status(userId);
    if (!st.account) throw new Error(st.blockers.at(-1) ?? "couldn't read your Phoenix account");
    if (!st.account.registered) throw new Error("Connect your wallet to Phoenix under Wallets first (one signature).");
    if (!st.account.canTrade) throw new Error(`your Phoenix account can't trade right now (${st.account.state})`);
    if (st.account.crossCollateralUsd < Math.min(allocationUsd, 10)) throw new Error("Your Phoenix account is empty: add USDC under Wallets first.");
  }
}
