# @jinx/execution

Live, non-custodial execution for Jinx on Solana: perps on Phoenix and prediction markets on
Jupiter. It turns approved order intents into transactions for the user's own wallet, so a
deployment can switch from the paper engine to live trading.

## Custody model

**Jinx never holds a key that can withdraw user funds.**

1. The user's Solana trading wallet is a Privy embedded wallet they own and can export. They add
   Jinx as a limited signer: a key quorum whose policy only allows the programs Jinx needs.
2. Every transaction Jinx builds is inspected before the wallet is asked to sign it
   (`inspectPhoenixTransaction`, `inspectPredictionTransaction`, both on top of the shared
   allow-list and transfer rules in `solana/inspect.ts`). Anything unexpected fails closed.
3. `LocalKeypairSigner` is for devnet and tests only (it refuses `mainnet-beta`).

## What's here

| Module | |
| --- | --- |
| `phoenix/client.ts` | Phoenix programs, market parameters and `inspectPhoenixTransaction` |
| `phoenix/executor.ts` | `PhoenixExecutor`: isolated perp positions with take-profit and stop held on Phoenix, optional Flight builder fee, `dryRun` |
| `jupiter-prediction/api.ts` | Jupiter prediction markets API client |
| `jupiter-prediction/inspect.ts` | `inspectPredictionTransaction`: buy, sell and claim transactions |
| `jupiter-prediction/executor.ts` | `JupiterPredictionExecutor`: market orders, sells, claims of resolved markets |
| `solana/inspect.ts` | Shared transaction inspection: resolves lookup tables, enforces the allow-list and transfer rules |
| `solana/programs.ts` | Program ids and mints |
| `solana/signer.ts` | `Signer`, `LocalKeypairSigner`, `TurnkeySigner`, `TurnkeyApiKeyStamper` |
| `router.ts` | `RoutingExecutor`: one engine `Executor` that dispatches Phoenix perps and Jupiter outcomes, and rejects anything else |

## How the engine routes live intents

The engine (`@jinx/engine`) owns intent evaluation, risk, positions and exit monitoring. It calls
a single `Executor.execute(OrderRequest)`. Every executor here is structurally the engine's
`Executor`; `test/engine-conformance.test.ts` checks this against `packages/engine/src/executor.ts`.
This package does not depend on `@jinx/engine`, so there is no package cycle.

## What's tested

`npm test -w @jinx/execution`: transaction inspection (clean transactions pass, attack shapes are
blocked), the Turnkey request shape and P-256 stamp, the devnet signer, Phoenix order building and
simulation, Jupiter prediction buys, sells and claims, and routing.
