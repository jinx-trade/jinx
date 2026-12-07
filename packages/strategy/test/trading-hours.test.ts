import { describe, expect, it } from "vitest";
import { inTradingHours } from "../src/index.ts";

describe("trading hours", () => {
  const at = (iso: string) => Date.parse(iso);
  it("reads the hours in their own time zone", () => {
    const h = { from: "14:00", to: "22:00", tz: "Europe/Stockholm" };
    expect(inTradingHours(h, at("2026-10-20T12:30:00Z"))).toBe(true); // 14:30 in Stockholm (CEST)
    expect(inTradingHours(h, at("2026-10-20T11:30:00Z"))).toBe(false); // 13:30
    expect(inTradingHours(h, at("2026-10-20T20:00:00Z"))).toBe(false); // 22:00 is the end
  });
  it("runs past midnight, and only on the days given", () => {
    const night = { from: "22:00", to: "02:00", tz: "UTC", days: ["fri" as const] };
    expect(inTradingHours(night, at("2026-10-23T23:00:00Z"))).toBe(true); // Friday 23:00
    expect(inTradingHours(night, at("2026-10-24T01:00:00Z"))).toBe(true); // Saturday 01:00 belongs to Friday night
    expect(inTradingHours(night, at("2026-10-24T23:00:00Z"))).toBe(false); // Saturday 23:00
    expect(inTradingHours({ from: "09:00", to: "17:00", tz: "Not/AZone" }, at("2026-10-24T03:00:00Z"))).toBe(true);
  });
});
