#!/usr/bin/env bash
# Builds the Jinx static site and publishes it to Vercel.
# Usage: JINX_API_URL=https://<your-api-host> scripts/deploy-web.sh            # production
#        JINX_API_URL=https://<your-api-host> scripts/deploy-web.sh --preview  # preview URL only
# Without JINX_API_URL the app is built closed (landing page only, the app says it opens soon).
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
export NEXT_PUBLIC_API_URL="${JINX_API_URL-}"
API="$NEXT_PUBLIC_API_URL"
if [ -z "$NEXT_PUBLIC_API_URL" ]; then
  echo "No API URL: building the app as closed."
  export NEXT_PUBLIC_APP_CLOSED=1
  API="http://localhost:8787"
fi
npm run build -w @jinx/web

# Headers (scripts/deploy-web.sh, below): the Content-Security-Policy is strict where it protects users
# (scripts, frames: only Privy, WalletConnect and Cloudflare's captcha; nobody may frame the site; no
# plugins; forms post only to us) and open where the app needs it (images and data over https: token
# logos and the API come from many hosts). Next's static export needs inline scripts, so no nonces.
# Deploy from a copy outside the repo: the Vercel CLI otherwise walks up and uploads the source tree.
TMP=$(mktemp -d)
cp -R apps/web/out/. "$TMP/"
cp -R apps/web/.vercel "$TMP/.vercel"
cat > "$TMP/vercel.json" <<JSON
{
  "framework": null,
  "buildCommand": "echo static",
  "installCommand": "echo skip",
  "outputDirectory": ".",
  "cleanUrls": true,
  "redirects": [
    { "source": "/app", "destination": "/home", "permanent": false },
    { "source": "/app/library", "destination": "/strategies", "permanent": false },
    { "source": "/app/live", "destination": "/wallets", "permanent": false },
    { "source": "/app/accounts", "destination": "/wallets", "permanent": true },
    { "source": "/app/earnings", "destination": "/revenue", "permanent": false },
    { "source": "/app/runs", "destination": "/portfolio", "permanent": false },
    { "source": "/app/:path*", "destination": "/:path*", "permanent": false },
    { "source": "/library", "destination": "/strategies", "permanent": false },
    { "source": "/live", "destination": "/wallets", "permanent": false },
    { "source": "/accounts", "destination": "/wallets", "permanent": true },
    { "source": "/runs", "destination": "/portfolio", "permanent": false }
  ],
  "rewrites": [
    { "source": "/s/:id", "destination": "${API}/share/:id" },
    { "source": "/og/strategy/:file", "destination": "${API}/og/strategy/:file" },
    { "source": "/r/:id", "destination": "${API}/result/:id" },
    { "source": "/og/result/:file", "destination": "${API}/og/result/:file" },
    { "source": "/d/:id", "destination": "${API}/draft/:id" },
    { "source": "/og/draft/:file", "destination": "${API}/og/draft/:file" },
    { "source": "/mcp", "destination": "${API}/mcp" },
    { "source": "/@:name", "destination": "/u?name=:name" }
  ],
  "trailingSlash": false,
  "headers": [
    { "source": "/_next/static/(.*)", "headers": [{ "key": "Cache-Control", "value": "public, max-age=31536000, immutable" }] },
    { "source": "/(.*)", "headers": [
      { "key": "X-Content-Type-Options", "value": "nosniff" },
      { "key": "Referrer-Policy", "value": "strict-origin-when-cross-origin" },
      { "key": "X-Frame-Options", "value": "DENY" },
      { "key": "Content-Security-Policy", "value": "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; media-src 'self' blob: https:; connect-src 'self' https: wss:; frame-src https://auth.privy.io https://verify.walletconnect.com https://verify.walletconnect.org https://challenges.cloudflare.com; child-src https://auth.privy.io https://verify.walletconnect.com https://verify.walletconnect.org; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests" }
    ] }
  ]
}
JSON
cd "$TMP"
if [ "${1:-}" = "--preview" ]; then npx -y vercel@latest deploy --yes; else npx -y vercel@latest deploy --prod --yes; fi
cd "$ROOT" && rm -rf "$TMP"
