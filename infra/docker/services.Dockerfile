# syntax=docker/dockerfile:1.7
# The Doxa services, one target each: api, worker, web, migrate (the docs
# service and renderer targets are added with phase 5). Build from the repo
# root, for example:
#   docker build -f infra/docker/services.Dockerfile --target api -t doxa-api .
# Bun runs the TypeScript sources of the workspace directly; only the web
# app is built (Vite), because its pages are prerendered at build time.

FROM docker.io/oven/bun:1.4.5 AS bun

FROM docker.io/library/node:26-slim AS workspace
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN npm install -g pnpm@10.33.0 && npm cache clean --force
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
RUN pnpm install --frozen-lockfile && pnpm store prune
# Some packages (the agent) export built files, as CI builds them.
RUN pnpm --filter "./packages/**" build
ENV NODE_ENV=production

FROM workspace AS api
WORKDIR /app/apps/server
USER node
EXPOSE 8786
# bunfig.toml in this directory preloads the cloudflare:* shims and the strict fetch guard.
CMD ["bun", "src/main.ts"]

FROM workspace AS worker
WORKDIR /app/apps/agent-worker
USER node
EXPOSE 8790
CMD ["bun", "src/service/main.ts"]

FROM workspace AS migrate
WORKDIR /app/packages/db
USER node
CMD ["node", "scripts/migrate-postgres.mjs"]

FROM workspace AS web-build
# The public URLs are compiled into the client bundle, so they are build arguments.
ARG VITE_API_BASE_URL
ARG VITE_DOCS_BASE_DOMAIN
ARG VITE_DOCS_RENDERER_BASE_URL=""
ARG VITE_AUTH_COOKIE_PREFIX=""
ENV DOXA_WEB_RELEASE=1 \
    VITE_API_BASE_URL=${VITE_API_BASE_URL} \
    VITE_DOCS_BASE_DOMAIN=${VITE_DOCS_BASE_DOMAIN} \
    VITE_DOCS_RENDERER_BASE_URL=${VITE_DOCS_RENDERER_BASE_URL} \
    VITE_AUTH_COOKIE_PREFIX=${VITE_AUTH_COOKIE_PREFIX}
RUN pnpm --filter @doxahq/web build

FROM web-build AS web
WORKDIR /app/apps/web
USER node
EXPOSE 3001
ENV HOST=0.0.0.0 PORT=3001
CMD ["bun", "server.ts"]
