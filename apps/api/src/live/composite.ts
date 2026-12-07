import { tradesSolana } from "./solana.ts";
import type { CreateDeploymentInput, DeploymentRecord, Engine, EngineEvent, ExitsPatch } from "@jinx/engine";
import type { Strategy } from "@jinx/strategy";

/**
 * One Engine facade over the paper engine (practice and alerts) and the live Solana engine (Phoenix
 * perps and Jupiter prediction markets from the user's own wallet). Each engine owns its deployments
 * and its own store, so practice and real money never share an executor. Routes talk to one Engine.
 */
export class CompositeEngine implements Engine {
  private readonly paper: Engine;
  private readonly solana: Engine | null;
  constructor(paper: Engine, solana: Engine | null = null) {
    this.paper = paper;
    this.solana = solana;
  }

  private all(): Engine[] {
    return [this.paper, this.solana].filter((e): e is Engine => e != null);
  }

  private async owner(id: string): Promise<Engine | null> {
    for (const e of this.all()) if (await e.getSnapshot(id)) return e;
    return null;
  }
  private async on<T>(id: string, fn: (e: Engine) => Promise<T>): Promise<T> {
    const e = await this.owner(id);
    if (!e) throw new Error(`unknown deployment ${id}`);
    return fn(e);
  }

  async createDeployment(input: CreateDeploymentInput): Promise<DeploymentRecord> {
    if (input.mode === "live") {
      if (!tradesSolana(input.strategy)) throw new Error("Jinx trades real money only on Phoenix perps and Jupiter prediction markets");
      if (!this.solana) throw new Error("live trading is not configured on this server");
      return this.solana.createDeployment(input);
    }
    return this.paper.createDeployment(input);
  }
  async listDeployments() {
    return (await Promise.all(this.all().map((e) => e.listDeployments()))).flat();
  }
  async getSnapshot(id: string) {
    for (const e of this.all()) {
      const s = await e.getSnapshot(id);
      if (s) return s;
    }
    return null;
  }
  getEvents(id: string, opts?: { sinceTs?: number; limit?: number }) {
    return this.on(id, (e) => e.getEvents(id, opts));
  }
  getFills(id: string) {
    return this.on(id, (e) => e.getFills(id));
  }
  pause(id: string) {
    return this.on(id, (e) => e.pause(id));
  }
  resume(id: string) {
    return this.on(id, (e) => e.resume(id));
  }
  stop(id: string) {
    return this.on(id, (e) => e.stop(id));
  }
  kill(id: string) {
    return this.on(id, (e) => e.kill(id));
  }
  tick(id: string, now?: number) {
    return this.on(id, (e) => e.tick(id, now));
  }
  start() {
    for (const e of this.all()) e.start();
  }
  async shutdown() {
    await Promise.all(this.all().map((e) => e.shutdown()));
  }
  note(id: string, type: "warning" | "error" | "notify", message: string, data?: Record<string, unknown>) {
    return this.on(id, async (e) => {
      await e.note?.(id, type, message, data);
    });
  }
  checkExits(id: string, prices?: Record<string, number>) {
    return this.on(id, async (e) => (e.checkExits ? e.checkExits(id, prices) : undefined));
  }
  writeOff(id: string, positionId: string) {
    return this.on(id, async (e) => {
      if (!e.writeOff) throw new Error("writing off isn’t available");
      return e.writeOff(id, positionId);
    });
  }
  closePosition(id: string, positionId: string, fraction: number) {
    return this.on(id, (e) => {
      if (!e.closePosition) throw new Error("this engine can’t sell positions on request");
      return e.closePosition(id, positionId, fraction);
    });
  }
  decide(id: string, key: string, approve: boolean) {
    return this.on(id, (e) => {
      if (!e.decide) throw new Error("this engine can’t take answers on buys");
      return e.decide(id, key, approve);
    });
  }
  setExits(id: string, patch: ExitsPatch, positionIds?: string[]) {
    return this.on(id, (e) => {
      if (!e.setExits) throw new Error("this engine can’t change exits");
      return e.setExits(id, patch, positionIds);
    });
  }
  rearmTrigger(id: string, triggerId: string, note: string) {
    return this.on(id, (e) => {
      if (!e.rearmTrigger) throw new Error("this engine can’t re-arm rules");
      return e.rearmTrigger(id, triggerId, note);
    });
  }
  updateStrategy(id: string, strategy: Strategy) {
    return this.on(id, (e) => {
      if (!e.updateStrategy) throw new Error("this engine can’t change rules");
      return e.updateStrategy(id, strategy);
    });
  }
  reconcilePosition(id: string, positionId: string, heldQty: number) {
    return this.on(id, (e) => (e.reconcilePosition ? e.reconcilePosition(id, positionId, heldQty) : Promise.resolve(0)));
  }
  subscribe(listener: (e: EngineEvent) => void) {
    const offs = this.all().map((e) => e.subscribe(listener));
    return () => {
      for (const off of offs) off();
    };
  }
}
