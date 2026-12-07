import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { instrumentKey, validateStrategy, type Strategy } from "@jinx/strategy";
import { examples } from "@jinx/strategy/examples";

/** Seeded examples that were removed from the code. */
const RETIRED_EXAMPLES = ["el-nino-harvest", "pump-momentum", "eth-catalyst-spread", "nvdax-earnings-drift", "farm-paper-btc", "paper-loop-btc", "cold-snap", "btc-new-moon"];

/** Entries removed at their owner's request: [id, created before]. The date keeps a later strategy that happens to get the same id. */
const REMOVED_ENTRIES: [string, number][] = [["ray-buy-now", Date.UTC(2026, 9, 17)], ["saylor-buys", Date.UTC(2026, 9, 18)]];

/**
 * A strategy's rules without its instruments (which get resolved from placeholders to real ones).
 * Where a perp trades does count, and so does an outcome on Hyperliquid or Polymarket (watch-only),
 * so examples moved to Phoenix and Jupiter replace their older seeded copies.
 */
const placeOf = (i: { kind: string; venue?: string } | undefined) => (!i ? null : i.kind === "perp" ? `perp:${i.venue}` : i.kind === "outcome" ? `outcome:${i.venue === "hyperliquid" ? "hl" : i.venue === "polymarket" ? "pm" : "any"}` : i.kind);
const rulesOf = (s: Strategy) =>
  JSON.stringify({
    signals: s.signals.map((x) => [x.id, x.kind, x.label ?? null]),
    triggers: s.triggers,
    actions: s.actions.map((a) => ({ ...a, instrument: undefined, target: undefined, legs: undefined, place: a.type === "open" ? placeOf(a.instrument) : null })),
  });

/** A number to two significant figures, so a copy that moved a threshold by a hair still matches. */
const sig2 = (v: number) => (v === 0 || !Number.isFinite(v) ? v : Number(v.toPrecision(2)));

/**
 * What a strategy does, independent of how it's written: which signals on which markets, the
 * conditions (thresholds to two significant figures), what it opens where, which way and at what
 * leverage, and its exits. Names, ids, labels, wording and sizes don't count, so a strategy someone
 * rebuilt from the same idea (or the same prompt) has the same fingerprint as the original.
 */
export function fingerprint(s: Strategy): string {
  const sigKey = new Map<string, string>();
  for (const x of s.signals) {
    const p = x.params as Record<string, unknown>;
    const inst = p.instrument ? instrumentKey(p.instrument as never) : null;
    sigKey.set(x.id, `${x.kind}:${inst ?? JSON.stringify(Object.fromEntries(Object.entries(p).sort()))}`);
  }
  const norm = (v: unknown): unknown => {
    if (typeof v === "number") return sig2(v);
    if (typeof v === "string") return v.replace(/^([a-z][a-z0-9_]*)\.([a-z0-9_]+)$/, (m, id: string, f: string) => (sigKey.has(id) ? `${sigKey.get(id)}.${f}` : m));
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !["id", "label", "message", "cooldownMinutes", "maxFires", "forMinutes"].includes(k)).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, norm(x)]));
    return v;
  };
  const actions = s.actions.map((a) => {
    const o = a as Record<string, unknown>;
    const inst = "instrument" in a && a.instrument ? instrumentKey(a.instrument as never) : null;
    return { type: a.type, inst, side: o.side ?? null, lev: typeof o.leverage === "number" ? sig2(o.leverage) : null, exits: norm(o.exits ?? null), leader: norm(o.leader ?? null) };
  });
  const body = {
    signals: [...sigKey.values()].sort(),
    triggers: s.triggers.map((t) => JSON.stringify(norm(t.when))).sort(),
    actions: actions.map((a) => JSON.stringify(a)).sort(),
  };
  return createHash("sha1").update(JSON.stringify(body)).digest("hex").slice(0, 20);
}

/** Public strategy library: saved, shareable, forkable strategy documents. */

export interface LibraryEntry {
  id: string;
  strategy: Strategy;
  author: string;
  forkedFrom: string | null;
  forks: number;
  createdAt: number;
  updatedAt: number;
  /** Shown on /strategies and the leaderboard. Saving keeps a strategy to yourself; publishing shares it. */
  published: boolean;
  publishedAt: number | null;
  /** The creator's own one-line description, shown instead of the thesis when set. */
  summary: string | null;
  /** The creator chose to show their X handle with it. */
  showHandle: boolean;
  fingerprint: string;
}

export class StrategyLibrary {
  private db: DatabaseSync;
  /** True on the boot that added publishing to an older library (the app decides what to publish). */
  readonly addedPublishing: boolean = false;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS strategies (
        id TEXT PRIMARY KEY,
        doc TEXT NOT NULL,
        author TEXT NOT NULL,
        forked_from TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    // Publishing came later: the columns are added to an existing library (unpublished, until decided).
    const cols = new Set((this.db.prepare("PRAGMA table_info(strategies)").all() as { name: string }[]).map((c) => c.name));
    this.addedPublishing = !cols.has("published");
    for (const [c, def] of [["published", "INTEGER NOT NULL DEFAULT 0"], ["published_at", "INTEGER"], ["summary", "TEXT"], ["show_handle", "INTEGER NOT NULL DEFAULT 0"], ["fingerprint", "TEXT"]] as const)
      if (!cols.has(c)) this.db.exec(`ALTER TABLE strategies ADD COLUMN ${c} ${def}`);
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM strategies").get() as { n: number }).n;
    // Strategies are anonymous: clear any names, emails or wallets stored before that rule.
    this.db.exec("UPDATE strategies SET author = '' WHERE author <> ''");
    if (count === 0) {
      examples.forEach((s) => this.publish(this.save(s, { author: "" }).id, {}));
    } else {
      // Examples taken out of the code leave the library too (only the seeded originals, never copies).
      for (const id of RETIRED_EXAMPLES) this.db.prepare("DELETE FROM strategies WHERE id = ? AND forked_from IS NULL").run(id);
      for (const [id, before] of REMOVED_ENTRIES) this.db.prepare("DELETE FROM strategies WHERE id = ? AND created_at < ?").run(id, before);
      // New examples join an existing library.
      for (const ex of examples) if (!this.get(ex.id)) this.publish(this.save(ex, { author: "" }).id, {});
      // Keep seeded examples in step with the code. Instruments may have been resolved since (real
      // mints and market ids), so only wording changes keep them; a change to the rules replaces the
      // whole document and the placeholders get resolved again on startup.
      const upd = this.db.prepare("UPDATE strategies SET doc = ?, updated_at = ? WHERE id = ? AND forked_from IS NULL");
      for (const ex of examples) {
        const cur = this.get(ex.id);
        if (!cur || cur.forkedFrom) continue;
        if (rulesOf(cur.strategy) !== rulesOf(ex)) upd.run(JSON.stringify(ex), Date.now(), ex.id);
        else if (cur.strategy.thesis !== ex.thesis || cur.strategy.name !== ex.name)
          upd.run(JSON.stringify({ ...cur.strategy, thesis: ex.thesis, name: ex.name }), Date.now(), ex.id);
      }
    }
    // Every row knows what it does (for spotting copies), and changed rules get a new fingerprint.
    const setFp = this.db.prepare("UPDATE strategies SET fingerprint = ? WHERE id = ?");
    for (const r of this.db.prepare("SELECT id, doc, fingerprint FROM strategies").all() as { id: string; doc: string; fingerprint: string | null }[]) {
      try {
        const fp = fingerprint(JSON.parse(r.doc) as Strategy);
        if (fp !== r.fingerprint) setFp.run(fp, r.id);
      } catch {
        // an unreadable row keeps no fingerprint
      }
    }
  }

  private row(r: Record<string, unknown>): LibraryEntry {
    const forks = (this.db.prepare("SELECT COUNT(*) AS n FROM strategies WHERE forked_from = ?").get(r.id as string) as { n: number }).n;
    return {
      id: r.id as string,
      strategy: JSON.parse(r.doc as string) as Strategy,
      author: r.author as string,
      forkedFrom: (r.forked_from as string | null) ?? null,
      forks,
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
      published: Boolean(r.published),
      publishedAt: (r.published_at as number | null) ?? null,
      summary: (r.summary as string | null) ?? null,
      showHandle: Boolean(r.show_handle),
      fingerprint: (r.fingerprint as string | null) ?? "",
    };
  }

  private freeId(base: string): string {
    const exists = this.db.prepare("SELECT 1 FROM strategies WHERE id = ?");
    if (!exists.get(base)) return base;
    for (let i = 2; ; i++) {
      const id = `${base.slice(0, 58)}-${i}`;
      if (!exists.get(id)) return id;
    }
  }

  /** Validates, assigns a unique id, stores. */
  save(input: unknown, opts: { author: string; forkedFrom?: string | null; replaceId?: string }): LibraryEntry {
    const v = validateStrategy(input);
    if (!v.ok) throw Object.assign(new Error("invalid strategy"), { issues: v.errors });
    const now = Date.now();
    if (opts.replaceId) {
      const strategy = { ...v.strategy, id: opts.replaceId };
      this.db.prepare("UPDATE strategies SET doc = ?, updated_at = ?, fingerprint = ? WHERE id = ?").run(JSON.stringify(strategy), now, fingerprint(strategy), opts.replaceId);
      return this.get(opts.replaceId)!;
    }
    const id = this.freeId(v.strategy.id);
    const strategy = { ...v.strategy, id, ...(opts.forkedFrom ? { forkedFrom: opts.forkedFrom } : {}) };
    this.db
      .prepare("INSERT INTO strategies (id, doc, author, forked_from, created_at, updated_at, fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, JSON.stringify(strategy), opts.author, opts.forkedFrom ?? null, now, now, fingerprint(strategy));
    return this.get(id)!;
  }

  get(id: string): LibraryEntry | null {
    const r = this.db.prepare("SELECT * FROM strategies WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? this.row(r) : null;
  }

  list(): LibraryEntry[] {
    return (this.db.prepare("SELECT * FROM strategies ORDER BY updated_at DESC").all() as Record<string, unknown>[]).map((r) => this.row(r));
  }

  /** What's shown to everyone, newest first. */
  published(): LibraryEntry[] {
    return (this.db.prepare("SELECT * FROM strategies WHERE published = 1 ORDER BY published_at DESC").all() as Record<string, unknown>[]).map((r) => this.row(r));
  }

  /** Share a strategy (its creator decides the name, a one-line description and whether their handle shows). */
  publish(id: string, o: { name?: string; summary?: string | null; showHandle?: boolean }): LibraryEntry | null {
    const cur = this.get(id);
    if (!cur) return null;
    const doc = o.name && o.name !== cur.strategy.name ? JSON.stringify({ ...cur.strategy, name: o.name }) : null;
    this.db
      .prepare("UPDATE strategies SET published = 1, published_at = COALESCE(published_at, ?), summary = ?, show_handle = ?, doc = COALESCE(?, doc), updated_at = ? WHERE id = ?")
      .run(Date.now(), o.summary?.trim() || null, o.showHandle ? 1 : 0, doc, Date.now(), id);
    return this.get(id);
  }

  unpublish(id: string): boolean {
    return Number(this.db.prepare("UPDATE strategies SET published = 0 WHERE id = ?").run(id).changes) > 0;
  }

  /** Published strategies doing exactly this (oldest first): the originals a copy is based on. */
  byFingerprint(fp: string): LibraryEntry[] {
    return (this.db.prepare("SELECT * FROM strategies WHERE published = 1 AND fingerprint = ? ORDER BY published_at ASC").all(fp) as Record<string, unknown>[]).map((r) => this.row(r));
  }

  fork(id: string, author: string): LibraryEntry | null {
    const src = this.get(id);
    if (!src) return null;
    return this.save(
      { ...src.strategy, id: `${src.strategy.id.slice(0, 50)}-fork`, name: `${src.strategy.name.slice(0, 72)} (fork)` },
      { author, forkedFrom: id }
    );
  }

  /** Seeded examples still pointing at placeholder instruments. */
  placeholderEntries(): LibraryEntry[] {
    return this.list().filter((e) => JSON.stringify(e.strategy).includes("ExampLeMint") || /"market":"[a-z0-9-]+-20\d\d[a-z0-9-]*"/.test(JSON.stringify(e.strategy)));
  }

  delete(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM strategies WHERE id = ?").run(id).changes) > 0;
  }

  close() {
    this.db.close();
  }
}
