import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeploymentRecord, DeploymentSnapshot, Engine } from "@jinx/engine";
import { examples } from "@jinx/strategy/examples";
import { Accounts } from "../src/lib/accounts.ts";
import { fingerprint, StrategyLibrary } from "../src/lib/library.ts";
import { keepPublished, MIN_POOL, runSource, StrategyStatsService } from "../src/lib/strategy-stats.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "jinx-cr-"));

describe("creators", () => {
  it("a strategy rebuilt from the same idea has the same fingerprint; different rules don't", () => {
    const s = examples.find((x) => x.id === "eth-breakout-20x")!;
    const rebuilt = {
      ...s,
      id: "my-eth-thing",
      name: "My ETH breakout",
      thesis: "different words",
      signals: s.signals.map((x, i) => ({ ...x, id: `sig_${i}` })),
      triggers: s.triggers.map((t) => ({ ...t, id: "go", label: "Go", when: JSON.parse(JSON.stringify(t.when).replaceAll("eth_px.", "sig_0.").replaceAll("eth_funding.", "sig_1.")) })),
      actions: s.actions.map((a) => ({ ...a, id: "buy", on: ["go"], size: { unit: "usd" as const, value: 999 } })),
    };
    expect(fingerprint(rebuilt as never)).toBe(fingerprint(s));
    const other = { ...s, triggers: s.triggers.map((t) => ({ ...t, when: JSON.parse(JSON.stringify(t.when).replace("1600", "3100")) })) };
    expect(fingerprint(other as never)).not.toBe(fingerprint(s));
  });

  it("saving keeps a strategy private; publishing shows it, with the creator's name and description", () => {
    const lib = new StrategyLibrary(join(tmp(), "lib.db"));
    const e = lib.save({ ...examples[0]!, id: "mine" }, { author: "" });
    expect(e.published).toBe(false);
    expect(lib.published().some((x) => x.id === "mine")).toBe(false);
    const p = lib.publish("mine", { name: "ETH breakout, tuned", summary: "Breakouts with cheap funding.", showHandle: true })!;
    expect(p).toMatchObject({ published: true, summary: "Breakouts with cheap funding.", showHandle: true });
    expect(p.strategy.name).toBe("ETH breakout, tuned");
    expect(lib.byFingerprint(fingerprint(examples[0]!)).map((x) => x.id)).toContain("mine");
    lib.unpublish("mine");
    expect(lib.published().some((x) => x.id === "mine")).toBe(false);
  });

  it("counts runs, people and pooled results (only from enough runs that traded)", async () => {
    const lib = new StrategyLibrary(join(tmp(), "lib.db"));
    const accounts = new Accounts(join(tmp(), "a.db"));
    const runs: DeploymentRecord[] = [];
    const snaps = new Map<string, Partial<DeploymentSnapshot>>();
    const add = (id: string, owner: string, mode: "live" | "paper", pnl: number | null) => {
      runs.push({ id, strategy: { ...examples[0]!, name: "renamed" }, mode, allocationUsd: 100, caps: {}, status: "running", intervalSec: 30, createdAt: Date.now(), updatedAt: Date.now() });
      accounts.setDeploymentOwner(id, owner);
      accounts.kvSet(`run_source:${id}`, examples[0]!.id);
      snaps.set(id, { realizedPnlUsd: pnl ?? 0, unrealizedPnlUsd: 0, investedUsd: pnl == null ? null : 100 });
    };
    add("a", "u1", "live", 10);
    add("b", "u2", "live", -5);
    add("c", "u2", "live", 20);
    add("d", "u3", "paper", 4);
    add("e", "u3", "paper", null); // never traded
    const engine = { listDeployments: async () => runs, getSnapshot: async (id: string) => ({ deployment: runs.find((r) => r.id === id)!, ...snaps.get(id) }) } as unknown as Engine;
    const st = (await new StrategyStatsService({ engine, library: lib, accounts }).all()).get(examples[0]!.id)!;
    expect(st).toMatchObject({ runs: 5, people: 3, running: 5, runs7d: 5 });
    expect(st.live).toEqual({ runs: 3, median: 10, inProfit: 2 / 3 });
    expect(st.practice).toEqual({ runs: 1, median: null, inProfit: null });
    expect(MIN_POOL).toBe(3);
    expect(st.creator).toBeNull();
    // The creator's own shared real-money run stands for it until it can be pooled; unshared runs don't.
    accounts.setStrategyOwner(examples[0]!.id, "u2");
    accounts.setShared("c", true);
    const again = new StrategyStatsService({ engine, library: lib, accounts });
    expect((await again.all()).get(examples[0]!.id)!.creator).toEqual({ returnPct: 20, runs: 1 });
    // A run started before publishing, with the same id and rules, still counts as from it.
    expect(runSource(undefined, lib, { id: "old", createdAt: Date.now() + 1, strategy: examples[0]! })).toBe(examples[0]!.id);
  });

  it("keeps public only what people saved, ran and wrote readably", () => {
    const base = { id: "x", strategy: { ...examples[0]!, name: "Fine" }, author: "", forkedFrom: null, forks: 0, createdAt: 0, updatedAt: 0, published: false, publishedAt: null, summary: null, showHandle: false, fingerprint: "" };
    const ran = { runs: 1 } as never;
    expect(keepPublished(base, "u1", ran)).toBe(true);
    expect(keepPublished({ ...base, strategy: { ...base.strategy, name: "Thesis watch" } }, "u1", ran)).toBe(false);
    expect(keepPublished(base, null, ran)).toBe(false);
    expect(keepPublished(base, "u1", { runs: 0 } as never)).toBe(false);
  });
});
