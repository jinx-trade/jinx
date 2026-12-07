import { DatabaseSync } from "node:sqlite";
import type { Strategy } from "@jinx/strategy";

/**
 * Autopilots: a goal ("$1,000, balanced"), the portfolio Jinx built for it (one run per sleeve), and
 * the weekly reviews where it decides what to change. Kept as one JSON document per autopilot.
 */

export type Risk = "careful" | "balanced" | "bold";

export interface Goal {
  amountUsd: number;
  risk: Risk;
  /** What the person is into or wants to avoid, in their words. */
  focus?: string;
}

export interface SleeveBacktest {
  days: number;
  returnPct: number;
  maxDrawdownPct: number;
  trades: number;
  winRatePct: number | null;
  /** How much of the strategy's data had history: "none" means it couldn't really be tested. */
  quality: "full" | "partial" | "none";
  note: string;
}

export interface Sleeve {
  /** Short and unique within the autopilot: "BTC trend", "Fed odds". */
  name: string;
  weightPct: number;
  allocationUsd: number;
  /** Why this sleeve is in the portfolio, one sentence. */
  why: string;
  /** What Jinx was asked to draft. */
  thesis: string;
  strategy: Strategy;
  rationale: string;
  backtest: SleeveBacktest | null;
  deploymentId?: string;
  status?: "running" | "paused" | "replaced" | "failed";
  error?: string;
}

export interface Change {
  type: "keep" | "replace" | "pause" | "resume";
  sleeve: string;
  why: string;
  /** For "replace": the new idea to draft in its place. */
  thesis?: string;
}

export interface Review {
  at: number;
  summary: string;
  changes: Change[];
  applied: boolean;
  appliedAt?: number;
  /** What couldn't be done when it was applied. */
  errors?: string[];
}

export interface Autopilot {
  id: string;
  userId: string;
  goal: Goal;
  mode: "paper" | "live";
  status: "draft" | "running" | "paused" | "stopped";
  /** The plan in two or three sentences. */
  summary: string;
  sleeves: Sleeve[];
  reviews: Review[];
  /** Apply review changes without asking (practice only). */
  autoApply: boolean;
  createdAt: number;
  startedAt?: number;
  nextReviewAt?: number;
}

export const REVIEW_EVERY_MS = 7 * 86_400_000;

export class AutopilotStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS autopilots (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, status TEXT NOT NULL, next_review INTEGER, doc TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS autopilots_user ON autopilots(user_id)`);
  }

  put(a: Autopilot): Autopilot {
    this.db
      .prepare(`INSERT INTO autopilots (id, user_id, status, next_review, doc, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, next_review = excluded.next_review, doc = excluded.doc, updated_at = excluded.updated_at`)
      .run(a.id, a.userId, a.status, a.nextReviewAt ?? null, JSON.stringify(a), Date.now());
    return a;
  }

  get(id: string): Autopilot | null {
    const r = this.db.prepare(`SELECT doc FROM autopilots WHERE id = ?`).get(id) as { doc: string } | undefined;
    return r ? (JSON.parse(r.doc) as Autopilot) : null;
  }

  ofUser(userId: string): Autopilot[] {
    return (this.db.prepare(`SELECT doc FROM autopilots WHERE user_id = ? ORDER BY updated_at DESC`).all(userId) as { doc: string }[]).map((r) => JSON.parse(r.doc) as Autopilot);
  }

  /** Running autopilots whose weekly review is due. */
  due(now: number): Autopilot[] {
    return (this.db.prepare(`SELECT doc FROM autopilots WHERE status = 'running' AND next_review IS NOT NULL AND next_review <= ?`).all(now) as { doc: string }[]).map((r) => JSON.parse(r.doc) as Autopilot);
  }

  /** Plans drafted today by this user (each one costs several AI drafts). */
  plansSince(userId: string, since: number): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM autopilots WHERE user_id = ? AND json_extract(doc, '$.createdAt') >= ?`).get(userId, since) as { n: number }).n;
  }
}
