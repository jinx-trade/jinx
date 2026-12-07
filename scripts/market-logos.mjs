// Downloads the logo Phoenix publishes for every perp market (perp-api.phoenix.trade, the
// metadata.logoUri of /v1/view/exchange/markets) into apps/web/public/assets/markets as round
// 96px WebP files, and writes the list of symbols that exist to
// apps/web/src/components/ui/market-logos.ts so the site never asks for a file that is not there.
// Usage: node scripts/market-logos.mjs   (run again when Phoenix lists new markets)
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(new URL("../apps/web/package.json", import.meta.url));
const sharp = require("sharp");

const OUT = new URL("../apps/web/public/assets/markets/", import.meta.url);
const LIST = new URL("../apps/web/src/components/ui/market-logos.ts", import.meta.url);
const SIZE = 96;
mkdirSync(OUT, { recursive: true });

const markets = await (await fetch("https://perp-api.phoenix.trade/v1/view/exchange/markets")).json();
const circle = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}"><circle cx="${SIZE / 2}" cy="${SIZE / 2}" r="${SIZE / 2}"/></svg>`);
/**
 * What goes under a logo. Full-bleed logos need nothing. A coloured mark on a transparent ground
 * stays transparent and gets a soft disc of its own colour from the site (`tint`), which follows
 * light and dark. A grey mark gets a solid disc it stays readable on in both themes.
 */
async function groundFor(png) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let r = 0, g = 0, b = 0, sat = 0, n = 0, clear = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    if (data[i + 3] < 128) { clear++; continue; }
    const [R, G, B] = [data[i], data[i + 1], data[i + 2]];
    r += R; g += G; b += B; n++;
    sat += Math.max(R, G, B) - Math.min(R, G, B);
  }
  if (!n || clear < (data.length / info.channels) * 0.1) return { ground: "#ffffff" };
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / n;
  if (sat / n < 40) return { ground: lum > 160 ? "#171613" : "#ffffff" };
  const hex = (v) => Math.round(v / n).toString(16).padStart(2, "0");
  return { ground: null, tint: `#${hex(r)}${hex(g)}${hex(b)}` };
}

/**
 * FX pairs show as two overlapping flags. Phoenix's FX logos are the base currency's flag, so
 * those are kept as flags/<code>; the US flag, which Phoenix does not publish on its own, is drawn
 * here (a flag, simplified to stay legible at 20px).
 */
const FX_FLAG = { GBPUSD: "GB", EURUSD: "EU", USDJPY: "JP" };
const usFlag = () => {
  const h = SIZE / 13;
  const stripes = Array.from({ length: 13 }, (_, i) => `<rect y="${i * h}" width="${SIZE}" height="${h + 0.2}" fill="${i % 2 ? "#ffffff" : "#b22234"}"/>`).join("");
  const cw = SIZE * 0.5, ch = h * 7;
  const stars = [];
  for (let r = 0; r < 5; r++) for (let c = 0; c < (r % 2 ? 4 : 5); c++) stars.push(`<circle cx="${(c + (r % 2 ? 1 : 0.5)) * (cw / 5)}" cy="${(r + 0.6) * (ch / 5.2)}" r="${SIZE * 0.018}" fill="#ffffff"/>`);
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">${stripes}<rect width="${cw}" height="${ch}" fill="#3c3b6e"/>${stars.join("")}</svg>`);
};
mkdirSync(new URL("flags/", OUT), { recursive: true });
await sharp({ create: { width: SIZE, height: SIZE, channels: 4, background: "#ffffff" } })
  .composite([{ input: await sharp(usFlag()).png().toBuffer() }, { input: circle, blend: "dest-in" }])
  .webp({ quality: 86, effort: 6 })
  .toFile(new URL("flags/US.webp", OUT).pathname);

const done = [];
const tints = {};
const failed = [];
for (const m of markets) {
  const uri = m.metadata?.logoUri;
  const sym = String(m.symbol).toUpperCase();
  if (!uri || !/^https:\/\/phoenixcdn\.trade\//.test(uri)) {
    failed.push(`${sym} (no logo)`);
    continue;
  }
  try {
    const res = await fetch(uri);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    // Cover the square, then cut to a disc. Logos drawn on a transparent ground get a white disc
    // under them so a dark mark stays visible on the dark theme.
    // Render the SVG at about four times the target size, whatever its own dimensions are.
    const meta = await sharp(buf).metadata();
    const density = Math.max(1, Math.min(2400, (72 * SIZE * 4) / Math.max(1, Math.min(meta.width ?? SIZE, meta.height ?? SIZE))));
    const square = await sharp(buf, { density }).resize(SIZE, SIZE, { fit: "cover" }).png().toBuffer();
    const { ground, tint } = FX_FLAG[sym] ? { ground: "#ffffff" } : await groundFor(square);
    if (tint) tints[sym] = tint;
    await sharp({ create: { width: SIZE, height: SIZE, channels: 4, background: ground ?? { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: square }, { input: circle, blend: "dest-in" }])
      .webp({ quality: 86, effort: 6 })
      .toFile(new URL(FX_FLAG[sym] ? `flags/${FX_FLAG[sym]}.webp` : `${sym}.webp`, OUT).pathname);
    done.push(sym);
  } catch (e) {
    failed.push(`${sym} (${e.message})`);
  }
}
done.sort();
writeFileSync(
  LIST,
  `// Written by scripts/market-logos.mjs: the Phoenix market logos in public/assets/markets.\n` +
    `export const MARKET_LOGOS: ReadonlySet<string> = new Set(${JSON.stringify(done)});\n` +
    `/** Logos drawn on a transparent ground, with the colour of their disc. */\n` +
    `export const MARKET_TINTS: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(Object.entries(tints).sort()))};\n`,
);
console.log(`${done.length} logos written${failed.length ? `; skipped: ${failed.join(", ")}` : ""}`);
