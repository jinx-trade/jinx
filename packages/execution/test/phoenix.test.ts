import { describe, expect, it } from "vitest";
import { Keypair, PublicKey, SystemProgram, VersionedTransaction } from "@solana/web3.js";
import {
  PHOENIX_PROGRAMS,
  PhoenixExecutor,
  RoutingExecutor,
  compileV0,
  inspectPhoenixTransaction,
  parseTraderState,
  phoenixLevelToPrice,
  toWeb3Instruction,
  type Executor,
  type OrderRequest,
  type PhoenixRpc,
  type RawTraderState,
} from "../src/index.ts";

const SOL = { tickSize: 100, baseLotsDecimals: 2 };
const user = Keypair.generate().publicKey;
const BLOCKHASH = "11111111111111111111111111111111";

const marketsJson = [
  { symbol: "SOL", tickSize: 100, baseLotsDecimals: 2, takerFee: 0.00035, isolatedOnly: false, marketStatus: "active", leverageTiers: [{ maxLeverage: 25 }, { maxLeverage: 10 }] },
  { symbol: "OLD", tickSize: 1, baseLotsDecimals: 2, takerFee: 0.00035, marketStatus: "delisted", leverageTiers: [{ maxLeverage: 5 }] },
];

function traderState(opts: { state?: string; canTrade?: boolean; crossUsd?: number; solLots?: number; sub?: number } = {}): RawTraderState {
  return {
    authority: user.toBase58(),
    snapshot: {
      capabilities: { state: opts.state ?? "active", capabilities: { placeMarketOrder: { immediate: opts.canTrade ?? true } } },
      subaccounts: [
        { subaccountIndex: 0, collateral: String(Math.round((opts.crossUsd ?? 100) * 1e6)), margin: { withdrawableQuoteCollateral: { ui: String(opts.crossUsd ?? 100) }, portfolioValue: { ui: String(opts.crossUsd ?? 100) } }, positions: [] },
        ...(opts.solLots
          ? [
              {
                subaccountIndex: opts.sub ?? 1,
                collateral: "10000000",
                margin: { portfolioValue: { ui: "10" }, positions: { SOL: { liquidationPrice: { ui: "50.5" } } } },
                positions: [{ symbol: "SOL", basePositionLots: String(opts.solLots), entryPriceUsd: "62.5", conditionalTakeProfitTriggers: [{ trigger: { triggerPriceTicks: "6900" } }], conditionalStopLossTriggers: [{ trigger: { triggerPriceTicks: "5900" } }] }],
              },
            ]
          : []),
      ],
    },
  };
}

/** A Phoenix API + Rise client double: records the order requests it is asked to build. */
function harness(state: RawTraderState, opts: { fills?: unknown[] } = {}) {
  const requests: Record<string, unknown>[] = [];
  const fetch = (async (url: string) => {
    const path = new URL(url).pathname;
    const body =
      path === "/v1/view/exchange/markets"
        ? marketsJson
        : path.startsWith("/v1/market/SOL/stats")
          ? { mark_price: 62.5 }
          : path.startsWith("/v1/trader/state/")
            ? state
            : path.includes("/trades-history")
              ? { data: opts.fills ?? [] }
              : null;
    return new Response(JSON.stringify(body), { status: body == null ? 404 : 200 });
  }) as typeof globalThis.fetch;
  const ix = { programAddress: PHOENIX_PROGRAMS.phoenix.toBase58(), accounts: [{ address: user.toBase58(), role: 3 }], data: new Uint8Array([7]) };
  const client = {
    api: {
      orders: () => ({
        placeIsolatedMarketOrder: async (r: Record<string, unknown>) => {
          requests.push(r);
          return [ix];
        },
      }),
    },
  };
  const sims: VersionedTransaction[] = [];
  const rpc: PhoenixRpc = {
    getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 1 }),
    simulateTransaction: async (tx) => {
      sims.push(tx);
      return { value: { err: null, logs: [], unitsConsumed: 200_000 } };
    },
  };
  const ex = new PhoenixExecutor({ signer: { publicKey: user, signTransaction: async () => { throw new Error("no signing in tests"); } }, rpc, client: client as never, fetch, dryRun: true });
  return { ex, requests, sims };
}

const open = (over: Partial<OrderRequest> = {}): OrderRequest => ({
  clientId: "run1:open:1",
  instrument: { kind: "perp", venue: "phoenix", symbol: "SOL", assetClass: "crypto" } as never,
  instrumentKey: "phx:perp:SOL",
  side: "buy",
  phase: "open",
  notionalUsd: 20,
  leverage: 2,
  ...over,
});

describe("Phoenix trader state", () => {
  it("reads collateral, isolated positions in base units and their triggers", () => {
    const st = parseTraderState(traderState({ crossUsd: 42.5, solLots: -1061 }), (s) => (s === "SOL" ? SOL : null));
    expect(st.canTrade).toBe(true);
    expect(st.crossCollateralUsd).toBeCloseTo(42.5);
    expect(st.positions).toHaveLength(1);
    expect(st.positions[0]).toMatchObject({ symbol: "SOL", side: "short", subaccountIndex: 1, entryPrice: 62.5, liquidationPrice: 50.5 });
    expect(st.positions[0]!.qty).toBeCloseTo(-10.61);
    expect(st.positions[0]!.triggers).toEqual([69, 59]);
  });
  it("an unregistered wallet cannot trade", () => {
    const st = parseTraderState({ authority: user.toBase58(), snapshot: { capabilities: { state: "uninitialized" } } }, () => SOL);
    expect(st).toMatchObject({ state: "uninitialized", canTrade: false, crossCollateralUsd: 0, positions: [] });
  });
});

describe("exit levels", () => {
  it("turns percent and position-percent levels into trigger prices", () => {
    expect(phoenixLevelToPrice({ pct: 10 }, 100, true, "tp")).toBeCloseTo(110);
    expect(phoenixLevelToPrice({ pct: 5 }, 100, true, "sl")).toBeCloseTo(95);
    expect(phoenixLevelToPrice({ pct: 10 }, 100, false, "tp")).toBeCloseTo(90);
    expect(phoenixLevelToPrice({ positionPct: 20 }, 100, true, "tp", 4)).toBeCloseTo(105);
    expect(phoenixLevelToPrice({ price: 123 }, 100, true, "tp")).toBe(123);
  });
});

describe("PhoenixExecutor", () => {
  it("builds an isolated market open with the margin, a price limit and TP/SL triggers on the closing side", async () => {
    const { ex, requests, sims } = harness(traderState());
    const r = await ex.execute(open({ exits: { takeProfit: { pct: 10 }, stopLoss: { pct: 5 } } }), Date.now());
    expect(r.status).toBe("pending"); // dry run: simulated, never sent
    expect(r.status === "pending" && r.reason).toMatch(/simulated ok/);
    expect(sims).toHaveLength(1);
    const q = requests[0]!;
    expect(q).toMatchObject({ authority: user.toBase58(), symbol: "SOL", side: "buy", quantity: 0.32, sizePercent: 100, allowCrossAndIsolatedForAsset: true });
    // $20 / 62.5 = 0.32 SOL; margin = 20 / 2 + 0.2% of notional = $10.04 → quote lots.
    expect(q.transferAmount).toBe(10_040_000);
    // 1% worst price on the buy: 63.125 USD = 6312.5 ticks → rounded.
    expect(q.maxPriceInTicks).toBe(6313);
    expect(q.greaterTrigger).toMatchObject({ side: "sell", triggerPrice: 68.75 });
    expect(q.lessTrigger).toMatchObject({ side: "sell", triggerPrice: 59.375 });
  });

  it("puts a short's take-profit below and its stop-loss above", async () => {
    const { ex, requests } = harness(traderState());
    await ex.execute(open({ side: "sell", exits: { takeProfit: { pct: 10 }, stopLoss: { pct: 5 } } }), Date.now());
    expect(requests[0]).toMatchObject({ side: "sell" });
    expect(requests[0]!.lessTrigger).toMatchObject({ side: "buy", triggerPrice: 56.25 });
    expect(requests[0]!.greaterTrigger).toMatchObject({ side: "buy", triggerPrice: 65.625 });
  });

  it("refuses an unregistered wallet, an empty account, too much leverage and limit orders", async () => {
    expect(await harness(traderState({ state: "uninitialized", canTrade: false })).ex.execute(open(), 0)).toMatchObject({ status: "rejected", reason: expect.stringMatching(/set up your Phoenix account/) });
    expect(await harness(traderState({ crossUsd: 3 })).ex.execute(open(), 0)).toMatchObject({ status: "rejected", reason: expect.stringMatching(/Add USDC/) });
    expect(await harness(traderState()).ex.execute(open({ leverage: 50 }), 0)).toMatchObject({ status: "rejected", reason: expect.stringMatching(/up to 25x/) });
    expect(await harness(traderState()).ex.execute(open({ order: { type: "limit", price: 60 } as never }), 0)).toMatchObject({ status: "rejected" });
    expect(await harness(traderState()).ex.execute(open({ instrument: { kind: "perp", venue: "hyperliquid", symbol: "SOL", assetClass: "crypto" } as never }), 0)).toMatchObject({ status: "rejected" });
  });

  it("closes the isolated position reduce-only on the opposite side", async () => {
    const { ex, requests } = harness(traderState({ solLots: 32 }));
    const r = await ex.execute(open({ phase: "close", side: "sell", qty: 0.32, notionalUsd: undefined }), 0);
    expect(r.status).toBe("pending");
    expect(requests[0]).toMatchObject({ symbol: "SOL", side: "sell", quantity: 0.32, isReduceOnly: true });
    expect(requests[0]!.transferAmount).toBeUndefined();
  });

  it("books a close Phoenix already made (a fired stop) from the trade history", async () => {
    const fills = [{ signature: "sig1", marketSymbol: "SOL", baseLotsDelta: "-0.32", baseLotsBefore: "0.32", baseLotsAfter: "0", price: "59.4", fees: "0.0066", timestamp: new Date().toISOString() }];
    const { ex, requests } = harness(traderState(), { fills });
    const r = await ex.execute(open({ phase: "close", side: "sell", qty: 0.32, notionalUsd: undefined }), 0);
    expect(requests).toHaveLength(0);
    expect(r).toMatchObject({ status: "filled", qty: 0.32, price: 59.4, feeUsd: 0.0066, venueId: "sig1" });
  });
});

describe("withdrawal to the wallet", () => {
  const CANONICAL = Keypair.generate().publicKey.toBase58();
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  /** Trading switched off (the live switches at 0), a wallet that signs, and an RPC that records sends. */
  function live(crossUsd: number, allowWithdraw: boolean, simErr: unknown = null) {
    const kp = Keypair.generate();
    const amounts: bigint[] = [];
    const sent: VersionedTransaction[] = [];
    const ix = (program: PublicKey) => async (p: { amount: bigint }) => {
      amounts.push(p.amount);
      return { programAddress: program.toBase58(), accounts: [{ address: kp.publicKey.toBase58(), role: 2 }], data: new Uint8Array([1]) };
    };
    const client = {
      exchange: { ready: async () => ({ exchange: { canonicalMint: CANONICAL, usdcMint: USDC } }) },
      ixs: { buildWithdrawFunds: ix(PHOENIX_PROGRAMS.phoenix), buildEmberWithdraw: ix(PHOENIX_PROGRAMS.ember) },
    };
    const fetch = (async (url: string) => new Response(JSON.stringify(new URL(url).pathname.includes("/markets") ? marketsJson : traderState({ crossUsd })), { status: 200 })) as typeof globalThis.fetch;
    const rpc: PhoenixRpc = {
      getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 1 }),
      simulateTransaction: async () => ({ value: { err: simErr, logs: [], unitsConsumed: 55_000 } }),
      sendRawTransaction: async (raw) => {
        sent.push(VersionedTransaction.deserialize(raw));
        return "sig-out";
      },
      confirmTransaction: async () => ({ value: { err: null } }),
    };
    const signer = {
      publicKey: kp.publicKey,
      signTransaction: async (tx: VersionedTransaction) => {
        const report = inspectPhoenixTransaction(tx, kp.publicKey.toBase58());
        if (!report.ok) throw new Error(report.violations.join("; "));
        tx.sign([kp]);
        return tx;
      },
    };
    return { ex: new PhoenixExecutor({ signer, rpc, client: client as never, fetch, dryRun: true, allowSend: false, allowWithdraw }), amounts, sent };
  }

  it("passes the signing checks and still goes out when trading is switched off", async () => {
    const { ex, amounts, sent } = live(20, true);
    expect(await ex.withdraw(12.34)).toBe("sig-out");
    expect(amounts).toEqual([12_340_000n, 12_340_000n]);
    expect(sent).toHaveLength(1);
  });

  it("never sends more than is free, nor an amount that rounds to nothing", async () => {
    const { ex, sent } = live(5, true);
    await expect(ex.withdraw(5.01)).rejects.toThrow(/only \$5\.00 is free/);
    await expect(ex.withdraw(0.0000001)).rejects.toThrow(/positive/);
    expect(sent).toHaveLength(0);
  });

  it("does not sign when the simulation fails, or in a plain dry run", async () => {
    const bad = live(20, true, { InstructionError: [3, "Custom"] });
    await expect(bad.ex.withdraw(5)).rejects.toThrow(/refuse/);
    const dry = live(20, false);
    await expect(dry.ex.withdraw(5)).rejects.toThrow(/dry run/);
    expect([...bad.sent, ...dry.sent]).toHaveLength(0);
  });
});

describe("inspectPhoenixTransaction", () => {
  const phx = toWeb3Instruction({ programAddress: PHOENIX_PROGRAMS.phoenix.toBase58(), accounts: [{ address: user.toBase58(), role: 3 }], data: new Uint8Array([1]) });
  it("accepts Phoenix instructions paid and signed by the user", () => {
    expect(inspectPhoenixTransaction(compileV0(user, [phx], BLOCKHASH), user.toBase58())).toEqual({ ok: true, violations: [] });
  });
  it("refuses a direct transfer, another fee payer and unknown signers", () => {
    const drain = SystemProgram.transfer({ fromPubkey: user, toPubkey: Keypair.generate().publicKey, lamports: 1 });
    expect(inspectPhoenixTransaction(compileV0(user, [phx, drain], BLOCKHASH), user.toBase58()).ok).toBe(false);
    const other = Keypair.generate().publicKey;
    expect(inspectPhoenixTransaction(compileV0(other, [phx], BLOCKHASH), user.toBase58()).ok).toBe(false);
    const cosign = toWeb3Instruction({ programAddress: PHOENIX_PROGRAMS.phoenix.toBase58(), accounts: [{ address: user.toBase58(), role: 3 }, { address: new PublicKey(other).toBase58(), role: 2 }], data: new Uint8Array([1]) });
    expect(inspectPhoenixTransaction(compileV0(user, [cosign], BLOCKHASH), user.toBase58()).violations.join()).toMatch(/unexpected signer/);
  });
});

describe("routing", () => {
  it("sends Phoenix perps to the Phoenix route and nothing else", () => {
    const phoenix: Executor = { mode: "live", execute: async () => ({ status: "rejected", reason: "phx" }) };
    const r = new RoutingExecutor({ phoenix });
    expect(r.route(open())).toBe(phoenix);
    expect(r.route(open({ instrument: { kind: "perp", symbol: "SOL", assetClass: "crypto" } as never }))).toBe(phoenix);
    expect(r.route(open({ instrument: { kind: "perp", venue: "hyperliquid", symbol: "SOL", assetClass: "crypto" } as never }))).toBeNull();
  });
});
