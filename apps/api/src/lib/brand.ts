/** The product name and the public website, used in share links, previews and alerts. */
export const BRAND_NAME = "Jinx";
// TODO: switch to the Jinx domain once one is bought (jinx.trade is a candidate, not owned).
// Keep in step with apps/web/src/config/brand.ts. JINX_APP_URL overrides it at runtime.
export const SITE_URL = "https://weft.fi";
export const SITE_DOMAIN = new URL(SITE_URL).host;
