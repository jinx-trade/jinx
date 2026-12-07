/** The product name and the public website, used in share links, previews and alerts. */
export const BRAND_NAME = "Jinx";
// The public website: JINX_APP_URL, else the public demo. The web app's twin is NEXT_PUBLIC_SITE_URL
// (apps/web/src/config/brand.ts).
export const SITE_URL = (process.env.JINX_APP_URL?.trim() || "https://jinx-eight.vercel.app").replace(/\/$/, "");
export const SITE_DOMAIN = new URL(SITE_URL).host;
