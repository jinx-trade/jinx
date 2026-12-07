import { describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
// Type-only import of the engine's contract (no runtime dependency, no package cycle).
import type { Executor as EngineExecutor, OrderRequest as EngineOrderRequest, ExecutionResult as EngineResult } from "../../engine/src/executor.ts";
import type { ExecutionResult, OrderRequest } from "../src/types.ts";
import { PhoenixExecutor } from "../src/phoenix/executor.ts";
import { JupiterPredictionApi, JupiterPredictionExecutor } from "../src/jupiter-prediction/index.ts";
import { RoutingExecutor } from "../src/router.ts";

/** Compile-time proof that our executors satisfy `@jinx/engine`'s Executor interface. */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const sameRequest: Equal<OrderRequest, EngineOrderRequest> = true;
const sameResult: Equal<ExecutionResult, EngineResult> = true;

describe("engine Executor conformance", () => {
  it("PhoenixExecutor and JupiterPredictionExecutor are engine Executors", () => {
    const signer = { publicKey: Keypair.generate().publicKey, signTransaction: async () => { throw new Error("no signing in tests"); } };
    const rpc = { getAddressLookupTable: async () => ({ value: null }), getAccountInfo: async () => null, tokenBalance: async () => 0n };
    const phx: EngineExecutor = new PhoenixExecutor({ signer, rpc: rpc as never, client: {} as never, dryRun: true });
    const jup: EngineExecutor = new JupiterPredictionExecutor({ api: new JupiterPredictionApi(), signer, rpc: rpc as never, dryRun: true });
    expect([phx.mode, jup.mode]).toEqual(["live", "live"]);
    expect(sameRequest && sameResult).toBe(true);
  });
});

describe("RoutingExecutor", () => {
  const stub = (name: string, mode: "live" | "paper" = "live"): EngineExecutor => ({
    mode,
    execute: async () => ({ status: "pending", reason: name }),
  });
  const req = (instrument: OrderRequest["instrument"]): OrderRequest => ({ clientId: "c", instrument, instrumentKey: "k", side: "buy", phase: "open", notionalUsd: 10 });
  const router: EngineExecutor = new RoutingExecutor({ phoenix: stub("phx"), jupiterPrediction: stub("jup") });

  it("routes Phoenix perps and Jupiter outcomes, and rejects everything else", async () => {
    expect(await router.execute(req({ kind: "perp", venue: "phoenix", symbol: "BTC", assetClass: "crypto" }), 0)).toMatchObject({ reason: "phx" });
    expect(await router.execute(req({ kind: "outcome", venue: "jupiter", market: "m", outcome: "YES" }), 0)).toMatchObject({ reason: "jup" });
    expect(await router.execute(req({ kind: "perp", venue: "hyperliquid", symbol: "BTC", assetClass: "crypto" }), 0)).toMatchObject({ status: "rejected" });
    expect(await router.execute(req({ kind: "outcome", venue: "polymarket", market: "m", outcome: "YES" }), 0)).toMatchObject({ status: "rejected" });
    expect(
      await router.execute(req({ kind: "token", chain: "solana", mint: "So11111111111111111111111111111111111111112", quote: "USDC", route: "auto", assetClass: "crypto" }), 0)
    ).toMatchObject({ status: "rejected" });
    expect(await router.execute(req({ kind: "synth", venue: "papertrade", symbol: "BTC", assetClass: "crypto" }), 0)).toMatchObject({ status: "rejected" });
  });

  it("never routes live orders to a paper executor", async () => {
    const r = new RoutingExecutor({ phoenix: stub("paper", "paper") });
    expect(await r.execute(req({ kind: "perp", venue: "phoenix", symbol: "BTC", assetClass: "crypto" }), 0)).toMatchObject({ status: "rejected" });
  });
});
