import { describe, expect, it } from "vitest";
import { skyFields, spaceWeatherFields } from "../src/signals/sky.ts";

const at = (iso: string) => Date.parse(iso);

describe("sky", () => {
  it("knows the moon: new and full moons, the phase, and a supermoon", () => {
    // Full moon 17 Oct 2024 11:26 UTC, the closest of the year (the "Hunter's supermoon").
    const full = skyFields(at("2024-10-17T11:26:00Z"));
    expect(full).toMatchObject({ full_moon: true, new_moon: false, supermoon: true, micromoon: false });
    expect(full.moon_illumination).toBeGreaterThan(0.99);
    expect(Math.min(full.hours_since_full_moon as number, full.hours_to_full_moon as number)).toBeLessThan(0.2);
    // Two days earlier: waxing, not yet full, ~48 hours to go.
    const before = skyFields(at("2024-10-15T11:26:00Z"));
    expect(before).toMatchObject({ full_moon: false, waxing: true, waning: false });
    expect(before.hours_to_full_moon as number).toBeGreaterThan(47.5);
    expect(before.hours_to_full_moon as number).toBeLessThan(48.5);
    // New moon 8 Apr 2024 18:21 UTC.
    const nm = skyFields(at("2024-04-08T18:21:00Z"));
    expect(nm.new_moon).toBe(true);
    // A few seconds either side of the exact moment: the cycle's very start or very end.
    const age = nm.moon_age_days as number;
    expect(Math.min(age, 29.53 - age)).toBeLessThan(0.1);
  });

  it("finds the eclipses", () => {
    // The total solar eclipse over North America, 8 Apr 2024 (peak ~18:17 UTC).
    const solar = skyFields(at("2024-04-08T18:17:00Z"));
    expect(solar.solar_eclipse).toBe(true);
    expect(skyFields(at("2024-04-09T06:00:00Z")).solar_eclipse).toBe(false);
    // The total lunar eclipse of 14 Mar 2025 (peak ~06:59 UTC).
    expect(skyFields(at("2025-03-14T06:59:00Z")).lunar_eclipse).toBe(true);
    const day = skyFields(at("2025-03-13T07:00:00Z"));
    expect(day.lunar_eclipse).toBe(false);
    expect(day.hours_to_lunar_eclipse as number).toBeGreaterThan(23);
    expect(day.hours_to_lunar_eclipse as number).toBeLessThan(25);
  });

  it("knows the seasons and the signs", () => {
    // March equinox 20 Mar 2025 09:01 UTC.
    const eq = skyFields(at("2025-03-20T09:01:00Z"));
    expect(eq).toMatchObject({ equinox: true, solstice: false });
    expect(skyFields(at("2025-03-22T09:00:00Z")).equinox).toBe(false);
    // Mid-November: the sun is in Scorpio (8); mid-April: Aries (1).
    expect(skyFields(at("2025-11-10T12:00:00Z")).sun_sign).toBe(8);
    expect(skyFields(at("2025-04-10T12:00:00Z")).sun_sign).toBe(1);
    const moon = skyFields(at("2025-06-01T00:00:00Z")).moon_sign as number;
    expect(moon).toBeGreaterThanOrEqual(1);
    expect(moon).toBeLessThanOrEqual(12);
  });

  it("knows when Mercury is retrograde (and counts down to the next spell)", () => {
    // Mercury retrograde 2025: 15 Mar–7 Apr, 18 Jul–11 Aug, 9–29 Nov.
    expect(skyFields(at("2025-03-25T00:00:00Z")).mercury_retrograde).toBe(true);
    expect(skyFields(at("2025-07-25T00:00:00Z")).mercury_retrograde).toBe(true);
    expect(skyFields(at("2025-11-20T00:00:00Z")).mercury_retrograde).toBe(true);
    const direct = skyFields(at("2025-06-01T00:00:00Z"));
    expect(direct.mercury_retrograde).toBe(false);
    const days = (direct.hours_to_mercury_retrograde as number) / 24;
    expect(days).toBeGreaterThan(46);
    expect(days).toBeLessThan(48);
    // Mars was retrograde from Dec 2024 to late Feb 2025; Venus from 1 Mar to 13 Apr 2025.
    expect(skyFields(at("2025-01-15T00:00:00Z")).mars_retrograde).toBe(true);
    expect(skyFields(at("2025-03-20T00:00:00Z")).venus_retrograde).toBe(true);
    expect(skyFields(at("2025-06-01T00:00:00Z")).venus_retrograde).toBe(false);
  });

  it("is quick enough for a backtest (a 90-day hourly run)", () => {
    const t0 = performance.now();
    for (let t = at("2025-01-01T00:00:00Z"); t < at("2025-04-01T00:00:00Z"); t += 3_600_000) skyFields(t);
    expect(performance.now() - t0).toBeLessThan(5_000);
  });
});

describe("space weather", () => {
  const now = at("2026-10-19T16:30:00Z");
  const kp = [{ time_tag: "2026-10-19T16:20:00", estimated_kp: 5.33, kp_index: 5 }];
  const flares = [
    { max_time: "2026-10-14T03:00:00Z", max_class: "X1.1" },
    { max_time: "2026-10-19T14:29:00Z", max_class: "M2.4" },
    { max_time: "2026-10-19T15:00:00Z", max_class: "C1.9" },
  ];
  const ssn = [{ Obsdate: "2026-10-19T00:00:00", swpc_ssn: 66 }];

  it("reads Kp, flares and sunspots", () => {
    expect(spaceWeatherFields(kp, flares, ssn, now)).toEqual({
      kp_index: 5.33,
      geomagnetic_storm: true,
      m_flare_24h: true,
      x_flare_24h: false,
      hours_since_m_flare: 2.02,
      hours_since_x_flare: 133.5,
      sunspot_number: 66,
    });
  });

  it("reads no flare in the past week as 168 hours, and stale Kp as unknown", () => {
    const f = spaceWeatherFields([{ time_tag: "2026-10-19T10:00:00", estimated_kp: 2 }], [{ max_time: "2026-10-19T15:00:00Z", max_class: "C1.0" }], [], now)!;
    expect(f.kp_index).toBeNull();
    expect(f.hours_since_x_flare).toBe(168);
    expect(f.x_flare_24h).toBe(false);
    expect(spaceWeatherFields([], [], [], now)).toBeNull();
  });
});
