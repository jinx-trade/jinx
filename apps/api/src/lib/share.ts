import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import satori from "satori";
import { Resvg } from "@resvg/resvg-js";
import { encodePng, half, halftone, type Pixels } from "./halftone.ts";
import { SITE_DOMAIN } from "./brand.ts";
import { instrumentLabel, type Strategy } from "@jinx/strategy";

/**
 * Link previews for shared strategies. The website is a static site, so a crawler (X, Telegram,
 * Discord…) can't see a strategy's own title and picture there. A share link (<site>/s/<id>) is
 * served by the API instead: a tiny page with the strategy's Open Graph tags that sends people on
 * to the strategy, and a 1200×630 card drawn here with Jinx's own fonts.
 */

const require = createRequire(import.meta.url);
const font = (pkg: string, file: string) => readFileSync(join(dirname(require.resolve(`${pkg}/package.json`)), "files", file));
let fonts: { name: string; data: Buffer; weight: 400 | 600 | 700; style: "normal" }[] | null = null;
const loadFonts = () =>
  (fonts ??= [
    { name: "Instrument Sans", data: font("@fontsource/instrument-sans", "instrument-sans-latin-400-normal.woff"), weight: 400, style: "normal" },
    { name: "Instrument Sans", data: font("@fontsource/instrument-sans", "instrument-sans-latin-600-normal.woff"), weight: 600, style: "normal" },
    { name: "Instrument Sans", data: font("@fontsource/instrument-sans", "instrument-sans-latin-700-normal.woff"), weight: 700, style: "normal" },
    { name: "Newsreader", data: font("@fontsource/newsreader", "newsreader-latin-400-normal.woff"), weight: 400, style: "normal" },
  ]);

const INK = "#f4f3ef";
const MUTED = "#a3a29d";
const FAINT = "#6f6e6a";
const PAPER = "#0c0c0d";
const LINE = "#26262a";
const SIGNAL = "#7c8cff";
const LONG = "#3ecf8e";

const SERIES: Record<string, string> = { FEAR_GREED: "Fear & Greed", BTC_DOMINANCE: "BTC dominance", STABLECOIN_MCAP: "Stablecoin supply", TVL: "DeFi TVL" };
const KIND: Record<string, string> = {
  price: "Price",
  funding: "Funding",
  liquidity: "Liquidity",
  odds: "Prediction odds",
  token_onchain: "On-chain data",
  social: "Buzz on X",
  post_match: "Posts on X",
  news: "News",
  forecast: "Weather",
  model: "Forecast model",
  calendar: "Calendar",
  macro: "Rates and macro",
  yield: "DeFi yields",
  wallet: "A wallet",
  trader: "Another account",
  sports: "Sports results",
  match: "A live match",
  liquidations: "Liquidations",
  sky: "The moon and planets",
  space_weather: "Solar flares",
  unlock: "Token unlocks",
  position: "Its own position",
};

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1).replace(/[\s,.;:–-]+\S*$/, "")}…` : t);

/** What the strategy listens to, in plain words, without repeats. */
export function watchesOf(s: Strategy): string[] {
  const out: string[] = [];
  for (const sig of s.signals) {
    let w = KIND[sig.kind] ?? sig.kind;
    if (sig.kind === "macro") {
      const up = sig.params.series.toUpperCase();
      w = SERIES[up] ?? (up.startsWith("FEES:") || up.startsWith("REVENUE:") ? "Protocol fees" : "Rates and macro");
    }
    if (sig.kind === "post_match") w = `Posts by ${sig.params.accounts.map((a) => `@${a.replace(/^@/, "")}`).slice(0, 2).join(", ")}`;
    if (sig.kind === "position") continue;
    if (!out.includes(w)) out.push(w);
  }
  return out.slice(0, 4);
}

/** What it trades, as short market names. */
export function tradesOf(s: Strategy): string[] {
  const out: string[] = [];
  for (const a of s.actions) {
    let t: string | null = null;
    if (a.type === "open") {
      const i = a.instrument;
      t = i.kind === "perp" ? `${i.symbol}${a.leverage > 1 ? ` ${a.leverage}×` : ""}` : i.kind === "token" ? (i.symbol ? `$${i.symbol}` : "a Solana token") : i.kind === "outcome" ? "a prediction market" : instrumentLabel(i);
    }
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 4);
}

type El = { type: string; props: Record<string, unknown> };
const h = (type: string, style: Record<string, unknown>, children?: unknown): El => ({ type, props: { style, children } });

// The Jinx lockup (mark and wordmark as outlines, written by scripts/brand-assets.mjs), recoloured per card.
const LOCKUP_SVG = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../assets/brand/jinx-lockup.svg"), "utf8");
const LOCKUP_RATIO = (() => {
  const [, , w = 4, hh = 1] = (LOCKUP_SVG.match(/viewBox="([^"]+)"/)?.[1] ?? "").split(" ").map(Number);
  return w / hh;
})();
const brandLockup = (fg: string, height: number): El => ({
  type: "img",
  props: { src: `data:image/svg+xml;base64,${Buffer.from(LOCKUP_SVG.replaceAll("#171613", fg)).toString("base64")}`, width: Math.round(height * LOCKUP_RATIO), height },
});

function row(label: string, items: string[], color: string): El {
  return h("div", { display: "flex", alignItems: "center", gap: 14, fontSize: 24 }, [
    h("div", { color: FAINT, width: 110 }, label),
    h("div", { display: "flex", gap: 10, flexWrap: "wrap" }, items.map((t) => h("div", { display: "flex", alignItems: "center", gap: 8, border: `1px solid ${LINE}`, borderRadius: 999, padding: "6px 16px", color: INK }, [h("div", { width: 9, height: 9, borderRadius: 9, background: color }), t]))),
  ]);
}

/** The 1200×630 card for a strategy, as PNG. */
export async function strategyCard(s: Strategy): Promise<Buffer> {
  const watches = watchesOf(s);
  const trades = tradesOf(s);
  // The renderer adds padding outside a box's size, so the frame is a fixed inner box with margins.
  const tree = h("div", { width: 1200, height: 630, display: "flex", background: PAPER, fontFamily: "Instrument Sans", color: INK }, [
   h("div", { width: 1056, height: 510, margin: "60px 72px", display: "flex", flexDirection: "column" }, [
    h("div", { display: "flex", alignItems: "center", gap: 14 }, [
      brandLockup(INK, 38),
      h("div", { marginLeft: "auto", fontSize: 24, color: MUTED }, SITE_DOMAIN),
    ]),
    h("div", { display: "flex", flexDirection: "column", marginTop: 48 }, [
      h("div", { fontFamily: "Newsreader", fontSize: 76, lineHeight: 1.04, letterSpacing: -1.5 }, clip(s.name, 52)),
      h("div", { marginTop: 22, fontSize: 30, lineHeight: 1.4, color: MUTED }, clip(s.thesis, 150)),
    ]),
    h("div", { display: "flex", flexDirection: "column", gap: 14, marginTop: "auto" }, [
      ...(watches.length ? [row("Watches", watches, SIGNAL)] : []),
      ...(trades.length ? [row("Trades", trades, LONG)] : []),
    ]),
   ]),
  ]);
  const svg = await satori(tree as never, { width: 1200, height: 630, fonts: loadFonts() });
  return Buffer.from(new Resvg(svg, { fitTo: { mode: "width", value: 1200 } }).render().asPng());
}

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The page a share link serves: Open Graph tags for crawlers, an instant hop to the strategy for people. */
export function sharePage(s: Strategy, id: string, site: string, o: { href?: string; image?: string; path?: string } = {}): string {
  const url = o.href ?? `${site}/strategy?id=${encodeURIComponent(id)}`;
  const image = o.image ?? `${site}/og/strategy/${encodeURIComponent(id)}.png`;
  const title = `${s.name} · Jinx`;
  const desc = clip(s.thesis, 200);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="Jinx">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(`${site}/${o.path ?? "s"}/${encodeURIComponent(id)}`)}">
<meta property="og:image" content="${esc(image)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(image)}">
<meta http-equiv="refresh" content="0;url=${esc(url)}"><link rel="canonical" href="${esc(url)}">
</head><body style="background:${PAPER};color:${INK};font-family:system-ui,sans-serif"><script>location.replace(${JSON.stringify(url)})</script><p><a style="color:${INK}" href="${esc(url)}">Open ${esc(s.name)} on Jinx</a></p></body></html>`;
}

/* ---------------- result cards: a run's outcome, shared by its owner ---------------- */

/**
 * A run's result, frozen when its owner shares it. Percent only, never amounts: what went in, the
 * wallet and the owner stay private. Practice runs say so on the card.
 */
export interface ResultCard {
  id: string;
  deploymentId: string;
  createdAt: number;
  practice: boolean;
  name: string;
  thesis: string;
  markets: string[];
  returnPct: number;
  /** Return in percent over time, oldest first. */
  curve: number[];
  since: number;
  trades: number;
  /** The strategy, so whoever opens the link can run the same thing. */
  strategy: Strategy;
  /** Highest leverage it trades at (1 when unlevered). */
  leverage?: number;
  /** Only when the owner chose to show amounts: what went in and what it made, USD. */
  amounts?: { investedUsd: number; pnlUsd: number } | null;
  /**
   * A run of one trade: what it was, entry, exit (or the price now while open), how long. A
   * prediction market's `symbol` is the outcome it holds (YES) and `market` its question; its
   * prices are odds.
   */
  trade?: { side: "long" | "short"; symbol: string; leverage: number; entry: number; exit: number | null; open: boolean; heldMs: number; market?: string; odds?: boolean };
  /** What it traded and where, as logos: the market first, then the venue. See `logoData`. */
  logos?: string[];
  /** A run of many trades. */
  summary?: { trades: number; won: number; closed: number; periodMs: number };
}

export type CardStyle = "print" | "receipt";

const UP = "#3ecf8e";
const DOWN = "#f26a57";
const fmtPct = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v) >= 100 ? Math.round(Math.abs(v)).toLocaleString("en-US") : Math.abs(v).toFixed(Math.abs(v) >= 10 ? 1 : 2)}%`;
const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const label = (t: string, color = FAINT) => h("div", { fontSize: 18, letterSpacing: 3, color, textTransform: "uppercase" }, t);

/** A smooth return line across the card's foot, with the zero line as a hairline. */
function curveSvg(curve: number[], w: number, hgt: number, color: string): string {
  const pts = curve.length >= 2 ? curve : [0, curve[0] ?? 0];
  const lo = Math.min(0, ...pts), hi = Math.max(0, ...pts), span = hi - lo || 1;
  const x = (i: number) => (i / (pts.length - 1)) * w, y = (v: number) => 6 + (1 - (v - lo) / span) * (hgt - 12);
  const d = pts.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
  const area = `${d} L${w} ${hgt} L0 ${hgt} Z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${hgt}" viewBox="0 0 ${w} ${hgt}"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity="0.22"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs><line x1="0" x2="${w}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="${LINE}" stroke-width="2" stroke-dasharray="6 8"/><path d="${area}" fill="url(#g)"/><path d="${d}" fill="none" stroke="${color}" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

/* ---------- result cards: two styles, set like Jinx's printed graphics ---------- */

/** The paper and ink pairs of Jinx's printed graphics (banners.html's INK). */
const PLATES = {
  green: { paper: "#93e3bc", ink: "#082818" },
  pink: { paper: "#f4a7c9", ink: "#2a0d22" },
  stone: { paper: "#e9e5d8", ink: "#141414" },
} as const;
/** Draw a tree at twice the size, as raw pixels (black type on white, for the halftone). */
async function pixels2x(tree: El, w: number, hh: number): Promise<Pixels> {
  const svg = await satori(tree as never, { width: w, height: hh, fonts: loadFonts() });
  const r = new Resvg(svg, { fitTo: { mode: "width", value: w * 2 } }).render();
  return { width: r.width, height: r.height, data: new Uint8Array(r.pixels) };
}
/** A row of printed dots, like a receipt's leaders (cropped to fit). */
const LEADER = (() => {
  let c = "";
  for (let x = 2; x < 1000; x += 9) c += `<rect x="${x}" y="9" width="3" height="3"/>`;
  return `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="14"><g fill="#3a3936">${c}</g></svg>`).toString("base64")}`;
})();
const asDataUrl = (p: Pixels) => `data:image/png;base64,${encodePng(p).toString("base64")}`;

const DOTS = (() => {
  let c = "";
  for (let y = 11; y < 630; y += 22) for (let x = 11; x < 1200; x += 22) c += `<circle cx="${x}" cy="${y}" r="1.1"/>`;
  return `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><g fill="#2a2a2e">${c}</g></svg>`).toString("base64")}`;
})();
const img = (src: string, w: number, hh: number, style: Record<string, unknown> = {}): El => ({ type: "img", props: { src, width: w, height: hh, style } });
const usd = (v: number) => `${v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signedUsd = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const price = (v: number | null | undefined) => {
  if (v == null || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  return `$${a >= 1000 ? v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : a >= 1 ? v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 }) : v.toPrecision(4)}`;
};
const held = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60_000)), hrs = Math.floor(m / 60), days = Math.floor(hrs / 24);
  return days >= 1 ? `${days}d ${hrs % 24}h` : hrs >= 1 ? `${hrs}h ${m % 60}m` : `${m}m`;
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** A market's question, shortened: "Como vs Manchester United (UEFA…): Manchester United wins?" is "Manchester United to win". */
const question = (q: string) => {
  const win = /:\s*(.+?) wins\?$/i.exec(q), draw = /^(.+?)\s*\(.*\):\s*draw\?$/i.exec(q);
  return win ? `${win[1]} to win` : draw ? `${draw[1]} draw` : q.replace(/^will\s+/i, "").replace(/\?$/, "");
};
/** "Long BTC 500×", "Short SOL", "YES · Manchester United to win", or for a run of many trades "12 trades". */
const headline = (r: ResultCard, n = 34) =>
  r.trade?.market ? `${r.trade.symbol} · ${clip(cap(question(r.trade.market)), n - r.trade.symbol.length - 3)}`
  : r.trade ? `${cap(r.trade.side)} ${r.trade.symbol}${r.trade.leverage > 1 ? ` ${r.trade.leverage}×` : ""}`
  : r.summary ? `${r.summary.trades} trades` : r.markets[0] ?? "";
const odds = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? "—" : `${Math.round(v * 100)}¢`);
/** The facts under the name: one trade's entry, exit and time held, or a run's trades and wins. */
function facts(r: ResultCard): [string, string][] {
  const money: [string, string][] = r.amounts ? [["Put in", usd(r.amounts.investedUsd)], ["Profit", signedUsd(r.amounts.pnlUsd)]] : [];
  const at = r.trade?.odds ? odds : price;
  if (r.trade) return [["Entry", at(r.trade.entry)], [r.trade.open ? "Now" : "Exit", at(r.trade.exit)], [r.trade.open ? "Open for" : "Held", held(r.trade.heldMs)], ...money];
  if (r.summary) return [["Trades", String(r.summary.trades)], ["Won", r.summary.closed ? `${r.summary.won} of ${r.summary.closed}` : "—"], ["Over", held(r.summary.periodMs)], ...money];
  return money;
}

/* ---------- logos: what a card traded and where ---------- */

const LOGOS = join(dirname(fileURLToPath(import.meta.url)), "../../assets/logos");
const logoCache = new Map<string, Promise<Logo | null>>();

/**
 * How a logo sits in its circle. `fill`: a round logo (a coin) that is the circle. `cover`: a
 * square picture, cropped to the circle. `badge`: a shape of its own (a club crest), whole, on a
 * white disc. `mark`: a bare mark on its brand's ground.
 */
type Fit = "fill" | "cover" | "badge" | "mark";
interface Logo { href: string; fit: Fit; ground: string }
const LOGO_ART: Record<string, { fit: Fit; ground: string }> = {
  "venue:phoenix": { fit: "mark", ground: "#17110c" },
  "coin:HYPE": { fit: "mark", ground: "#072723" },
  "venue:jupiter": { fit: "mark", ground: "#141a24" },
  "coin:JUP": { fit: "mark", ground: "#141a24" },
};

/** Image file bytes as a data URL (SVGs drawn to a PNG first, so every logo is drawn the same way). */
function asImage(buf: Buffer): string | null {
  const head = buf.subarray(0, 400).toString("latin1");
  if (/<svg[\s>]/.test(head)) return `data:image/png;base64,${Buffer.from(new Resvg(buf, { fitTo: { mode: "width", value: 256 } }).render().asPng()).toString("base64")}`;
  if (buf[0] === 0x89 && buf[1] === 0x50) return `data:image/png;base64,${buf.toString("base64")}`;
  if (buf[0] === 0xff && buf[1] === 0xd8) return `data:image/jpeg;base64,${buf.toString("base64")}`;
  return null;
}
const imageTag = (href: string, x: number, y: number, w: number, hh: number, fit: "meet" | "slice", clipId?: string) =>
  `<image href="${href}" xlink:href="${href}" x="${x}" y="${y}" width="${w}" height="${hh}" preserveAspectRatio="xMidYMid ${fit}"${clipId ? ` clip-path="url(#${clipId})"` : ""}/>`;
const SVG_OPEN = (w: number, hh: number) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${hh}" viewBox="0 0 ${w} ${hh}">`;

/** Reads a logo's shape from its pixels: a picture with no transparent corners is cropped, a solid disc is a round logo, anything else a crest. */
function shapeOf(href: string): Fit {
  const n = 48;
  const alpha = (fit: "meet" | "slice") => {
    const px = new Resvg(`${SVG_OPEN(n, n)}${imageTag(href, 0, 0, n, n, fit)}</svg>`).render().pixels;
    return (x: number, y: number) => px[(y * n + x) * 4 + 3]!;
  };
  const sliced = alpha("slice");
  if ([sliced(1, 1), sliced(n - 2, 1), sliced(1, n - 2), sliced(n - 2, n - 2)].every((v) => v > 220)) return "cover";
  // A round logo is solid all the way round, just inside its edge.
  const a = alpha("meet"), c = n / 2, rr = n * 0.44;
  const ring = Array.from({ length: 24 }, (_, k) => a(Math.round(c + rr * Math.cos((k * Math.PI) / 12) - 0.5), Math.round(c + rr * Math.sin((k * Math.PI) / 12) - 0.5)));
  return ring.every((v) => v > 200) && a(1, 1) < 60 ? "fill" : "badge";
}

async function loadLogo(src: string, depth = 0): Promise<Logo | null> {
  let buf: Buffer;
  const local = /^(coin|venue):([A-Za-z0-9_-]{1,24})$/.exec(src);
  if (local) {
    const dir = join(LOGOS, local[1] === "coin" ? "coins" : "venues");
    const file = ["svg", "png"].map((e) => join(dir, `${local[2]}.${e}`)).find((f) => existsSync(f));
    if (file) buf = readFileSync(file);
    else return local[1] === "coin" && !depth ? loadLogo(`https://app.hyperliquid.xyz/coins/${local[2]}.svg`, 1) : null;
  } else if (/^https:\/\/[^\s"<>]+$/.test(src)) {
    const res = await fetch(src, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 4_000_000) return null;
  } else return null;
  const href = asImage(buf);
  if (!href) return null;
  const art = LOGO_ART[src];
  return { href, fit: art?.fit ?? shapeOf(href), ground: art?.ground ?? "#ffffff" };
}
/** A logo, ready to draw: `coin:BTC` and `venue:phoenix` are Jinx's own copies, else an https image. Null when it can't be had. */
export function logoData(src: string): Promise<Logo | null> {
  let p = logoCache.get(src);
  if (!p) {
    p = loadLogo(src).catch(() => null);
    logoCache.set(src, p);
    if (logoCache.size > 400) logoCache.delete(logoCache.keys().next().value!);
  }
  return p;
}
async function logosOf(r: ResultCard): Promise<Logo[]> {
  return (await Promise.all((r.logos ?? []).slice(0, 2).map(logoData))).filter((l): l is Logo => l != null);
}

/** The lockup's width: round logos of `size` in a row, a little apart. */
const lockupGap = (size: number) => Math.round(size * 0.2);
const lockupWidth = (n: number, size: number) => (n ? n * size + (n - 1) * lockupGap(size) : 0);
/** Round logos in a row, drawn as one picture so every circle is exact. */
function lockupSvg(logos: Logo[], size: number, scale: number): Resvg {
  const s = size * scale, R = s / 2, step = (size + lockupGap(size)) * scale;
  let body = "";
  logos.forEach((l, i) => {
    const x = i * step, cx = x + R;
    body += `<clipPath id="c${i}"><circle cx="${cx}" cy="${R}" r="${R}"/></clipPath>`;
    // A round logo is its own circle (drawn whole, so nothing of it is cut); a picture is cropped
    // to one; a crest or a bare mark sits whole on a disc.
    if (l.fit === "fill") body += imageTag(l.href, x, 0, s, s, "meet");
    else if (l.fit === "cover") body += imageTag(l.href, x, 0, s, s, "slice", `c${i}`);
    else {
      const inset = s * (l.fit === "mark" ? 0.2 : 0.14);
      body += `<circle cx="${cx}" cy="${R}" r="${R}" fill="${l.ground}"/>`;
      body += imageTag(l.href, x + inset, inset, s - 2 * inset, s - 2 * inset, "meet", `c${i}`);
    }
  });
  return new Resvg(`${SVG_OPEN(lockupWidth(logos.length, size) * scale, s)}${body}</svg>`);
}
const lockupPng = (logos: Logo[], size: number) => `data:image/png;base64,${Buffer.from(lockupSvg(logos, size, 3).render().asPng()).toString("base64")}`;
/** Print the lockup onto a printed sheet in full colour, as ink on the paper (multiplied), at (x, y). */
function overprint(sheet: Pixels, logos: Logo[], size: number, scale: number, x0: number, y0: number) {
  const r = lockupSvg(logos, size, scale).render(), px = r.pixels;
  for (let y = 0; y < r.height; y++)
    for (let x = 0; x < r.width; x++) {
      const i = (y * r.width + x) * 4, a = px[i + 3]! / 255, sx = x0 + x, sy = y0 + y;
      if (!a || sx < 0 || sy < 0 || sx >= sheet.width || sy >= sheet.height) continue;
      const j = (sy * sheet.width + sx) * 4;
      // Premultiplied colour over white, then multiplied into the paper and its grain.
      for (let c = 0; c < 3; c++) sheet.data[j + c] = (sheet.data[j + c]! * (px[i + c]! + 255 * (1 - a))) / 255;
    }
}

/** The return, set in black on white, for the slip's halftone. */
function slipTree(r: ResultCard): El {
  const pct = fmtPct(r.returnPct);
  // The renderer puts padding outside a box's size, so the type sits in an inner box with margins.
  return h("div", { width: 564, height: 538, display: "flex", background: "#fff", color: "#111", fontFamily: "Instrument Sans" }, [
   h("div", { width: 484, height: 474, margin: "32px 40px", display: "flex", flexDirection: "column" }, [
    h("div", { display: "flex", justifyContent: "space-between", fontSize: 24, fontWeight: 700, letterSpacing: -0.3 }, [h("div", {}, headline(r)), h("div", { fontSize: 16, letterSpacing: 2.4, paddingTop: 5 }, r.practice ? "PRACTICE" : "")]),
    h("div", { marginTop: "auto", fontSize: pct.length > 7 ? 108 : 132, fontWeight: 700, letterSpacing: -5, lineHeight: 1 }, pct),
    h("div", { marginTop: 30, height: 3, background: "#111", display: "flex" }),
    h("div", { marginTop: 22, height: 40, display: "flex", fontSize: 30, fontWeight: 700, letterSpacing: -0.5 }, r.amounts ? `${signedUsd(r.amounts.pnlUsd)} on ${usd(r.amounts.investedUsd)}` : ""),
   ]),
  ]);
}

/** Print: the run on the left, the return printed on a coloured slip (green up, pink down). */
async function printCard(r: ResultCard, logos: Logo[]): Promise<El> {
  const tone = r.returnPct > 0 ? "green" : r.returnPct < 0 ? "pink" : "stone";
  const slip = asDataUrl(halftone(await pixels2x(slipTree(r), 564, 538), { ...PLATES[tone], cell: 5, contrast: 1.0, solid: 0.42 }));
  // The slip carries the money when it's shown, so the rows here are the trade itself.
  const rows = facts({ ...r, amounts: null });
  return h("div", { width: 1200, height: 630, display: "flex", position: "relative", background: "#0c0c0d", fontFamily: "Instrument Sans", color: INK }, [
    img(DOTS, 1200, 630, { position: "absolute", left: 0, top: 0 }),
    h("div", { position: "absolute", left: 56, top: 46, width: 480, height: 538, display: "flex", flexDirection: "column" }, [
      h("div", { display: "flex", alignItems: "center", gap: 12, height: 52 }, [
        brandLockup(INK, 30),
        ...(logos.length ? [h("div", { marginLeft: "auto", display: "flex" }, [img(lockupPng(logos, 52), lockupWidth(logos.length, 52), 52)])] : []),
      ]),
      h("div", { marginTop: 30, fontFamily: "Newsreader", fontSize: 50, lineHeight: 1.06, letterSpacing: -1 }, clip(r.name, 46)),
      h("div", { marginTop: 18, fontSize: 20, lineHeight: 1.45, color: MUTED }, `“${clip(r.thesis, 110)}”`),
      h("div", { marginTop: "auto", display: "flex", flexDirection: "column" }, [
        ...rows.map(([k, v]) =>
          h("div", { display: "flex", justifyContent: "space-between", alignItems: "baseline", padding: "11px 0", borderTop: `1px solid ${LINE}` }, [
            h("div", { fontSize: 13, letterSpacing: 2.4, color: FAINT, textTransform: "uppercase" }, k),
            h("div", { fontSize: 18, fontWeight: 600 }, v),
          ]),
        ),
        h("div", { marginTop: 16, fontSize: 18, fontWeight: 600 }, SITE_DOMAIN),
      ]),
    ]),
    img(slip, 564, 538, { position: "absolute", left: 580, top: 46 }),
  ]);
}

/** Receipt: the whole card is a printed slip, the return set large in serif. */
function receiptCard(r: ResultCard, logos: Logo[]): El {
  const ink = "#111", dim = "#3a3936";
  const rows: [string, string][] = r.trade ? [["Position", headline(r)], ...facts(r)] : facts(r);
  const tight = rows.length > 5;
  return h("div", { width: 1200, height: 630, display: "flex", position: "relative", background: "#fff", fontFamily: "Instrument Sans", color: ink }, [
    h("div", { position: "absolute", left: 56, top: 44, right: 56, bottom: 40, display: "flex", flexDirection: "column" }, [
      h("div", { display: "flex", alignItems: "center", gap: 12, height: 62, paddingBottom: 14, borderBottom: `2px solid ${ink}` }, [
        brandLockup(ink, 28),
        h("div", { marginLeft: "auto", display: "flex", alignItems: "center", gap: 20 }, [
          ...(r.practice ? [h("div", { fontSize: 15, fontWeight: 600, letterSpacing: 2.4, color: dim }, "PRACTICE")] : []),
          // Room for the logos, printed in colour after the screen (see resultCard).
          ...(logos.length ? [h("div", { width: lockupWidth(logos.length, 48), height: 48, display: "flex" })] : []),
        ]),
      ]),
      h("div", { marginTop: 22, fontFamily: "Newsreader", fontSize: 34, letterSpacing: -0.5 }, clip(r.name, 60)),
      h("div", { marginTop: tight ? 2 : 8, fontFamily: "Newsreader", fontSize: tight ? 118 : 150, lineHeight: 1, letterSpacing: -4, color: r.returnPct < 0 ? "#d01f12" : ink }, fmtPct(r.returnPct)),
      h("div", { marginTop: tight ? 14 : 26, display: "flex", flexDirection: "column", gap: tight ? 8 : 14 }, rows.map(([k, v]) =>
        h("div", { display: "flex", alignItems: "flex-end", gap: 16 }, [
          h("div", { width: 120, fontSize: 15, fontWeight: 600, letterSpacing: 2, color: dim, textTransform: "uppercase" }, k),
          h("div", { flex: 1, height: 14, display: "flex", overflow: "hidden" }, [img(LEADER, 1000, 14)]),
          h("div", { fontSize: 20, fontWeight: 600 }, v),
        ]),
      )),
      h("div", { marginTop: "auto", display: "flex", alignItems: "baseline", justifyContent: "space-between" }, [
        h("div", { fontFamily: "Newsreader", fontSize: 20, color: dim }, `“${clip(r.thesis, 90)}”`),
        h("div", { fontSize: 20, fontWeight: 700 }, SITE_DOMAIN),
      ]),
    ]),
  ]);
}

/**
 * The pictures a trade film needs, made the cards' way: the result on the Print card's halftone
 * slip (green up, pink down), the logos lockup for the header, and the market's own logo.
 */
export async function filmImages(r: ResultCard): Promise<{ slip: string; lockup: string | null; coin: string | null }> {
  const logos = await logosOf(r);
  const tone = r.returnPct > 0 ? "green" : r.returnPct < 0 ? "pink" : "stone";
  const slip = asDataUrl(halftone(await pixels2x(slipTree(r), 564, 538), { ...PLATES[tone], cell: 5, contrast: 1.0, solid: 0.42 }));
  return { slip, lockup: logos.length ? lockupPng(logos, 44) : null, coin: logos[0] ? lockupPng([logos[0]], 58) : null };
}

/** A 1200×630 result card, as PNG, in either style. */
export async function resultCard(r: ResultCard, style: CardStyle = "print"): Promise<Buffer> {
  const logos = await logosOf(r);
  if (style === "receipt") {
    // The whole slip goes through the press: drawn at 2×, printed, shown at 1× (as the banners are).
    const printed = halftone(await pixels2x(receiptCard(r, logos), 1200, 630), {
      ...PLATES.stone, cell: 4, contrast: 1.0, solid: 0.5,
      accent: { ink: "#a3261b", match: (red, g, b) => red > 150 && g < 110 && b < 110 },
    });
    // The logos go on after the screen, in their own colours, at the header's right end.
    if (logos.length) overprint(printed, logos, 48, 2, (1144 - lockupWidth(logos.length, 48)) * 2, 44 * 2);
    return encodePng(half(printed));
  }
  const svg = await satori((await printCard(r, logos)) as never, { width: 1200, height: 630, fonts: loadFonts() });
  return Buffer.from(new Resvg(svg, { fitTo: { mode: "width", value: 1200 } }).render().asPng());
}

/** The page a result link serves: its card for crawlers, the same strategy (ready to run) for people. */
export function resultPage(r: ResultCard, site: string): string {
  const url = `${site}/new?from=${encodeURIComponent(`result:${r.id}`)}`;
  const image = `${site}/og/result/${encodeURIComponent(r.id)}.png`;
  const title = `${r.name}: ${fmtPct(r.returnPct)}${r.practice ? " in practice" : ""} · Jinx`;
  const desc = clip(r.thesis, 200);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="Jinx">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(`${site}/r/${encodeURIComponent(r.id)}`)}">
<meta property="og:image" content="${esc(image)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(image)}">
<meta http-equiv="refresh" content="0;url=${esc(url)}"><link rel="canonical" href="${esc(url)}">
</head><body style="background:${PAPER};color:${INK};font-family:system-ui,sans-serif"><script>location.replace(${JSON.stringify(url)})</script><p><a style="color:${INK}" href="${esc(url)}">Run ${esc(r.name)} on Jinx</a></p></body></html>`;
}
