import { describe, expect, it, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, SignJWT, type CryptoKey } from "jose";
import type { Engine } from "@jinx/engine";
import { createApp } from "../src/app.ts";
import { createAuthenticator } from "../src/lib/auth.ts";
import { Accounts } from "../src/lib/accounts.ts";
import { StrategyLibrary } from "../src/lib/library.ts";
import { checkRpcUrl, isPrivateAddress, MAINNET_GENESIS, open, rpcSender, seal, UserRpcStore } from "../src/lib/user-rpc.ts";

const answer = (result: unknown, status = 200) => (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status })) as unknown as typeof fetch;
const publicDns = async () => ["1.2.3.4"];

describe("your own Solana RPC", () => {
  it("is sealed with the server secret and opens only with it", () => {
    const sealed = seal("https://mainnet.helius-rpc.com/?api-key=SECRET", "s1");
    expect(sealed).not.toContain("SECRET");
    expect(open(sealed, "s1")).toBe("https://mainnet.helius-rpc.com/?api-key=SECRET");
    expect(open(sealed, "s2")).toBeNull();
    // One flipped byte in the sealed text: it no longer opens.
    const [v, iv, tag, body] = sealed.split(".");
    const bytes = Buffer.from(body!, "base64url");
    bytes[0] = bytes[0]! ^ 1;
    expect(open([v, iv, tag, bytes.toString("base64url")].join("."), "s1")).toBeNull();
  });

  it("must be a working mainnet RPC on a public https address", async () => {
    await expect(checkRpcUrl("http://rpc.example.com", { resolve: publicDns, fetch: answer(MAINNET_GENESIS) })).rejects.toThrow(/https/);
    await expect(checkRpcUrl("https://localhost:8899", { resolve: async () => ["127.0.0.1"], fetch: answer(MAINNET_GENESIS) })).rejects.toThrow(/private network/);
    await expect(checkRpcUrl("https://10.0.0.5", { fetch: answer(MAINNET_GENESIS) })).rejects.toThrow(/private network/);
    await expect(checkRpcUrl("https://rpc.example.com", { resolve: async () => ["169.254.169.254"], fetch: answer(MAINNET_GENESIS) })).rejects.toThrow(/private network/);
    await expect(checkRpcUrl("https://rpc.example.com", { resolve: publicDns, fetch: answer("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG") })).rejects.toThrow(/mainnet/);
    await expect(checkRpcUrl("https://rpc.example.com", { resolve: publicDns, fetch: answer(null, 401) })).rejects.toThrow(/HTTP 401/);
    let t = 0;
    const ok = await checkRpcUrl("https://rpc.example.com/?api-key=k", { resolve: publicDns, fetch: (async () => ((t += 42), new Response(JSON.stringify({ result: MAINNET_GENESIS })))) as unknown as typeof fetch, now: () => t });
    expect(ok).toEqual({ url: "https://rpc.example.com/?api-key=k", host: "rpc.example.com", latencyMs: 42 });
    expect(["10.1.2.3", "192.168.0.1", "172.20.0.1", "::1", "fd00::1", "100.64.0.1"].every(isPrivateAddress)).toBe(true);
    expect(["8.8.8.8", "2606:4700::1111"].some(isPrivateAddress)).toBe(false);
  });

  it("sends a signed transaction as base64 without preflight, and never throws", async () => {
    const bodies: unknown[] = [];
    const send = rpcSender("https://rpc.example.com", (async (_u: string, init: { body: string }) => (bodies.push(JSON.parse(init.body)), new Response("{}"))) as unknown as typeof fetch);
    await send(new Uint8Array([1, 2, 3]));
    expect(bodies[0]).toMatchObject({ method: "sendTransaction", params: ["AQID", { encoding: "base64", skipPreflight: true, maxRetries: 0 }] });
    await expect(rpcSender("https://x", (async () => Promise.reject(new Error("down"))) as unknown as typeof fetch)(new Uint8Array([1]))).resolves.toBeUndefined();
  });
});

describe("/me/rpc", () => {
  let keys: { publicKey: CryptoKey; privateKey: CryptoKey };
  beforeAll(async () => {
    keys = (await generateKeyPair("ES256")) as typeof keys;
  });
  const token = (sub: string) => new SignJWT({ sid: "s" }).setProtectedHeader({ alg: "ES256", typ: "JWT" }).setSubject(sub).setIssuer("privy.io").setAudience("app").setIssuedAt().setExpirationTime("1h").sign(keys.privateKey);

  it("saves a checked RPC sealed, shows only its host, and forgets it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinx-rpc-"));
    const accounts = new Accounts(join(dir, "accounts.db"));
    const store = new UserRpcStore({ kvGet: (k) => accounts.kvGet(k), kvSet: (k, v) => accounts.kvSet(k, v) }, "secret");
    const app = createApp({
      catalog: { list: async () => [] },
      marketData: { getQuote: async () => ({ instrumentKey: "x", price: 1, ts: 0, source: "t" }) },
      engine: { listDeployments: async () => [], getSnapshot: async () => null } as unknown as Engine,
      library: new StrategyLibrary(join(dir, "lib.db")),
      signalModes: {},
      auth: createAuthenticator({ appId: "app", keyResolver: keys.publicKey }),
      accounts,
      userRpc: store,
      checkRpc: async (url) => {
        if (url.includes("bad")) throw new Error("That RPC isn't on Solana mainnet.");
        return { url, host: new URL(url).host, latencyMs: 40 };
      },
    });
    const tok = await token("did:privy:u1");
    const call = async (method: string, body?: unknown) =>
      app.request("/me/rpc", { method, headers: { authorization: `Bearer ${tok}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    expect(await (await call("GET")).json()).toEqual({ rpc: null, available: true });
    const bad = await call("PUT", { url: "https://bad.example.com" });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/mainnet/);
    const put = (await (await call("PUT", { url: "https://mainnet.helius-rpc.com/?api-key=SECRET" })).json()) as { rpc: { host: string } };
    expect(put.rpc).toMatchObject({ host: "mainnet.helius-rpc.com", latencyMs: 40 });
    expect(JSON.stringify(await (await call("GET")).json())).not.toContain("SECRET");
    expect(accounts.kvGet("rpc:did:privy:u1")).not.toContain("SECRET");
    expect(store.url("did:privy:u1")).toBe("https://mainnet.helius-rpc.com/?api-key=SECRET");
    expect(await (await call("DELETE")).json()).toEqual({ rpc: null });
    expect(store.url("did:privy:u1")).toBeNull();
  });
});
