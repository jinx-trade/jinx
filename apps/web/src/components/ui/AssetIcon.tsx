"use client";
import { useState, type CSSProperties } from "react";
import { MARKET_LOGOS, MARKET_TINTS } from "./market-logos";

/**
 * A small logo for a market. Perps use the logo Phoenix publishes for the market, kept in
 * public/assets/markets (scripts/market-logos.mjs) so nothing loads from elsewhere; FX pairs are two
 * overlapping flags; prediction markets use the event's own image as a small rounded square. A
 * missing logo falls back to a quiet monogram. The box is sized before anything loads, so a logo
 * never moves the text around it.
 */

/** Older logos shipped with the site (public/coins), for names Phoenix doesn't list. */
const LEGACY = new Set(["WIF", "USDC", "SP500", "XYZ100", "WHEAT", "NATGAS", "OUTCOME", "NBA"]);
/** Other names for the same market. */
const ALIAS: Record<string, string> = {
  BONK: "KBONK", PEPE: "KPEPE", SHIB: "KSHIB", XBT: "BTC", WBTC: "BTC", WETH: "ETH", WSOL: "SOL",
  NVDAX: "NVDA", TSLAX: "TSLA", AAPLX: "AAPL", COINX: "COIN", CRCLX: "CRCL", SPX: "SPY", OIL: "WTIOIL", XAU: "GOLD", XAG: "SILVER",
};
/** FX pairs and the flags they are drawn with. */
const FLAG: Record<string, string> = { USD: "US", EUR: "EU", GBP: "GB", JPY: "JP" };
const fxPair = (sym: string): [string, string] | null => {
  const m = /^([A-Z]{3})([A-Z]{3})$/.exec(sym);
  return m && FLAG[m[1]!] && FLAG[m[2]!] ? [FLAG[m[1]!]!, FLAG[m[2]!]!] : null;
};

function clean(symbol: string) {
  const s = symbol.replace(/^\$/, "").replace(/-PERP$/i, "").split(/[/:\s·]/).filter(Boolean);
  const last = (s.length > 1 && /^[a-z]+$/.test(s[0]!) ? s[1] : s[0]) ?? symbol;
  const up = last.toUpperCase();
  return MARKET_LOGOS.has(up) ? up : (ALIAS[up] ?? up);
}

export type IconShape = "round" | "square";

export function iconSources(opts: { symbol: string; src?: string | null; alt?: string[]; shape?: IconShape }): string[] {
  const sym = clean(opts.symbol);
  const out: string[] = [];
  // A market's own image comes first for prediction markets; for perps the local set wins.
  if (opts.shape === "square" && opts.src) out.push(opts.src);
  if (MARKET_LOGOS.has(sym)) out.push(`/assets/markets/${sym}.webp`);
  if (opts.src && !/^https?:\/\/app\.hyperliquid\.xyz\//.test(opts.src)) out.push(opts.src);
  for (const a of opts.alt ?? []) out.push(a);
  if (LEGACY.has(sym)) out.push(`/coins/${sym}.svg`);
  return [...new Set(out)];
}

/** A hairline around every logo, so white and black logos both sit on paper and on dark. */
const ring: CSSProperties = { outline: "1px solid color-mix(in oklab, var(--ink) 11%, transparent)", outlineOffset: -1 };

export function AssetIcon({
  symbol,
  src,
  alt,
  shape = "round",
  size = 20,
  fluid = false,
  className = "",
}: {
  symbol: string;
  src?: string | null;
  /** Accepted for older callers; Phoenix markets need no sub-venue. */
  dex?: string | null;
  alt?: string[];
  shape?: IconShape;
  size?: number;
  /** Fill the parent box instead of `size` (for logos set in running text). */
  fluid?: boolean;
  className?: string;
}) {
  const sources = iconSources({ symbol, src, alt, shape });
  const key = sources.join("|");
  const [failed, setFailed] = useState<{ key: string; i: number }>({ key, i: 0 });
  const i = failed.key === key ? failed.i : 0;
  const label = clean(symbol);
  const radius = shape === "square" ? (fluid ? "22%" : Math.max(3, Math.round(size * 0.22))) : "50%";
  const dim = fluid ? "100%" : size;
  const box: CSSProperties = { width: dim, height: dim, borderRadius: radius, ...ring };

  const fx = shape === "round" ? fxPair(label) : null;
  if (fx) {
    return (
      <span aria-hidden className={`relative inline-block shrink-0 align-middle ${className}`} style={{ width: dim, height: dim }}>
        {fx.map((code, k) => (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={code}
            src={`/assets/markets/flags/${code}.webp`}
            alt=""
            width={Math.round(size * 0.74)}
            height={Math.round(size * 0.74)}
            decoding="async"
            className="absolute rounded-full bg-paper-2"
            style={{ width: "74%", height: "74%", ...(k ? { right: 0, bottom: 0, boxShadow: "0 0 0 1.5px var(--card)" } : { left: 0, top: 0 }), ...ring }}
          />
        ))}
      </span>
    );
  }

  if (i >= sources.length) {
    return (
      <span
        aria-hidden
        className={`inline-grid shrink-0 place-items-center bg-paper-2 align-middle font-semibold text-ink-2 ${className}`}
        style={{ ...box, fontSize: fluid ? "0.36em" : Math.max(7, size * 0.36), letterSpacing: "-0.02em" }}
      >
        {label.slice(0, 2)}
      </span>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={sources[i]}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      onError={() => setFailed({ key, i: i + 1 })}
      className={`inline-block shrink-0 bg-paper-2 object-cover align-middle ${className}`}
      // A mark drawn on a transparent ground sits on a soft disc of its own colour.
      style={sources[i]!.startsWith("/assets/markets/") && MARKET_TINTS[label] ? { ...box, background: `color-mix(in oklab, ${MARKET_TINTS[label]} 20%, var(--card))` } : box}
    />
  );
}

/** A small overlapping row of logos (a strategy's markets). */
export function AssetStack({ items, size = 20, max = 3 }: { items: { symbol: string; src?: string | null; dex?: string | null; alt?: string[]; shape?: IconShape }[]; size?: number; max?: number }) {
  const shown = items.slice(0, max);
  return (
    <span className="inline-flex shrink-0 items-center">
      {shown.map((x, k) => (
        <span
          key={`${x.symbol}-${k}`}
          className="inline-flex"
          style={{ marginLeft: k ? -size * 0.3 : 0, zIndex: shown.length - k, borderRadius: x.shape === "square" ? Math.max(3, Math.round(size * 0.22)) : "50%", boxShadow: "0 0 0 2px var(--card)" }}
        >
          <AssetIcon {...x} size={size} />
        </span>
      ))}
      {items.length > max && <span className="ml-1 text-[11px] text-muted">+{items.length - max}</span>}
    </span>
  );
}

/**
 * A logo set inline with running text: about 0.9em, sitting on the text's baseline. Use it once
 * per asset per line, before the asset's name.
 */
export function InlineAsset({ symbol, src, shape }: { symbol: string; src?: string | null; shape?: IconShape }) {
  return (
    <span className="inline-flex shrink-0" style={{ width: "0.9em", height: "0.9em", marginRight: "0.24em", verticalAlign: "-0.12em" }}>
      <AssetIcon symbol={symbol} src={src} shape={shape} size={32} fluid />
    </span>
  );
}
