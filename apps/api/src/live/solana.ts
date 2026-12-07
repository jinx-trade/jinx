import { createPrivateKey, createPublicKey } from "node:crypto";
import { PrivyClient } from "@privy-io/node";
import { Connection, PublicKey, VersionedTransaction } from "@solana/web3.js";
import {
  DEFAULT_ALLOWED_PROGRAMS,
  JUP_PREDICTION_PROGRAM,
  PHOENIX_ALLOWED_PROGRAMS,
  USDC_MINT,
  type ExecutionResult,
  type Executor,
  type OrderRequest,
  type Signer,
} from "@jinx/execution";
import type { Strategy } from "@jinx/strategy";
import type { Accounts } from "../lib/accounts.ts";

/**
 * Live trading on Solana (Phoenix perps, Jupiter prediction markets), non-custodially.
 *
 * The user's Solana wallet is a Privy embedded wallet that THEY own (they can export it or move
 * funds out at any time). They add Jinx as a limited signer: a Privy key quorum whose policy only
 * allows signing transactions that call the programs Jinx needs (Phoenix, Flight and Ember for
 * perps, Jupiter's prediction program, SPL Token, ATA, Compute Budget, System). On top of that,
 * every transaction Jinx builds is inspected before signing (`inspectPhoenixTransaction`,
 * `inspectPredictionTransaction`): the user must be the only authority and funds stay in the
 * user's own accounts. Jinx's authorization key lives only in the server's environment.
 */

/** Name of the Privy policy for new setups (existing ones are found by their stored id). */
export const SOLANA_POLICY_NAME = "jinx-solana-trading-v1";

/** A USD cap from the environment: unset, empty, "0" or "none" mean no cap. */
export function capFromEnv(v: string | undefined): number | null {
  if (v == null || v.trim() === "" || /^(0|none|off)$/i.test(v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export interface SolanaLiveConfig {
  enabled: boolean;
  rpcUrl: string;
  /** Optional ceiling per run, USD. Null: none. */
  maxAllocationUsd: number | null;
  /** Privy authorization private key (base64 PKCS8), the key behind Jinx's signer. */
  authorizationKey: string | null;
  /** Users who may trade before it's switched on for everyone (Privy DIDs or sign-in emails). */
  testers: string[];
  /** Jupiter API key (portal.jup.ag): api.jup.ag with higher limits instead of the throttled lite-api. */
  jupiterApiKey?: string | null;
}

export function solanaConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SolanaLiveConfig {
  return {
    enabled: env.JINX_SOL_LIVE === "1",
    rpcUrl: env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com",
    maxAllocationUsd: capFromEnv(env.JINX_SOL_MAX_ALLOCATION_USD ?? env.JINX_LIVE_MAX_ALLOCATION_USD),
    authorizationKey: env.PRIVY_AUTHORIZATION_KEY || null,
    testers: (env.JINX_SOL_TESTERS ?? "").split(",").map((x) => x.trim()).filter(Boolean),
    jupiterApiKey: env.JUPITER_API_KEY || null,
  };
}

export interface SolanaWalletInfo {
  walletId: string;
  address: string;
  /** Jinx's signer is attached to the wallet. */
  delegated: boolean;
}

/** The slice of Privy we use (injectable for tests). */
export interface PrivySolanaApi {
  /** Jinx's key quorum (signer) and signing policy, created once. */
  createSigner(publicKey: string): Promise<string>;
  createPolicy(): Promise<string>;
  /** Add programs to the policy's allow-list (true when it changed). */
  allowPrograms?(policyId: string, programs: string[]): Promise<boolean>;
  /** The user's embedded Solana wallets, with whether `signerId` is attached. */
  userWallets(userId: string, signerId: string): Promise<SolanaWalletInfo[]>;
  signTransaction(walletId: string, tx: Uint8Array): Promise<Uint8Array>;
  /** A Privy user id for a sign-in email (null when no such user). */
  userIdByEmail?(email: string): Promise<string | null>;
}

export function privySolanaApi(appId: string, appSecret: string, authorizationKey: string | null): PrivySolanaApi {
  const privy = new PrivyClient({ appId, appSecret });
  return {
    async createSigner(publicKey) {
      const q = await privy.keyQuorums().create({ public_keys: [publicKey], authorization_threshold: 1, display_name: "Jinx trading" } as never);
      return (q as { id: string }).id;
    },
    async createPolicy() {
      const p = await privy.policies().create({
        name: SOLANA_POLICY_NAME,
        version: "1.0",
        chain_type: "solana",
        rules: [
          {
            name: "Jinx's programs only",
            method: "signTransaction",
            action: "ALLOW",
            conditions: [{ field_source: "solana_program_instruction", field: "programId", operator: "in", value: DEFAULT_ALLOWED_PROGRAMS.map((p) => p.toBase58()) }],
          },
        ],
      } as never);
      return (p as { id: string }).id;
    },
    async allowPrograms(policyId, programs) {
      type Cond = { field_source: string; field: string; operator: string; value: unknown };
      type Rule = { id: string; name: string; method: string; action: string; conditions: Cond[] };
      const policy = (await privy.policies().get(policyId)) as unknown as { rules: Rule[] };
      const rule = policy.rules.find((r) => r.method === "signTransaction" && r.conditions.some((c) => c.field === "programId"));
      if (!rule) throw new Error("the Solana policy has no program allow-list rule");
      const cond = rule.conditions.find((c) => c.field === "programId")!;
      const have = new Set(Array.isArray(cond.value) ? (cond.value as string[]) : [String(cond.value)]);
      const missing = programs.filter((p) => !have.has(p));
      if (!missing.length) return false;
      await privy.policies().updateRule(rule.id, {
        policy_id: policyId,
        name: rule.name,
        method: rule.method,
        action: rule.action,
        conditions: rule.conditions.map((c) => (c === cond ? { ...c, value: [...have, ...missing] } : c)),
      } as never);
      return true;
    },
    async userWallets(userId, signerId) {
      const out: SolanaWalletInfo[] = [];
      for await (const w of privy.wallets().list({ user_id: userId, chain_type: "solana" } as never) as AsyncIterable<{ id: string; address: string; additional_signers?: { signer_id: string }[] }>) {
        out.push({ walletId: w.id, address: w.address, delegated: (w.additional_signers ?? []).some((s) => s.signer_id === signerId) });
      }
      return out;
    },
    async userIdByEmail(email) {
      try {
        return ((await privy.users().getByEmailAddress({ address: email } as never)) as { id: string }).id;
      } catch {
        // Google (and other) sign-ins keep the email on a different linked account: look through users.
        const want = email.toLowerCase();
        for await (const u of privy.users().list() as AsyncIterable<{ id: string; linked_accounts?: { address?: string; email?: string }[] }>) {
          if ((u.linked_accounts ?? []).some((a) => [a.address, a.email].some((x) => typeof x === "string" && x.toLowerCase() === want))) return u.id;
        }
        return null;
      }
    },
    async signTransaction(walletId, tx) {
      if (!authorizationKey) throw new Error("PRIVY_AUTHORIZATION_KEY is not set on the server");
      const r = (await privy.wallets().solana().signTransaction(walletId, {
        transaction: tx,
        authorization_context: { authorization_private_keys: [authorizationKey] },
      } as never)) as { signed_transaction?: string; signedTransaction?: string };
      const b64 = r.signed_transaction ?? r.signedTransaction;
      if (!b64) throw new Error("Privy returned no signed transaction");
      return Buffer.from(b64, "base64");
    },
  };
}

/** A Signer for @jinx/execution backed by the user's Privy wallet and Jinx's limited signer. */
class PrivyWalletSigner implements Signer {
  readonly publicKey: PublicKey;
  private readonly walletId: string;
  private readonly api: PrivySolanaApi;
  constructor(api: PrivySolanaApi, walletId: string, address: string) {
    this.api = api;
    this.walletId = walletId;
    this.publicKey = new PublicKey(address);
  }
  async signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction> {
    const signed = VersionedTransaction.deserialize(await this.api.signTransaction(this.walletId, tx.serialize()));
    // The signed message must be byte-identical to what we inspected.
    if (!Buffer.from(signed.message.serialize()).equals(Buffer.from(tx.message.serialize()))) throw new Error("Privy returned a different transaction than the one inspected");
    return signed;
  }
}

export interface SolanaStatus {
  enabled: boolean;
  /** What the browser needs to add Jinx as a signer. */
  signerId: string | null;
  policyId: string | null;
  wallet: { address: string; delegated: boolean } | null;
  balances: { sol: number | null; usdc: number | null; usd: number | null } | null;
  /** USD per SOL, for sizing in the UI. */
  solUsd: number | null;
  /** Optional ceiling per run, USD. Null: none. */
  maxAllocationUsd: number | null;
  ready: boolean;
  blockers: string[];
}

export class SolanaLive {
  readonly cfg: SolanaLiveConfig;
  private readonly api: PrivySolanaApi | null;
  private readonly accounts: Accounts;
  private readonly conn: Connection;
  /** Set after construction (server wiring): the user's own Solana RPC, if they added one. */
  userRpc: ((userId: string) => string | null) | null = null;
  /** Set after construction (server wiring): Jupiter prediction orders from the same wallet (see predictions.ts). */
  predictions: { executorFor(userId: string): Executor } | null = null;
  /** Set after construction (server wiring): Phoenix perps from the same wallet (see phoenix.ts). */
  phoenix: { executorFor(userId: string): Executor } | null = null;
  /** Set after construction (server wiring): USD per SOL (Phoenix's SOL mark). */
  solPrice: (() => Promise<number | null>) | null = null;
  private ids: Promise<{ signerId: string; policyId: string }> | null = null;
  private testerIds = new Set<string>();
  private testersTriedAt = 0;

  constructor(cfg: SolanaLiveConfig, accounts: Accounts, api: PrivySolanaApi | null, conn?: Connection) {
    this.cfg = cfg;
    this.accounts = accounts;
    this.api = api;
    this.conn = conn ?? new Connection(cfg.rpcUrl, "confirmed");
  }

  /** Resolve JINX_SOL_TESTERS to Privy user ids (emails are looked up with Privy, never trusted from the client). */
  async resolveTesters(): Promise<{ resolved: number; missing: string[] }> {
    this.testersTriedAt = Date.now();
    const missing: string[] = [];
    for (const t of this.cfg.testers) {
      if (t.startsWith("did:privy:")) this.testerIds.add(t);
      else {
        const id = (await this.api?.userIdByEmail?.(t)) ?? null;
        if (id) this.testerIds.add(id);
        else missing.push(t.replace(/(.{2}).*(@.*)/, "$1…$2"));
      }
    }
    return { resolved: this.testerIds.size, missing };
  }

  /** Open to this user: switched on for everyone, or they're a tester. */
  /** One of the configured testers (also Jinx's owners: they see the earnings page). */
  isTester(userId: string): boolean {
    return this.testerIds.has(userId);
  }

  /** Jinx's owners (the testers), to reach about problems on Jinx's side. */
  ownerIds(): string[] {
    return [...this.testerIds];
  }

  openFor(userId: string): boolean {
    return this.cfg.enabled || this.testerIds.has(userId);
  }

  /** Jinx's signer and policy ids (created on first use, then remembered). */
  async signer(): Promise<{ signerId: string; policyId: string }> {
    if (!this.api) throw new Error("Solana trading needs PRIVY_APP_SECRET on the server");
    if (!this.cfg.authorizationKey) throw new Error("Solana trading needs PRIVY_AUTHORIZATION_KEY on the server");
    this.ids ??= (async () => {
      let signerId = this.accounts.kvGet("privy_sol_signer_id");
      let policyId = this.accounts.kvGet("privy_sol_policy_id");
      if (!signerId) {
        signerId = await this.api!.createSigner(publicKeyFromPkcs8(this.cfg.authorizationKey!));
        this.accounts.kvSet("privy_sol_signer_id", signerId);
      }
      if (!policyId) {
        policyId = await this.api!.createPolicy();
        this.accounts.kvSet("privy_sol_policy_id", policyId);
      }
      return { signerId, policyId };
    })().catch((e) => {
      this.ids = null;
      throw e;
    });
    return this.ids;
  }

  private price: { at: number; usd: number } | null = null;
  /** USD per SOL, cached for a minute. */
  async solUsd(): Promise<number | null> {
    if (this.price && Date.now() - this.price.at < 60_000) return this.price.usd;
    try {
      const usd = (await this.solPrice?.()) ?? 0;
      if (usd > 0) this.price = { at: Date.now(), usd };
      return usd > 0 ? usd : null;
    } catch {
      return this.price?.usd ?? null;
    }
  }

  private async balances(address: string): Promise<SolanaStatus["balances"]> {
    const owner = new PublicKey(address);
    const [lamports, usdc] = await Promise.all([
      this.conn.getBalance(owner).catch(() => null),
      this.conn
        .getParsedTokenAccountsByOwner(owner, { mint: USDC_MINT })
        .then((r) => r.value.reduce((n, a) => n + Number((a.account.data as { parsed?: { info?: { tokenAmount?: { uiAmount?: number } } } }).parsed?.info?.tokenAmount?.uiAmount ?? 0), 0))
        .catch(() => null),
    ]);
    const sol = lamports == null ? null : lamports / 1e9;
    const px = await this.solUsd();
    return { sol, usdc, usd: sol != null && px != null ? sol * px + (usdc ?? 0) : null };
  }

  async status(userId: string): Promise<SolanaStatus> {
    // Testers who hadn't signed up when the server started: try again, at most once a minute.
    if (!this.cfg.enabled && !this.openFor(userId) && this.cfg.testers.length > this.testerIds.size && Date.now() - this.testersTriedAt > 60_000)
      await this.resolveTesters().catch(() => {});
    const blockers: string[] = [];
    if (!this.openFor(userId)) blockers.push("Solana trading isn’t switched on yet.");
    let ids: { signerId: string; policyId: string } | null = null;
    try {
      ids = await this.signer();
    } catch (e) {
      blockers.push((e as Error).message);
    }
    const linked = this.accounts.solanaAccount(userId);
    let wallet: SolanaStatus["wallet"] = null;
    if (linked && ids && this.api) {
      const w = (await this.api.userWallets(userId, ids.signerId).catch(() => [])).find((x) => x.address === linked.address);
      wallet = { address: linked.address, delegated: Boolean(w?.delegated) };
      if (!w) blockers.push("That wallet no longer belongs to your account. Set it up again.");
      else if (!w.delegated) blockers.push("Let Jinx trade from your Solana wallet.");
    } else if (!linked) blockers.push("Set up your Solana trading wallet.");
    const balances = wallet ? await this.balances(wallet.address) : null;
    if (balances && (balances.sol ?? 0) < 0.01) blockers.push("Add some SOL to your trading wallet (a little covers network fees).");
    return {
      enabled: this.openFor(userId),
      signerId: ids?.signerId ?? null,
      policyId: ids?.policyId ?? null,
      wallet,
      balances,
      solUsd: await this.solUsd(),
      maxAllocationUsd: this.cfg.maxAllocationUsd,
      ready: blockers.length === 0,
      blockers,
    };
  }

  /** Remember which of the user's own Privy Solana wallets Jinx trades from (after they added the signer). */
  async link(userId: string, address: string) {
    const { signerId } = await this.signer();
    const w = (await this.api!.userWallets(userId, signerId)).find((x) => x.address === address);
    if (!w) throw new Error("that Solana wallet isn’t one of your Jinx wallets");
    if (!w.delegated) throw new Error("add Jinx as a signer on that wallet first");
    this.accounts.setSolanaAccount(userId, w.address, w.walletId);
    return this.status(userId);
  }

  /** The user's Jinx Solana wallet as a signer (Phoenix and prediction transactions are checked before signing). */
  walletSigner(userId: string): { address: string; sign(tx: VersionedTransaction): Promise<VersionedTransaction> } | null {
    const acct = this.accounts.solanaAccount(userId);
    if (!this.api || !acct) return null;
    const signer = new PrivyWalletSigner(this.api, acct.walletId, acct.address);
    return { address: acct.address, sign: (tx) => signer.signTransaction(tx) };
  }

  /**
   * Live prediction markets need Jinx's signer to sign Jupiter prediction transactions: add the
   * prediction program to the policy's allow-list (every transaction is still inspected first, see
   * inspectPredictionTransaction). Says what it did.
   */
  async ensurePredictionPolicy(): Promise<string> {
    if (!this.api?.allowPrograms) return "off";
    const { policyId } = await this.signer();
    const changed = await this.api.allowPrograms(policyId, [...DEFAULT_ALLOWED_PROGRAMS, JUP_PREDICTION_PROGRAM].map((p) => p.toBase58()));
    return changed ? "Jupiter prediction markets added to Jinx's Solana signing policy" : "signing policy already allows Jupiter prediction markets";
  }

  /**
   * Live Phoenix perps need Jinx's signer to sign Phoenix transactions: add the Phoenix, Flight and
   * Ember programs to the policy's allow-list (every transaction is still inspected first, see
   * inspectPhoenixTransaction). Says what it did.
   */
  async ensurePhoenixPolicy(): Promise<string> {
    if (!this.api?.allowPrograms) return "off";
    const { policyId } = await this.signer();
    const changed = await this.api.allowPrograms(policyId, PHOENIX_ALLOWED_PROGRAMS.map((p) => p.toBase58()));
    return changed ? "Phoenix perps added to Jinx's Solana signing policy" : "signing policy already allows Phoenix perps";
  }

  assertDeployable(userId: string, strategy: Strategy, allocationUsd: number, otherMints: Set<string> = new Set()) {
    if (!this.openFor(userId)) throw new Error("Solana trading isn’t switched on yet");
    if (!this.accounts.solanaAccount(userId)) throw new Error("set up your Solana trading wallet first");
    if (this.cfg.maxAllocationUsd != null && allocationUsd > this.cfg.maxAllocationUsd) throw new Error(`Solana runs are capped at $${this.cfg.maxAllocationUsd} for now`);
    for (const a of strategy.actions) {
      if (a.type === "copy") throw new Error("Jinx doesn't copy other people's trades; write your own rules for a Phoenix perp or a prediction market");
      if (a.type !== "open") continue;
      if (a.instrument.kind === "outcome" && a.instrument.venue === "jupiter") {
        if (!this.predictions) throw new Error("Jupiter prediction markets can't trade live on this server yet");
        if (a.order.type === "limit") throw new Error("prediction orders on Jupiter are market orders; Jupiter caps the price for you");
        // One wallet: two runs holding the same side of a market would sell each other's contracts.
        if (otherMints.has(`jup:${a.instrument.market}:${a.instrument.outcome.toUpperCase()}`)) throw new Error("another live strategy already holds this side of this prediction market");
        continue;
      }
      if (a.instrument.kind === "perp" && a.instrument.venue === "phoenix") {
        if (!this.phoenix) throw new Error("Phoenix perps can't trade live on this server yet");
        if (a.order.type === "limit") throw new Error("perp orders on Phoenix are market orders with a slippage limit");
        // One wallet: two runs in the same market would close each other's position.
        if (otherMints.has(`phx:${a.instrument.symbol.toUpperCase()}`)) throw new Error(`another live strategy already trades ${a.instrument.symbol} perps from your wallet`);
        continue;
      }
      throw new Error("Jinx trades real money only on Phoenix perps and Jupiter prediction markets");
    }
  }

  blockReason(userId: string): string | null {
    if (!this.openFor(userId)) return "Solana trading is switched off";
    if (!this.accounts.solanaAccount(userId)) return "no Solana trading wallet for this user";
    return null;
  }
}

/** True when a strategy opens Phoenix perps or Jupiter prediction markets (what the live Solana engine runs). */
export function tradesSolana(s: Strategy): boolean {
  return s.actions.some((a) => a.type === "open" && ((a.instrument.kind === "outcome" && a.instrument.venue === "jupiter") || (a.instrument.kind === "perp" && a.instrument.venue === "phoenix")));
}

/** The base64 SPKI public key for a base64 PKCS8 P-256 private key. */
export function publicKeyFromPkcs8(pkcs8: string): string {
  const pub = createPublicKey(createPrivateKey({ key: Buffer.from(pkcs8, "base64"), format: "der", type: "pkcs8" }));
  return pub.export({ format: "der", type: "spki" }).toString("base64");
}

/** Routes the Solana engine's orders to the owning user's wallet, re-checking access on every order. */
export class SolanaRouterExecutor implements Executor {
  readonly mode = "live" as const;
  private readonly solana: SolanaLive;
  private readonly ownerOf: (deploymentId: string) => string | null;
  constructor(solana: SolanaLive, ownerOf: (deploymentId: string) => string | null) {
    this.solana = solana;
    this.ownerOf = ownerOf;
  }
  async execute(req: OrderRequest, now: number): Promise<ExecutionResult> {
    const owner = req.deploymentId ? this.ownerOf(req.deploymentId) : null;
    if (!owner) return { status: "rejected", reason: "live order without an owning user" };
    const prediction = req.instrument.kind === "outcome" && req.instrument.venue === "jupiter";
    const phoenix = req.instrument.kind === "perp" && (req.instrument.venue === "phoenix" || !req.instrument.venue);
    if (!prediction && !phoenix) return { status: "rejected", reason: "the Solana engine only trades Phoenix perps and Jupiter prediction markets" };
    const blocked = this.solana.blockReason(owner);
    if (blocked) return { status: "rejected", reason: blocked };
    try {
      if (phoenix) {
        if (!this.solana.phoenix) return { status: "rejected", reason: "live Phoenix perps are switched off" };
        return await this.solana.phoenix.executorFor(owner).execute(req, now);
      }
      if (!this.solana.predictions) return { status: "rejected", reason: "live prediction markets are switched off" };
      return await this.solana.predictions.executorFor(owner).execute(req, now);
    } catch (e) {
      return { status: "rejected", reason: (e as Error).message };
    }
  }
}
