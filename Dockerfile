# Jinx API. Node 24 runs the TypeScript sources directly (type stripping), so there is no build step.
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 JINX_DATA_DIR=/data

# Trade films render in headless Chromium and are encoded with ffmpeg (see apps/api/src/lib/film.ts).
RUN apt-get update && apt-get install -y --no-install-recommends chromium ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
ENV CHROME_PATH=/usr/bin/chromium FFMPEG_PATH=/usr/bin/ffmpeg

# Workspace manifests first, so dependency installs cache between deploys.
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/strategy/package.json packages/strategy/
COPY packages/venues/package.json packages/venues/
COPY packages/engine/package.json packages/engine/
COPY packages/execution/package.json packages/execution/
RUN npm ci --omit=dev -w @jinx/api --include-workspace-root=false --ignore-scripts

COPY packages ./packages
COPY apps/api ./apps/api

EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/api/src/server.ts"]
