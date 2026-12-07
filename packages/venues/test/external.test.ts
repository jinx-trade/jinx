import { describe, expect, it } from "vitest";
import { etfFlowFields, fxPair, noaaFields, parseFredCsv, parseNoaaWeekly, pegFields, seriesChanges, yoyPct } from "../src/signals/external.ts";
import { calendarFields, hoursAround, normalizeTicker } from "../src/signals/calendar.ts";
import { fixtureText } from "./helpers.ts";

describe("NOAA CPC weekly Niño", () => {
  const weeks = parseNoaaWeekly(fixtureText("noaa_wksst9120.for"));

  it("parses fixed-width rows (incl. abutting negative anomalies)", () => {
    expect(weeks).toHaveLength(5);
    expect(weeks[4]!.week).toBe(Date.UTC(2026, 9, 7));
    expect(weeks[4]!.nino34).toEqual({ sst: 30.0, anom: 3.3 });
    const neg = parseNoaaWeekly(" 02SEP1981     20.6-0.1     24.8-0.1     26.5-0.2     28.3-0.3");
    expect(neg[0]!.nino34.anom).toBe(-0.2);
    expect(neg[0]!.nino12).toEqual({ sst: 20.6, anom: -0.1 });
  });

  it("produces value and change_7d", () => {
    expect(noaaFields(weeks, "nino34_anomaly")).toEqual({ value: 3.3, change_7d: 0.1 });
    expect(noaaFields(weeks, "nino4_anomaly")).toEqual({ value: 1.3, change_7d: 0.1 });
    expect(noaaFields(weeks, "unknown_series")).toBeNull();
  });
});

describe("macro", () => {
  it("parses FRED CSV and computes 1d / 5d changes over observations", () => {
    const rows = parseFredCsv(fixtureText("fred_dgs2.csv"));
    expect(rows.at(-1)).toEqual({ date: "2026-10-08", value: 4.75 });
    expect(seriesChanges(rows.map((r) => r.value))).toEqual({ value: 4.75, change_1d: -0.02, change_5d: -0.03 });
    expect(parseFredCsv("observation_date,X\n2026-01-01,.\n2026-01-02,1.5")).toEqual([{ date: "2026-01-02", value: 1.5 }]);
  });

  it("reads a stablecoin's peg", () => {
    const r = { "usd-coin": { usd: 0.97, usd_24h_change: -3 } };
    const f = pegFields(r, "usd-coin")!;
    expect(f.value).toBe(0.97);
    expect(f.change_1d).toBeCloseTo(-0.03, 6);
    expect(pegFields(r, "tether")).toBeNull();
  });

  it("turns a monthly index into a yearly rate", () => {
    const month = (i: number) => `${2024 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-01`;
    const idx = Array.from({ length: 14 }, (_, i) => ({ date: month(i), value: 100 + i * 0.25 }));
    expect(yoyPct(idx)).toEqual([3, 2.99]);
    expect(seriesChanges(yoyPct(idx))).toEqual({ value: 2.99, change_1d: -0.01, change_5d: null });
    // A missing month doesn't shift the comparison to the wrong one.
    const gap = idx.filter((r) => r.date !== "2024-10-01");
    expect(yoyPct(gap)).toEqual([3, 2.99]);
  });

  it("reads spot ETF flows in $ millions, oldest to newest", () => {
    const rows = [
      { date: "2026-10-16", total_net_inflow: "-55066297.0000" },
      { date: "2026-10-14", total_net_inflow: 120_000_000 },
      { date: "2026-10-15", total_net_inflow: null },
      { date: "2026-10-17", total_net_inflow: 512_340_000 },
    ];
    expect(etfFlowFields(rows)).toEqual({ value: 512.34, change_1d: 567.41, change_5d: null });
    expect(etfFlowFields([])).toBeNull();
  });

  it("recognises FX pairs", () => {
    expect(fxPair("USDBRL")).toEqual(["USD", "BRL"]);
    expect(fxPair("eur/usd")).toEqual(["EUR", "USD"]);
    expect(fxPair("US2Y")).toBeNull();
  });
});

describe("calendar", () => {
  const now = Date.parse("2026-10-12T13:00:00Z");

  it("custom events are exact", () => {
    expect(calendarFields({ event: "custom", at: "2026-10-13T13:00:00Z" }, now)).toEqual({ hours_until: 24, hours_since: null });
    // A passed deadline counts below zero, so "when the session ends" (hours_until ≤ 0) fires after it.
    expect(calendarFields({ event: "custom", at: "2026-10-12T10:00:00Z" }, now)).toEqual({ hours_until: -3, hours_since: 3 });
    expect(calendarFields({ event: "custom" }, now)).toBeNull();
  });

  it("FOMC / earnings use the static tables", () => {
    const fomc = calendarFields({ event: "fomc" }, now)!;
    expect(fomc.hours_until).toBe((Date.parse("2026-10-28T18:00:00Z") - now) / 3_600_000);
    expect(fomc.hours_since).toBe((now - Date.parse("2026-09-16T18:00:00Z")) / 3_600_000);
    expect(calendarFields({ event: "earnings", symbol: "xyz:NVDA" }, now)!.hours_until).toBeGreaterThan(0);
    expect(calendarFields({ event: "earnings", symbol: "UNKNOWNCO" }, now)).toBeNull();
    expect(normalizeTicker("NVDAx")).toBe("NVDA");
    expect(normalizeTicker("$tsla")).toBe("TSLA");
    expect(hoursAround([], now)).toEqual({ hours_until: null, hours_since: null });
  });

  it("the jobs report and the ECB, BoJ and BoE decisions come from their published schedules", () => {
    const h = (iso: string) => (Date.parse(iso) - now) / 3_600_000;
    expect(calendarFields({ event: "nfp" }, now)).toEqual({ hours_until: h("2026-11-06T13:30:00Z"), hours_since: -h("2026-10-02T12:30:00Z") });
    expect(calendarFields({ event: "ecb" }, now)).toEqual({ hours_until: h("2026-10-29T13:15:00Z"), hours_since: -h("2026-09-10T12:15:00Z") });
    expect(calendarFields({ event: "boj" }, now)).toEqual({ hours_until: h("2026-10-30T03:00:00Z"), hours_since: -h("2026-09-18T03:00:00Z") });
    expect(calendarFields({ event: "boe" }, now)).toEqual({ hours_until: h("2026-11-05T12:00:00Z"), hours_since: -h("2026-09-17T11:00:00Z") });
  });
});
