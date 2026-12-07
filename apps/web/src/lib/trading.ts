"use client";
import { useEffect, useState } from "react";
import type { Strategy } from "@jinx/strategy";
import { api } from "./api";
import { useAuth } from "./auth";

export type Venues = {
  /** Phoenix perps take real orders. */
  phoenix: boolean;
  /** Jupiter prediction markets take real orders. */
  predictions: boolean;
  /** The Solana trading wallet is set up on the server (both venues trade from it). */
  solana: boolean;
  /** Signal kinds Jinx only simulates (no live feed): fine for alerts, never for real trades. */
  simulated?: string[];
};
let cached: Promise<Venues> | null = null;

/**
 * Which venues take real orders right now (from the server), fetched once per page load. A venue
 * that is still open to early testers only counts as live for a signed-in tester.
 */
export function useTradingVenues(): Venues | null {
  const auth = useAuth();
  const signedIn = auth.enabled && auth.authenticated;
  const [v, setV] = useState<Venues | null>(null);
  const [solanaForMe, setSolanaForMe] = useState(false);
  useEffect(() => {
    if (!signedIn) return setSolanaForMe(false);
    let alive = true;
    void api
      .solanaStatus()
      .then((s) => alive && setSolanaForMe(s.enabled))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [signedIn]);
  useEffect(() => {
    cached ??= api
      .health()
      .then((h) => ({
        ...(h.trading ?? { phoenix: false, predictions: false, solana: false }),
        simulated: Object.entries(h.signals ?? {}).filter(([, m]) => m === "simulated").map(([k]) => k),
      }))
      .catch(() => {
        cached = null;
        return { phoenix: false, predictions: false, solana: false };
      });
    let alive = true;
    void cached.then((x) => alive && setV(x));
    return () => {
      alive = false;
    };
  }, []);
  return v && solanaForMe && !v.solana ? { ...v, solana: true } : v;
}

/** True when a strategy trades from the user's Solana wallet: Phoenix perps and Jupiter prediction markets. */
export function tradesSolana(s: Strategy | undefined): boolean {
  return Boolean(s?.actions.some((a) => a.type === "open" && ((a.instrument.kind === "perp" && a.instrument.venue === "phoenix") || (a.instrument.kind === "outcome" && a.instrument.venue === "jupiter"))));
}
