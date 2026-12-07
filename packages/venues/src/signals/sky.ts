import { Body, Ecliptic, EclipticGeoMoon, GeoVector, MoonPhase, NextGlobalSolarEclipse, NextLunarEclipse, SearchGlobalSolarEclipse, SearchLunarEclipse, SearchMoonPhase, Seasons, SunPosition } from "astronomy-engine";
import type { SignalProvider } from "../types.ts";
import type { Http } from "../http.ts";
import { defineProvider, type Fields } from "./common.ts";

/**
 * sky: the moon, the sun and the planets, computed (astronomy-engine, no network), so it's exact and
 * works in backtests too. Signs are the tropical zodiac astrologers use (Aries = 1 … Pisces = 12).
 *
 * space_weather: NOAA's Space Weather Prediction Center, live only: the planetary Kp index, X-ray
 * flares from the GOES satellites and the daily sunspot number.
 *
 * Event lists (phases, eclipses, seasons, retrograde stations) are worked out once per year and
 * cached, so a backtest over thousands of minutes stays fast.
 */

const H = 3_600_000;
const DAY = 24 * H;
/** A new or full moon, an equinox or a solstice is "on" for 12 hours either side of the exact moment. */
const AROUND = 12 * H;
/** A full moon this close is a supermoon; this far, a micromoon (the usual thresholds). */
const SUPERMOON_KM = 362_000;
const MICROMOON_KM = 405_000;
const AU_KM = 149_597_870.7;
const SYNODIC_DAYS = 29.530588853;

export const SIGNS = ["Aries", "Taurus", "Gemini", "Cancer", "Leo", "Virgo", "Libra", "Scorpio", "Sagittarius", "Capricorn", "Aquarius", "Pisces"] as const;
const signOf = (lon: number) => Math.floor((((lon % 360) + 360) % 360) / 30) + 1;

function cachedByYear<T>(make: (year: number) => T): (year: number) => T {
  const memo = new Map<number, T>();
  return (year) => {
    let v = memo.get(year);
    if (v === undefined) {
      v = make(year);
      memo.set(year, v);
      if (memo.size > 64) memo.delete(memo.keys().next().value!);
    }
    return v;
  };
}

/** Exact moments of one moon phase (0 new, 180 full) from a little before the year to a little after. */
const phases = cachedByYear((year) => {
  const out: { new: number[]; full: number[] } = { new: [], full: [] };
  for (const [key, lon] of [["new", 0], ["full", 180]] as const) {
    let t = new Date(Date.UTC(year, 0, 1) - 40 * DAY);
    const end = Date.UTC(year + 1, 0, 1) + 40 * DAY;
    while (t.getTime() < end) {
      const hit = SearchMoonPhase(lon, t, 40);
      if (!hit) break;
      out[key].push(hit.date.getTime());
      t = new Date(hit.date.getTime() + DAY);
    }
  }
  return out;
});

/** Eclipse peaks (and how long a lunar one lasts) from a year before to a year after. */
const eclipses = cachedByYear((year) => {
  const from = new Date(Date.UTC(year - 1, 0, 1)), end = Date.UTC(year + 2, 0, 1);
  const lunar: { peak: number; half: number }[] = [];
  for (let e = SearchLunarEclipse(from); e.peak.date.getTime() < end; e = NextLunarEclipse(e.peak)) lunar.push({ peak: e.peak.date.getTime(), half: e.sd_penum * 60_000 });
  const solar: { peak: number; half: number }[] = [];
  // A solar eclipse's shadow takes a few hours to cross the Earth.
  for (let e = SearchGlobalSolarEclipse(from); e.peak.date.getTime() < end; e = NextGlobalSolarEclipse(e.peak)) solar.push({ peak: e.peak.date.getTime(), half: 3 * H });
  return { lunar, solar };
});

const seasons = cachedByYear((year) => {
  const s = Seasons(year);
  return { equinox: [s.mar_equinox.date.getTime(), s.sep_equinox.date.getTime()], solstice: [s.jun_solstice.date.getTime(), s.dec_solstice.date.getTime()] };
});

/** Geocentric ecliptic longitude of a planet (of date), in degrees. */
const lonOf = (body: Body, t: number) => Ecliptic(GeoVector(body, new Date(t), true)).elon;
/** Degrees per day it moves along the ecliptic now (negative: retrograde). */
function motion(body: Body, t: number): number {
  let d = lonOf(body, t + 6 * H) - lonOf(body, t - 6 * H);
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d * 2;
}

/** Retrograde spells [start, end] for a planet around a year, to the minute. */
const retrogrades = (body: Body) =>
  cachedByYear((year) => {
    const spells: [number, number][] = [];
    const edge = (a: number, b: number) => {
      // Bisect to the station (motion changes sign between a and b).
      const sa = motion(body, a) < 0;
      while (b - a > 60_000) {
        const m = (a + b) / 2;
        if (motion(body, m) < 0 === sa) a = m;
        else b = m;
      }
      return b;
    };
    let t = Date.UTC(year, 0, 1) - 120 * DAY;
    const end = Date.UTC(year + 1, 0, 1) + 120 * DAY;
    let retro = motion(body, t) < 0;
    let start: number | null = retro ? t : null;
    for (; t < end; t += DAY) {
      const r = motion(body, t + DAY) < 0;
      if (r === retro) continue;
      const at = edge(t, t + DAY);
      if (r) start = at;
      else if (start != null) spells.push([start, at]), (start = null);
      retro = r;
    }
    return spells;
  });
const RETRO = { mercury: retrogrades(Body.Mercury), venus: retrogrades(Body.Venus), mars: retrogrades(Body.Mars) };

const yearOf = (t: number) => new Date(t).getUTCFullYear();
const hours = (ms: number) => Math.round((ms / H) * 100) / 100;
function around(times: number[], now: number) {
  let next: number | null = null, last: number | null = null;
  for (const t of times) {
    if (t > now && (next == null || t < next)) next = t;
    if (t <= now && (last == null || t > last)) last = t;
  }
  return { next, last };
}
const near = (times: number[], now: number, w = AROUND) => times.some((t) => Math.abs(t - now) <= w);

/** Everything the sky signal reports at `now`. */
export function skyFields(now: number): Fields {
  const y = yearOf(now);
  const ph = phases(y), ec = eclipses(y), se = [seasons(y - 1), seasons(y), seasons(y + 1)];
  const angle = MoonPhase(new Date(now)); // 0 new, 90 first quarter, 180 full, 270 last quarter
  const moon = EclipticGeoMoon(new Date(now));
  const nm = around(ph.new, now), fm = around(ph.full, now);
  const fullNow = near(ph.full, now);
  const fullKm = fullNow ? EclipticGeoMoon(new Date(ph.full.reduce((a, b) => (Math.abs(b - now) < Math.abs(a - now) ? b : a)))).dist * AU_KM : null;
  const lunar = around(ec.lunar.map((e) => e.peak), now), solar = around(ec.solar.map((e) => e.peak), now);
  const eq = around(se.flatMap((s) => s.equinox), now), sol = around(se.flatMap((s) => s.solstice), now);
  const retro = (k: keyof typeof RETRO) => [...RETRO[k](y - 1), ...RETRO[k](y), ...RETRO[k](y + 1)];
  const inRetro = (k: keyof typeof RETRO) => retro(k).some(([a, b]) => now >= a && now < b);
  const nextMercury = retro("mercury").map(([a]) => a).filter((a) => a > now).sort((a, b) => a - b)[0];
  return {
    moon_age_days: Math.round((angle / 360) * SYNODIC_DAYS * 100) / 100,
    moon_illumination: Math.round(((1 - Math.cos((angle * Math.PI) / 180)) / 2) * 1000) / 1000,
    waxing: angle < 180,
    waning: angle >= 180,
    new_moon: near(ph.new, now),
    full_moon: fullNow,
    hours_to_new_moon: nm.next != null ? hours(nm.next - now) : null,
    hours_since_new_moon: nm.last != null ? hours(now - nm.last) : null,
    hours_to_full_moon: fm.next != null ? hours(fm.next - now) : null,
    hours_since_full_moon: fm.last != null ? hours(now - fm.last) : null,
    moon_distance_km: Math.round(moon.dist * AU_KM),
    supermoon: fullKm != null && fullKm <= SUPERMOON_KM,
    micromoon: fullKm != null && fullKm >= MICROMOON_KM,
    lunar_eclipse: ec.lunar.some((e) => Math.abs(e.peak - now) <= e.half),
    hours_to_lunar_eclipse: lunar.next != null ? hours(lunar.next - now) : null,
    hours_since_lunar_eclipse: lunar.last != null ? hours(now - lunar.last) : null,
    solar_eclipse: ec.solar.some((e) => Math.abs(e.peak - now) <= e.half),
    hours_to_solar_eclipse: solar.next != null ? hours(solar.next - now) : null,
    hours_since_solar_eclipse: solar.last != null ? hours(now - solar.last) : null,
    equinox: near(se.flatMap((s) => s.equinox), now),
    solstice: near(se.flatMap((s) => s.solstice), now),
    hours_to_equinox: eq.next != null ? hours(eq.next - now) : null,
    hours_since_equinox: eq.last != null ? hours(now - eq.last) : null,
    hours_to_solstice: sol.next != null ? hours(sol.next - now) : null,
    hours_since_solstice: sol.last != null ? hours(now - sol.last) : null,
    sun_sign: signOf(SunPosition(new Date(now)).elon),
    moon_sign: signOf(moon.lon),
    mercury_retrograde: inRetro("mercury"),
    venus_retrograde: inRetro("venus"),
    mars_retrograde: inRetro("mars"),
    hours_to_mercury_retrograde: nextMercury != null ? hours(nextMercury - now) : null,
  };
}

export function skyProvider(): SignalProvider {
  return defineProvider(["sky"], "live", async (_s, now) => skyFields(now));
}

/* ---------------- space weather (NOAA SWPC) ---------------- */

export const SWPC_URL = "https://services.swpc.noaa.gov";
type KpRow = { time_tag: string; estimated_kp?: number; kp_index?: number };
type FlareRow = { max_time?: string; begin_time?: string; max_class?: string };
type SsnRow = { Obsdate: string; swpc_ssn: number };

/** "X1.2" → 3, "M5" → 2, anything weaker → 1 (C), 0 (A/B). */
const flareRank = (cls: string | undefined) => ({ X: 3, M: 2, C: 1 })[(cls ?? "").trim().charAt(0).toUpperCase() as "X" | "M" | "C"] ?? 0;
const utc = (s: string) => Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);

export function spaceWeatherFields(kp: KpRow[], flares: FlareRow[], ssn: SsnRow[], now: number): Fields | null {
  const lastKp = [...kp].reverse().find((r) => Number.isFinite(r.estimated_kp ?? r.kp_index) && utc(r.time_tag) <= now && now - utc(r.time_tag) < 3 * H);
  const kpNow = lastKp ? (lastKp.estimated_kp ?? lastKp.kp_index)! : null;
  const seen = flares.map((f) => ({ t: utc(f.max_time ?? f.begin_time ?? ""), r: flareRank(f.max_class) })).filter((f) => Number.isFinite(f.t) && f.t <= now);
  const lastOf = (rank: number) => seen.filter((f) => f.r >= rank).reduce<number | null>((a, f) => (a == null || f.t > a ? f.t : a), null);
  const m = lastOf(2), x = lastOf(3);
  const spots = [...ssn].reverse().find((r) => utc(r.Obsdate) <= now && now - utc(r.Obsdate) < 3 * DAY);
  if (kpNow == null && !seen.length && !spots) return null;
  // The flare list covers 7 days: none of a class in it reads as 168 hours (at least a week), not unknown.
  const since = (t: number | null) => (t != null ? hours(now - t) : flares.length ? 168 : null);
  return {
    kp_index: kpNow != null ? Math.round(kpNow * 100) / 100 : null,
    geomagnetic_storm: kpNow != null ? kpNow >= 5 : null,
    m_flare_24h: m != null && now - m <= DAY,
    x_flare_24h: x != null && now - x <= DAY,
    hours_since_m_flare: since(m),
    hours_since_x_flare: since(x),
    sunspot_number: spots ? spots.swpc_ssn : null,
  };
}

export function spaceWeatherProvider(http: Http, base = SWPC_URL, onError?: (k: string, e: unknown) => void): SignalProvider {
  return defineProvider(
    ["space_weather"],
    "live",
    async (_s, now) => {
      const get = <T>(path: string, ttlMs: number) => http.json<T[]>(`${base}/${path}`, { ttlMs, timeoutMs: 15_000 }).catch(() => [] as T[]);
      const [kp, flares, ssn] = await Promise.all([
        get<KpRow>("json/planetary_k_index_1m.json", 60_000),
        get<FlareRow>("json/goes/primary/xray-flares-7-day.json", 2 * 60_000),
        get<SsnRow>("json/solar-cycle/swpc_observed_ssn.json", 6 * H),
      ]);
      return spaceWeatherFields(kp, flares, ssn, now);
    },
    onError
  );
}
