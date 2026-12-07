import type { SignalProvider } from "../types.ts";
import { defineProvider, type Fields } from "./common.ts";

/**
 * calendar signal: hours until the next / since the last scheduled event.
 *
 * - custom: computed exactly from `at`.
 * - fomc / cpi / nfp / ecb / boj / boe / earnings: from the STATIC tables below (no free,
 *   keyless, reliable API). The rate decisions and the CPI and jobs reports are the central
 *   banks' and the BLS's published schedules (through 2027); earnings dates are best-effort
 *   estimates from the usual cadence and MUST be refreshed (or replaced by a feed) before
 *   relying on them. Times are UTC.
 */

/** FOMC statement times (14:00 ET on the last meeting day). Checked against the Fed's calendar 2026-10-20 (2027 is tentative until each previous meeting confirms it). */
export const FOMC_DATES: readonly string[] = [
  "2026-01-28T19:00:00Z", "2026-03-18T18:00:00Z", "2026-04-29T18:00:00Z", "2026-06-17T18:00:00Z",
  "2026-07-29T18:00:00Z", "2026-09-16T18:00:00Z", "2026-10-28T18:00:00Z", "2026-12-09T19:00:00Z",
  "2027-01-27T19:00:00Z", "2027-03-17T18:00:00Z", "2027-04-28T18:00:00Z", "2027-06-09T18:00:00Z",
  "2027-07-28T18:00:00Z", "2027-09-15T18:00:00Z", "2027-10-27T18:00:00Z", "2027-12-08T19:00:00Z",
];

/** US CPI releases (08:30 ET). From November 2026 on, checked against the BLS schedule 2026-10-20. */
export const CPI_DATES: readonly string[] = [
  "2026-01-13T13:30:00Z", "2026-02-11T13:30:00Z", "2026-03-11T12:30:00Z", "2026-04-10T12:30:00Z",
  "2026-05-12T12:30:00Z", "2026-06-10T12:30:00Z", "2026-07-14T12:30:00Z", "2026-08-12T12:30:00Z",
  "2026-09-11T12:30:00Z", "2026-10-14T12:30:00Z", "2026-11-10T13:30:00Z", "2026-12-10T13:30:00Z",
  "2027-01-13T13:30:00Z", "2027-02-11T13:30:00Z", "2027-03-10T13:30:00Z", "2027-04-13T12:30:00Z",
  "2027-05-12T12:30:00Z", "2027-06-10T12:30:00Z", "2027-07-14T12:30:00Z", "2027-08-11T12:30:00Z",
  "2027-09-14T12:30:00Z", "2027-10-14T12:30:00Z", "2027-11-10T13:30:00Z", "2027-12-10T13:30:00Z",
];

/** US jobs reports (Employment Situation, "NFP", 08:30 ET). Checked against the BLS schedule 2026-10-24. */
export const NFP_DATES: readonly string[] = [
  "2026-02-11T13:30:00Z", "2026-03-06T13:30:00Z", "2026-04-03T12:30:00Z", "2026-05-08T12:30:00Z",
  "2026-06-05T12:30:00Z", "2026-07-02T12:30:00Z", "2026-08-07T12:30:00Z", "2026-09-04T12:30:00Z",
  "2026-10-02T12:30:00Z", "2026-11-06T13:30:00Z", "2026-12-04T13:30:00Z",
  "2027-01-08T13:30:00Z", "2027-02-05T13:30:00Z", "2027-03-05T13:30:00Z", "2027-04-02T12:30:00Z",
  "2027-05-07T12:30:00Z", "2027-06-04T12:30:00Z", "2027-07-02T12:30:00Z", "2027-08-06T12:30:00Z",
  "2027-09-03T12:30:00Z", "2027-10-08T12:30:00Z", "2027-11-05T12:30:00Z", "2027-12-03T13:30:00Z",
];

/** ECB rate decisions (14:15 Frankfurt time, the second day of each monetary policy meeting). Checked against the ECB's schedule 2026-10-24. */
export const ECB_DATES: readonly string[] = [
  "2026-02-05T13:15:00Z", "2026-03-19T13:15:00Z", "2026-04-30T12:15:00Z", "2026-06-11T12:15:00Z",
  "2026-07-23T12:15:00Z", "2026-09-10T12:15:00Z", "2026-10-29T13:15:00Z", "2026-12-17T13:15:00Z",
  "2027-02-04T13:15:00Z", "2027-03-18T13:15:00Z", "2027-04-29T12:15:00Z", "2027-06-10T12:15:00Z",
  "2027-07-22T12:15:00Z", "2027-09-09T12:15:00Z", "2027-10-28T12:15:00Z", "2027-12-16T13:15:00Z",
];

/**
 * Bank of Japan rate decisions: the second day of each Monetary Policy Meeting. The BoJ has no set
 * time (usually around noon in Tokyo), so these say 12:00 JST. Checked against the BoJ's schedule 2026-10-24.
 */
export const BOJ_DATES: readonly string[] = [
  "2026-01-23T03:00:00Z", "2026-03-19T03:00:00Z", "2026-04-28T03:00:00Z", "2026-06-16T03:00:00Z",
  "2026-07-31T03:00:00Z", "2026-09-18T03:00:00Z", "2026-10-30T03:00:00Z", "2026-12-18T03:00:00Z",
  "2027-01-22T03:00:00Z", "2027-03-18T03:00:00Z", "2027-04-28T03:00:00Z", "2027-06-11T03:00:00Z",
  "2027-07-22T03:00:00Z", "2027-09-22T03:00:00Z", "2027-10-29T03:00:00Z", "2027-12-17T03:00:00Z",
];

/** Bank of England rate decisions (12:00 London time). Checked against the Bank's MPC dates 2026-10-24. */
export const BOE_DATES: readonly string[] = [
  "2026-02-05T12:00:00Z", "2026-03-19T12:00:00Z", "2026-04-30T11:00:00Z", "2026-06-18T11:00:00Z",
  "2026-07-30T11:00:00Z", "2026-09-17T11:00:00Z", "2026-11-05T12:00:00Z", "2026-12-17T12:00:00Z",
  "2027-02-04T12:00:00Z", "2027-03-18T12:00:00Z", "2027-04-29T11:00:00Z", "2027-06-17T11:00:00Z",
  "2027-07-29T11:00:00Z", "2027-09-16T11:00:00Z", "2027-11-04T12:00:00Z", "2027-12-16T12:00:00Z",
];

const SCHEDULES = { fomc: FOMC_DATES, cpi: CPI_DATES, nfp: NFP_DATES, ecb: ECB_DATES, boj: BOJ_DATES, boe: BOE_DATES } as const;

/** Earnings (after the US close unless noted). Estimated from each company's usual cadence. */
export const EARNINGS_DATES: Readonly<Record<string, readonly string[]>> = {
  NVDA: ["2026-02-25T21:20:00Z", "2026-05-27T20:20:00Z", "2026-08-26T20:20:00Z", "2026-11-18T21:20:00Z", "2027-02-24T21:20:00Z"],
  AAPL: ["2026-01-29T21:30:00Z", "2026-04-30T20:30:00Z", "2026-07-30T20:30:00Z", "2026-10-29T20:30:00Z", "2027-01-28T21:30:00Z"],
  MSFT: ["2026-01-28T21:30:00Z", "2026-04-29T20:30:00Z", "2026-07-29T20:30:00Z", "2026-10-28T20:30:00Z", "2027-01-27T21:30:00Z"],
  GOOGL: ["2026-02-04T21:30:00Z", "2026-04-28T20:30:00Z", "2026-07-28T20:30:00Z", "2026-10-28T20:30:00Z", "2027-02-02T21:30:00Z"],
  AMZN: ["2026-02-05T21:30:00Z", "2026-04-30T20:30:00Z", "2026-07-30T20:30:00Z", "2026-10-29T20:30:00Z", "2027-02-04T21:30:00Z"],
  META: ["2026-01-28T21:30:00Z", "2026-04-29T20:30:00Z", "2026-07-29T20:30:00Z", "2026-10-28T20:30:00Z", "2027-01-27T21:30:00Z"],
  TSLA: ["2026-01-28T21:30:00Z", "2026-04-22T20:30:00Z", "2026-07-22T20:30:00Z", "2026-10-21T20:30:00Z", "2027-01-27T21:30:00Z"],
  NFLX: ["2026-01-20T21:00:00Z", "2026-04-16T20:00:00Z", "2026-07-16T20:00:00Z", "2026-10-15T20:00:00Z", "2027-01-19T21:00:00Z"],
  AMD: ["2026-02-03T21:15:00Z", "2026-05-05T20:15:00Z", "2026-08-04T20:15:00Z", "2026-11-03T21:15:00Z", "2027-02-02T21:15:00Z"],
  COIN: ["2026-02-12T21:05:00Z", "2026-05-07T20:05:00Z", "2026-07-30T20:05:00Z", "2026-10-29T20:05:00Z", "2027-02-11T21:05:00Z"],
  PLTR: ["2026-02-02T21:05:00Z", "2026-05-04T20:05:00Z", "2026-08-03T20:05:00Z", "2026-11-02T21:05:00Z", "2027-02-01T21:05:00Z"],
  MSTR: ["2026-02-05T21:30:00Z", "2026-04-30T20:30:00Z", "2026-07-30T20:30:00Z", "2026-10-29T20:30:00Z", "2027-02-04T21:30:00Z"],
  HOOD: ["2026-02-10T21:05:00Z", "2026-04-29T20:05:00Z", "2026-07-29T20:05:00Z", "2026-10-28T20:05:00Z", "2027-02-09T21:05:00Z"],
  AVGO: ["2026-03-05T21:15:00Z", "2026-06-11T20:15:00Z", "2026-09-10T20:15:00Z", "2026-12-10T21:15:00Z", "2027-03-04T21:15:00Z"],
  TSM: ["2026-01-15T05:30:00Z", "2026-04-16T05:30:00Z", "2026-07-16T05:30:00Z", "2026-10-15T05:30:00Z", "2027-01-14T05:30:00Z"],
};

/** "xyz:NVDA" → "NVDA", "NVDAx" → "NVDA", "$nvda" → "NVDA". */
export function normalizeTicker(symbol: string): string {
  let s = symbol.trim().replace(/^\$/, "");
  const i = s.indexOf(":");
  if (i >= 0) s = s.slice(i + 1);
  const up = s.toUpperCase();
  if (!EARNINGS_DATES[up] && /x$/.test(s) && EARNINGS_DATES[up.slice(0, -1)]) return up.slice(0, -1);
  return up;
}

export function hoursAround(times: readonly number[], now: number): Fields {
  let next: number | null = null;
  let last: number | null = null;
  for (const t of times) {
    if (t > now && (next == null || t < next)) next = t;
    if (t <= now && (last == null || t > last)) last = t;
  }
  return {
    hours_until: next != null ? (next - now) / 3_600_000 : null,
    hours_since: last != null ? (now - last) / 3_600_000 : null,
  };
}

export function calendarFields(p: { event: "earnings" | keyof typeof SCHEDULES | "custom"; symbol?: string; at?: string }, now: number): Fields | null {
  const ms = (xs: readonly string[]) => xs.map((x) => Date.parse(x)).filter(Number.isFinite);
  switch (p.event) {
    case "custom": {
      // A deadline ("the session ends at…"): once it has passed, hours_until goes below zero, so
      // "hours_until ≤ 0" fires after it. (Recurring events keep null when no next one is known.)
      const at = p.at ? Date.parse(p.at) : NaN;
      return Number.isFinite(at) ? { hours_until: (at - now) / 3_600_000, hours_since: now >= at ? (now - at) / 3_600_000 : null } : null;
    }
    case "earnings": {
      if (!p.symbol) return null;
      const dates = EARNINGS_DATES[normalizeTicker(p.symbol)];
      return dates ? hoursAround(ms(dates), now) : null;
    }
    default:
      return hoursAround(ms(SCHEDULES[p.event]), now);
  }
}

export function calendarProvider(): SignalProvider {
  return defineProvider(["calendar"], "live", async (s, now) => calendarFields(s.params, now));
}
