import type { Instrument } from "@jinx/strategy";
import type { SignalProvider } from "../types.ts";
import type { VenueMarketData } from "../market-data.ts";
import { INTERVAL_MS, type HistoryProvider } from "../history.ts";
import { barsNeeded, IndicatorBars } from "../indicators.ts";
import { defineProvider } from "./common.ts";

/**
 * indicator signal, live: the instrument's bars from the history provider (cached; the newest bars
 * refresh about once a minute) and the bar still forming at the current price.
 */

async function livePrice(md: VenueMarketData, i: Instrument): Promise<number | null> {
  if (i.kind === "token") return (await md.ctx.jup.token(i.mint).catch(() => null))?.usdPrice ?? null;
  return (await md.getQuote(i).catch(() => null))?.price ?? null;
}

export function indicatorProvider(md: VenueMarketData, history: HistoryProvider, onError?: (kind: string, err: unknown) => void): SignalProvider {
  return defineProvider(
    ["indicator"],
    "live",
    async (s, now) => {
      const { instrument, interval, length } = s.params;
      const ms = INTERVAL_MS[interval];
      const [series, price] = await Promise.all([
        history.candles(instrument, interval, now - (barsNeeded(length) + 1) * ms, now + ms),
        livePrice(md, instrument),
      ]);
      const finished = series.candles.filter((c) => c.t + ms <= now);
      const px = price ?? series.candles.at(-1)?.c;
      if (!finished.length || px == null) return null;
      return new IndicatorBars(finished, length).at(finished.length - 1, px);
    },
    onError
  );
}
