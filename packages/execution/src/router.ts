import type { ExecutionResult, Executor, OrderRequest } from "./types.ts";

/**
 * One engine `Executor` that routes each order to the venue executor for its instrument: Phoenix
 * perps → `phoenix`, Jupiter prediction outcomes → `jupiterPrediction`. Anything else (including
 * instruments older strategies may still hold) is rejected, never paper-filled.
 * Pass it to `createEngine({ executor })`.
 */
export class RoutingExecutor implements Executor {
  readonly mode = "live" as const;
  private readonly routes: { phoenix?: Executor; jupiterPrediction?: Executor };
  constructor(routes: { phoenix?: Executor; jupiterPrediction?: Executor }) {
    this.routes = routes;
  }

  route(req: OrderRequest): Executor | null {
    const i = req.instrument;
    if (i.kind === "perp" && (i.venue === "phoenix" || !i.venue)) return this.routes.phoenix ?? null;
    if (i.kind === "outcome" && i.venue === "jupiter") return this.routes.jupiterPrediction ?? null;
    return null;
  }

  async execute(req: OrderRequest, now: number): Promise<ExecutionResult> {
    const ex = this.route(req);
    if (!ex) return { status: "rejected", reason: `Jinx only trades Phoenix perps and Jupiter prediction markets (${req.instrumentKey})` };
    if (ex.mode !== "live") return { status: "rejected", reason: "refusing to route a live order to a paper executor" };
    return ex.execute(req, now);
  }
}
