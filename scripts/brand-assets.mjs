// Generates every Jinx logo file from one definition of the mark and the Archivo outlines.
// Usage: node scripts/brand-assets.mjs   (run after a web build or dev run, so next/font has
// downloaded Archivo into apps/web/.next/static/media; the wordmark is set from that file)
//
// Writes:
//   apps/web/src/components/ui/logo-paths.ts   mark and wordmark paths for the Logo component
//   apps/web/public/favicon.svg, favicon.ico, favicon-16.png, favicon-32.png,
//   apple-touch-icon.png, icon-192.png, icon-512.png
//   apps/web/public/brand/jinx-{mark,wordmark,lockup}{,-dark}.svg
//   apps/api/assets/brand/jinx-{lockup,mark}.svg  for the share cards
//   docs/images/logo-sheet.png                  presentation sheet
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../apps/web/package.json", import.meta.url));
const sharp = require("sharp");
const { Resvg } = require("@resvg/resvg-js");
const fontkit = require("next/dist/compiled/@next/font/dist/fontkit").default;

const INK = "#171613";
const PAPER = "#F4F2ED";
const DARK = "#12110F";
const PAPER_ON_DARK = "#ECE8DF";
const ROOT = new URL("../", import.meta.url);
const PUB = new URL("apps/web/public/", ROOT);
const at = (u) => new URL(u, ROOT).pathname;

// ---------------------------------------------------------------------------------------------
// The mark, on a 48 grid. A cat's head as one silhouette: the sides run straight up into the
// ears, the forehead is flat, the jaw is a quarter circle each side. Two slit pupils are cut
// through it and lean outward 14 degrees. Even-odd fill, so the eyes are holes, not paint.
const r3 = (n) => +n.toFixed(3);
function lens(x1, y1, x2, y2, s) {
  const half = Math.hypot(x2 - x1, y2 - y1) / 2;
  const r = r3((half * half + s * s) / (2 * s));
  return `M${r3(x1)} ${r3(y1)}A${r} ${r} 0 0 1 ${r3(x2)} ${r3(y2)}A${r} ${r} 0 0 1 ${r3(x1)} ${r3(y1)}Z`;
}
function slit(cx, cy, h, s, deg) {
  const a = (deg * Math.PI) / 180;
  const dx = (Math.sin(a) * h) / 2;
  const dy = (Math.cos(a) * h) / 2;
  return lens(cx + dx, cy - dy, cx - dx, cy + dy, s);
}
const HEAD = "M5 5L18.5 15H29.5L43 5V32A11 11 0 0 1 32 43H16A11 11 0 0 1 5 32Z";
const MARK = HEAD + slit(16.5, 28.5, 13, 2.8, -14) + slit(31.5, 28.5, 13, 2.8, 14);
const MARK_BOX = { x: 5, y: 5, w: 38, h: 38 };

// ---------------------------------------------------------------------------------------------
// The wordmark: "Jinx" in Archivo at width 125 and weight 680, tracked -20/1000, as outlines.
const WORD = { text: "Jinx", wght: 680, wdth: 125, track: -20 };

function findArchivo() {
  const dirs = ["apps/web/.next/static/media", "apps/web/.next/dev/static/media", "apps/web/out/_next/static/media"].map(at);
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".woff2")) continue;
      try {
        const font = fontkit(readFileSync(`${dir}/${f}`));
        if (font.familyName?.startsWith("Archivo") && font.variationAxes?.wdth && [...WORD.text].every((c) => font.hasGlyphForCodePoint(c.codePointAt(0)))) return `${dir}/${f}`;
      } catch {}
    }
  }
  return null;
}

/** fontkit skips gvar for WOFF2 glyphs; apply the deltas the way its TTF glyph class does. */
function varyWoff2Glyphs(glyph) {
  const proto = Object.getPrototypeOf(glyph);
  if (proto.__jinxVaried) return;
  const decode = proto._decode;
  proto._decode = function () {
    const g = decode.call(this);
    if (g && this._font._variationProcessor && !g.__varied) {
      if (g.numberOfContours < 0) throw new Error(`composite glyph ${this.id} is not supported`);
      const Point = g.points[0].constructor;
      const pts = g.points.slice();
      for (let k = 0; k < 4; k++) pts.push(new Point(true, true, 0, 0)); // phantom points
      this._font._variationProcessor.transformPoints(this.id, pts);
      g.__varied = true;
    }
    return g;
  };
  proto.__jinxVaried = true;
}

function wordmark(file) {
  const font = fontkit(readFileSync(file));
  font.variationCoords = font.fvar.axis.map((a) => ({ wght: WORD.wght, wdth: WORD.wdth })[a.axisTag.trim()] ?? a.defaultValue);
  const S = 0.1; // font units to path units: cap height 686 becomes 68.6
  let x = 0;
  let d = "";
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const c of WORD.text) {
    const g = font.getGlyph(font.glyphForCodePoint(c.codePointAt(0)).id);
    varyWoff2Glyphs(g);
    const b = g.path.bbox;
    minX = Math.min(minX, x + b.minX); maxX = Math.max(maxX, x + b.maxX);
    minY = Math.min(minY, b.minY); maxY = Math.max(maxY, b.maxY);
    // y up in the font, y down in SVG; the baseline sits at y = 0
    d += g.path.scale(S, -S).translate(x * S, 0).toSVG();
    x += g.advanceWidth + WORD.track;
  }
  d = d.replace(/-?\d+\.\d+/g, (n) => String(+(+n).toFixed(2)));
  return { d, box: { x: +(minX * S).toFixed(2), y: +(-maxY * S).toFixed(2), w: +((maxX - minX) * S).toFixed(2), h: +((maxY - minY) * S).toFixed(2) }, cap: +(font.capHeight * S).toFixed(2) };
}

// ---------------------------------------------------------------------------------------------
const file = findArchivo();
const pathsFile = at("apps/web/src/components/ui/logo-paths.ts");
let W;
if (file) {
  W = wordmark(file);
} else if (existsSync(pathsFile)) {
  const src = readFileSync(pathsFile, "utf8");
  W = JSON.parse(src.match(/WORDMARK = (.+) as const;/)[1]);
  console.warn("Archivo not found in apps/web/.next; reusing the wordmark in logo-paths.ts");
} else {
  throw new Error("Archivo not found: run the web app once (npm run dev or build) so next/font downloads it");
}

// Lockup: the mark is 1.24 cap heights tall, centred on the cap height, then a gap of 0.36 caps.
const markH = W.cap * 1.24;
const markScale = markH / MARK_BOX.h;
const gap = W.cap * 0.36;
const capMid = -W.cap / 2;
const markTop = capMid - markH / 2;
const lockTop = Math.min(markTop, W.box.y);
const lockBottom = Math.max(markTop + markH, W.box.y + W.box.h);
const LOCKUP = {
  w: +(markH + gap + W.box.w).toFixed(2),
  h: +(lockBottom - lockTop).toFixed(2),
  mark: `translate(0 ${(markTop - lockTop).toFixed(3)}) scale(${markScale.toFixed(5)}) translate(${-MARK_BOX.x} ${-MARK_BOX.y})`,
  word: `translate(${(markH + gap - W.box.x).toFixed(3)} ${(-lockTop).toFixed(3)})`,
};

writeFileSync(
  pathsFile,
  `// Generated by scripts/brand-assets.mjs. Do not edit by hand.
/** The Jinx mark on a 48 grid; the head fills ${MARK_BOX.x}..${MARK_BOX.x + MARK_BOX.w}. Fill with even-odd so the eyes are holes. */
export const MARK = ${JSON.stringify({ d: MARK, box: MARK_BOX })} as const;
/** "${WORD.text}" in Archivo, width ${WORD.wdth}, weight ${WORD.wght}, tracking ${WORD.track}/1000, as outlines. Baseline at y = 0. */
export const WORDMARK = ${JSON.stringify(W)} as const;
/** Mark and wordmark side by side. */
export const LOCKUP = ${JSON.stringify(LOCKUP)} as const;
`,
);

// ---------------------------------------------------------------------------------------------
const vb = (b) => `${b.x} ${b.y} ${b.w} ${b.h}`;
const markSvg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb(MARK_BOX)}"><path fill="${fill}" fill-rule="evenodd" d="${MARK}"/></svg>`;
const wordSvg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb(W.box)}"><path fill="${fill}" d="${W.d}"/></svg>`;
const lockupSvg = (fill) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${LOCKUP.w} ${LOCKUP.h}"><g fill="${fill}"><path fill-rule="evenodd" transform="${LOCKUP.mark}" d="${MARK}"/><path transform="${LOCKUP.word}" d="${W.d}"/></g></svg>`;
/** Favicon: the bare head, ink on light browsers and paper on dark ones. */
const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="4 4 40 40"><style>path{fill:${INK}}@media (prefers-color-scheme:dark){path{fill:${PAPER_ON_DARK}}}</style><path fill-rule="evenodd" d="${MARK}"/></svg>`;
/** App icon: paper head on an ink square. `inset` is how much of the side the head takes. */
const tileSvg = ({ size, inset, radius = 0 }) => {
  const s = (size * inset) / MARK_BOX.h;
  const off = (size - MARK_BOX.h * s) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" rx="${radius}" fill="${INK}"/><path fill="${PAPER}" fill-rule="evenodd" transform="translate(${off} ${off}) scale(${s}) translate(${-MARK_BOX.x} ${-MARK_BOX.y})" d="${MARK}"/></svg>`;
};
const render = (svg, width) => new Resvg(svg, width ? { fitTo: { mode: "width", value: width } } : {}).render().asPng();

mkdirSync(new URL("brand/", PUB), { recursive: true });
const put = (name, body) => writeFileSync(new URL(name, PUB), body);
put("brand/jinx-mark.svg", markSvg(INK));
put("brand/jinx-mark-dark.svg", markSvg(PAPER_ON_DARK));
put("brand/jinx-wordmark.svg", wordSvg(INK));
put("brand/jinx-wordmark-dark.svg", wordSvg(PAPER_ON_DARK));
put("brand/jinx-lockup.svg", lockupSvg(INK));
put("brand/jinx-lockup-dark.svg", lockupSvg(PAPER_ON_DARK));
put("favicon.svg", faviconSvg);
// The API draws the lockup on share cards (apps/api/src/lib/share.ts recolours the ink).
mkdirSync(at("apps/api/assets/brand"), { recursive: true });
writeFileSync(at("apps/api/assets/brand/jinx-lockup.svg"), lockupSvg(INK));
writeFileSync(at("apps/api/assets/brand/jinx-mark.svg"), markSvg(INK));

// Small sizes sit on a rounded ink tile so they read on light and dark tab bars alike.
const fav16 = render(tileSvg({ size: 16, inset: 0.82, radius: 3 }));
const fav32 = render(tileSvg({ size: 32, inset: 0.8, radius: 6 }));
const fav48 = render(tileSvg({ size: 48, inset: 0.78, radius: 9 }));
put("favicon-16.png", fav16);
put("favicon-32.png", fav32);
put("apple-touch-icon.png", render(tileSvg({ size: 180, inset: 0.6 })));
put("icon-192.png", render(tileSvg({ size: 192, inset: 0.58 })));
put("icon-512.png", render(tileSvg({ size: 512, inset: 0.58 })));

// favicon.ico with PNG entries (16, 32, 48)
function ico(entries) {
  const head = Buffer.alloc(6 + 16 * entries.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(entries.length, 4);
  let offset = head.length;
  entries.forEach(([size, png], i) => {
    const o = 6 + i * 16;
    head.writeUInt8(size >= 256 ? 0 : size, o); head.writeUInt8(size >= 256 ? 0 : size, o + 1);
    head.writeUInt8(0, o + 2); head.writeUInt8(0, o + 3);
    head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(png.length, o + 8); head.writeUInt32LE(offset, o + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...entries.map((e) => e[1])]);
}
put("favicon.ico", ico([[16, fav16], [32, fav32], [48, fav48]]));

// ---------------------------------------------------------------------------------------------
// Presentation sheet: lockup light and dark, the mark at 16/32/128/512, the app icons.
{
  const Wd = 2000, Hd = 1240;
  const half = Wd / 2;
  const lockW = 760;
  const lockH = (lockW * LOCKUP.h) / LOCKUP.w;
  const parts = [];
  const comps = [];
  for (const [x0, bg, fg] of [[0, PAPER, INK], [half, DARK, PAPER_ON_DARK]]) {
    parts.push(`<rect x="${x0}" y="0" width="${half}" height="${Hd}" fill="${bg}"/>`);
    comps.push({ input: render(lockupSvg(fg), lockW), left: x0 + 120, top: Math.round(150) });
    let x = x0 + 120;
    const base = 150 + lockH + 170;
    for (const s of [16, 32, 128]) {
      comps.push({ input: render(markSvg(fg), s), left: Math.round(x), top: Math.round(base + 64 - s / 2) });
      x += s + 48;
    }
    comps.push({ input: render(wordSvg(fg), 300), left: Math.round(x + 20), top: Math.round(base + 64 - (300 * W.box.h) / W.box.w / 2) });
    // 512 shown reduced, plus app icons
    const y2 = base + 230;
    comps.push({ input: await sharp(render(markSvg(fg), 512)).resize(300, 300).png().toBuffer(), left: x0 + 120, top: y2 });
    comps.push({ input: await sharp(render(tileSvg({ size: 512, inset: 0.58 }))).resize(180, 180).png().toBuffer(), left: x0 + 480, top: y2 + 60 });
    comps.push({ input: await sharp(render(tileSvg({ size: 180, inset: 0.6 }))).resize(120, 120).composite([{ input: Buffer.from(`<svg width="120" height="120"><rect width="120" height="120" rx="27" fill="#fff"/></svg>`), blend: "dest-in" }]).png().toBuffer(), left: x0 + 700, top: y2 + 90 });
    comps.push({ input: await sharp(fav16).resize(64, 64, { kernel: "nearest" }).png().toBuffer(), left: x0 + 860, top: y2 + 118 });
  }
  const bgPng = render(`<svg xmlns="http://www.w3.org/2000/svg" width="${Wd}" height="${Hd}">${parts.join("")}</svg>`);
  mkdirSync(at("docs/images"), { recursive: true });
  for (const c of comps) { c.left = Math.round(c.left); c.top = Math.round(c.top); }
  await sharp(bgPng).composite(comps).png().toFile(at("docs/images/logo-sheet.png"));
}

console.log(`brand assets written (wordmark from ${file ? file.replace(ROOT.pathname, "") : "logo-paths.ts"})`);
