// Renders apps/web/public/og.png and og-practice.png (the link previews) from og.html with the site's own fonts.
// Usage: node scripts/og/render.mjs   (needs Google Chrome installed)
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
const require = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const sharp = require("sharp");
// og.html carries a <!--LOCKUP--> placeholder, filled with the outlined lockup from scripts/brand-assets.mjs.
const lockup = readFileSync(new URL("../../apps/web/public/brand/jinx-lockup.svg", import.meta.url), "utf8");
const source = readFileSync(new URL("og.html", import.meta.url), "utf8").replace("<!--LOCKUP-->", lockup);
// The practice demo has no wallets, so its picture says what it does instead.
const versions = {
  "og.png": source,
  "og-practice.png": source.replace("Runs from your own wallet", "Practice with pretend money"),
};
for (const [name, page] of Object.entries(versions)) {
  const html = join(tmpdir(), `jinx-${process.pid}-${name}.html`);
  const shot = join(tmpdir(), `jinx-${process.pid}-${name}`);
  writeFileSync(html, page);
  execFileSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
    "--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=2",
    "--window-size=1200,630", "--virtual-time-budget=8000", `--screenshot=${shot}`, `file://${html}`,
  ], { stdio: "ignore" });
  await sharp(shot).resize(1200, 630).png({ compressionLevel: 9 }).toFile(new URL(`../../apps/web/public/${name}`, import.meta.url).pathname);
  console.log(`${name} written`);
}
