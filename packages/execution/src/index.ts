/**
 * @jinx/execution: live, non-custodial execution on Solana.
 *
 * - Phoenix perps and Jupiter prediction markets, signed by the user's own Solana trading wallet
 *   (Jinx is a limited signer). Every transaction Jinx builds is inspected before it is signed.
 */
export type { Executor, OrderRequest, ExecutionResult, FetchLike } from "./types.ts";
export { RoutingExecutor } from "./router.ts";

export * from "./solana/programs.ts";
export * from "./solana/inspect.ts";
export * from "./solana/signer.ts";
export * from "./phoenix/client.ts";
export * from "./phoenix/executor.ts";
export * from "./jupiter-prediction/index.ts";
