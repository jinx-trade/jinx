import type { Signal, SignalKind, SignalSnapshot } from "@jinx/strategy";
import type { SignalProvider } from "../types.ts";
import type { VenueMarketData } from "../market-data.ts";
import { fetchTokenOnchain } from "../tokens.ts";
import { calendarProvider } from "./calendar.ts";
import { indicatorProvider } from "./indicator.ts";
import type { HistoryProvider } from "../history.ts";
import { defineProvider } from "./common.ts";
import { externalProviders, type ExternalUrls } from "./external.ts";
import { marketProviders } from "./market.ts";
import { newsProvider } from "./news.ts";
import { xProviders } from "./x.ts";
import { walletProvider } from "./wallet.ts";
import { sportsProvider } from "./sports.ts";
import { matchProvider } from "./match.ts";
import { skyProvider, spaceWeatherProvider } from "./sky.ts";
import { unlockProvider } from "./unlocks.ts";
import type { LiquidationFeed } from "../liquidations.ts";

/** liquidations: the feed's windows for a coin ("PEPE" also finds kPEPE, priced per thousand) or the whole market. */
export function liquidationsProvider(feed: LiquidationFeed, onError?: (kind: string, err: unknown) => void): SignalProvider {
  return defineProvider(
    ["liquidations"],
    "live",
    async (s, now) => {
      const raw = s.params.coin?.trim().replace(/^\$/, "");
      const up = !raw ? null : /^k[A-Z]/.test(raw) ? raw : raw.toUpperCase();
      // Some coins are priced per thousand (kPEPE); "PEPE" means that one.
      const coin = up && !feed.has(up) && feed.has(`k${up}`) ? `k${up}` : up;
      const pick = (ms: number) => feed.window(coin, ms, now);
      const m5 = pick(5 * 60_000), h1 = pick(3_600_000), d1 = pick(86_400_000);
      const r = (x: number) => Math.round(x);
      return {
        long_liq_5m_usd: m5 && r(m5.long),
        short_liq_5m_usd: m5 && r(m5.short),
        long_liq_1h_usd: h1 && r(h1.long),
        short_liq_1h_usd: h1 && r(h1.short),
        total_liq_1h_usd: h1 && r(h1.long + h1.short),
        long_share_1h: h1 && h1.long + h1.short > 0 ? h1.long / (h1.long + h1.short) : null,
        long_liq_24h_usd: d1 && r(d1.long),
        short_liq_24h_usd: d1 && r(d1.short),
        total_liq_24h_usd: d1 && r(d1.long + d1.short),
      };
    },
    onError
  );
}
import { Yields, yieldProvider } from "./yields.ts";
import { simulatedProviders } from "./simulated.ts";

export function createSignalProviders(
  md: VenueMarketData,
  urls: ExternalUrls = {},
  onError?: (kind: string, err: unknown) => void,
  history?: HistoryProvider
): SignalProvider[] {
  return [
    ...marketProviders(md, onError),
    ...(history ? [indicatorProvider(md, history, onError)] : []),
    defineProvider(["token_onchain"], "live", (s, now) => fetchTokenOnchain(md, s.params.mint, now), onError),
    ...externalProviders(md.ctx.http, urls, onError),
    // Ahead of the simulated providers, so these kinds are live.
    newsProvider(md.ctx.http, undefined, onError),
    ...(md.ctx.opts.twitterApiKey ? xProviders(md.ctx.http, md.ctx.opts.twitterApiKey, { matcher: md.ctx.opts.postMatcher, onError }) : []),
    ...(md.ctx.helius ? [walletProvider(md.ctx.helius, onError)] : []),
    sportsProvider(md.ctx.http, undefined, onError),
    ...(md.ctx.liquidations ? [liquidationsProvider(md.ctx.liquidations)] : []),
    matchProvider(md.ctx.http, undefined, onError),
    yieldProvider(new Yields(md.ctx.http), onError),
    calendarProvider(),
    skyProvider(),
    spaceWeatherProvider(md.ctx.http, undefined, onError),
    unlockProvider(md.ctx.http, undefined, onError),
    ...simulatedProviders({
      marketProb: async (i) => {
        const q = await md.getQuote(i);
        return q.price;
      },
    }),
  ];
}

/**
 * Dispatches a signal to the provider that handles its kind. `position` is
 * produced by the engine (from its own book), so it is not handled here.
 */
export class SignalRouter {
  private readonly byKind = new Map<SignalKind, SignalProvider>();

  readonly providers: readonly SignalProvider[];

  constructor(providers: readonly SignalProvider[]) {
    this.providers = providers;
    for (const p of providers) for (const k of p.kinds) if (!this.byKind.has(k)) this.byKind.set(k, p);
  }

  providerFor(kind: SignalKind): SignalProvider | undefined {
    return this.byKind.get(kind);
  }

  modeOf(kind: SignalKind): "live" | "simulated" | undefined {
    return this.byKind.get(kind)?.mode;
  }

  async fetch(signal: Signal, now: number): Promise<SignalSnapshot | null> {
    const p = this.byKind.get(signal.kind);
    if (!p) return null;
    try {
      return await p.fetch(signal, now);
    } catch {
      return null;
    }
  }

  /** Fetch many signals concurrently; result keyed by signal id. */
  async fetchAll(signals: readonly Signal[], now: number): Promise<Record<string, SignalSnapshot | undefined>> {
    const entries = await Promise.all(signals.map(async (s) => [s.id, (await this.fetch(s, now)) ?? undefined] as const));
    return Object.fromEntries(entries);
  }
}
