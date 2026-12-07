import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * A user's own Solana RPC (Helius, Triton, QuickNode, their own node). Jinx sends each of their
 * signed Phoenix and prediction-market transactions through it as well as through Jinx's own RPC,
 * so it can only make an order land sooner: every check of a transaction (which programs run, where
 * funds go) stays on Jinx's RPC, and if theirs is slow or down the order goes out as before.
 *
 * The URL usually carries their API key, so it's kept encrypted (AES-256-GCM, key derived from a
 * server secret), shown back only as its host, and never logged.
 */

export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

export interface UserRpcView {
  host: string;
  savedAt: number;
  latencyMs?: number;
}

// The HKDF label keeps the old product name on purpose: changing it would make every saved RPC unreadable.
const keyFrom = (secret: string) => Buffer.from(hkdfSync("sha256", secret, "weft-user-rpc", "aes-256-gcm", 32));

export function seal(plain: string, secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyFrom(secret), iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1.${iv.toString("base64url")}.${c.getAuthTag().toString("base64url")}.${body.toString("base64url")}`;
}

/** The plain text, or null when it can't be opened (another secret, or tampered with). */
export function open(sealed: string, secret: string): string | null {
  try {
    const [v, iv, tag, body] = sealed.split(".");
    if (v !== "v1" || !iv || !tag || !body) return null;
    const d = createDecipheriv("aes-256-gcm", keyFrom(secret), Buffer.from(iv, "base64url"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(body, "base64url")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** Addresses a server must never be pointed at: loopback, private networks, link-local, metadata. */
export function isPrivateAddress(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^::ffff:/, "");
  if (isIP(v) === 4) {
    const [a, b] = v.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
}

export interface CheckDeps {
  fetch?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
  now?: () => number;
}

/**
 * Is this a working Solana mainnet RPC Jinx may send to? https only, on a public address, answering
 * getGenesisHash with mainnet's. Returns its host and how long it took, or throws in plain words.
 */
export async function checkRpcUrl(raw: string, deps: CheckDeps = {}): Promise<{ url: string; host: string; latencyMs: number }> {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error("That isn't a URL.");
  }
  if (u.protocol !== "https:") throw new Error("Use the https:// address of your RPC.");
  if (u.username || u.password) throw new Error("Put the key in the URL's path or query, not before the host.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [host] : await (deps.resolve ?? (async (h) => (await lookup(h, { all: true })).map((a) => a.address)))(host).catch(() => []);
  if (!addrs.length) throw new Error(`Couldn't find ${host}.`);
  if (addrs.some(isPrivateAddress)) throw new Error("That address is on a private network: use your RPC's public URL.");
  const f = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const t0 = now();
  let body: { result?: unknown; error?: { message?: string } };
  try {
    const r = await f(u.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getGenesisHash" }),
      redirect: "error",
      signal: AbortSignal.timeout(6_000),
    });
    const text = (await r.text()).slice(0, 4_000);
    if (!r.ok) throw new Error(`it answered HTTP ${r.status}`);
    body = JSON.parse(text) as typeof body;
  } catch (e) {
    throw new Error(`Your RPC didn't answer properly (${(e as Error).message.slice(0, 80)}).`);
  }
  if (body.error) throw new Error(`Your RPC said: ${String(body.error.message ?? "error").slice(0, 120)}`);
  if (body.result !== MAINNET_GENESIS) throw new Error("That RPC isn't on Solana mainnet.");
  return { url: u.toString(), host: u.host, latencyMs: now() - t0 };
}

/** Sends an already signed transaction through the user's RPC. Best effort: never throws. */
export function rpcSender(url: string, f: typeof fetch = fetch) {
  return async (raw: Uint8Array): Promise<void> => {
    await f(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [Buffer.from(raw).toString("base64"), { encoding: "base64", skipPreflight: true, maxRetries: 0 }] }),
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    })
      .then((r) => r.body?.cancel())
      .catch(() => {});
  };
}

/** Per-user RPCs in the account store, sealed with the server secret. */
export class UserRpcStore {
  private readonly kv: { kvGet: (k: string) => string | null | undefined; kvSet: (k: string, v: string) => void };
  private readonly secret: string;
  constructor(kv: UserRpcStore["kv"], secret: string) {
    this.kv = kv;
    this.secret = secret;
  }

  url(userId: string): string | null {
    const raw = this.kv.kvGet(`rpc:${userId}`);
    if (!raw) return null;
    const row = JSON.parse(raw) as { sealed: string };
    return open(row.sealed, this.secret);
  }

  view(userId: string): UserRpcView | null {
    const raw = this.kv.kvGet(`rpc:${userId}`);
    if (!raw) return null;
    const row = JSON.parse(raw) as { host: string; savedAt: number; latencyMs?: number };
    return { host: row.host, savedAt: row.savedAt, ...(row.latencyMs != null ? { latencyMs: row.latencyMs } : {}) };
  }

  save(userId: string, checked: { url: string; host: string; latencyMs: number }, now = Date.now()): UserRpcView {
    this.kv.kvSet(`rpc:${userId}`, JSON.stringify({ sealed: seal(checked.url, this.secret), host: checked.host, savedAt: now, latencyMs: checked.latencyMs }));
    return { host: checked.host, savedAt: now, latencyMs: checked.latencyMs };
  }

  clear(userId: string) {
    this.kv.kvSet(`rpc:${userId}`, "");
  }
}
