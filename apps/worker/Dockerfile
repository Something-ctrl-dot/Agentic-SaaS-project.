# syntax=docker/dockerfile:1.7
#
# V2-H.2 — production Dockerfile for the Temporal worker.
#
# Build context: repository root (docker build -f apps/worker/Dockerfile .)
#
# Notes:
#   - The worker is started via `ts-node src/worker.ts` (the existing
#     `dev` script in apps/worker/package.json). This image preserves
#     that runtime contract. A future phase may compile to JS and drop
#     ts-node/typescript from the runtime; that change is not part of
#     V2-H.2.
#   - Playwright chromium is installed because @agentic/ai's fetch tool
#     uses a local browser pool. If browser-based fetching is disabled
#     operationally, this layer can be dropped.

# ---------- Stage 1: dependencies (full, for potential native builds) ----------
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN npm install -g npm@11 --no-fund --no-audit
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/ai/package.json packages/ai/
COPY packages/database/package.json packages/database/
COPY packages/observability/package.json packages/observability/
RUN npm ci

# ---------- Stage 2: runtime ----------
FROM node:22-bookworm-slim AS runner
WORKDIR /app
RUN npm install -g npm@11 --no-fund --no-audit

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN groupadd --system --gid 1001 nodejs && \
    useradd  --system --uid 1001 --gid nodejs --home /app worker

# Workspace manifests + full install (ts-node + typescript are needed
# at runtime because the worker still runs via ts-node).
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/ai/package.json packages/ai/
COPY packages/database/package.json packages/database/
COPY packages/observability/package.json packages/observability/
RUN npm ci && npm cache clean --force

# Playwright chromium (needs root to install system deps and browsers)
RUN npx playwright install --with-deps chromium

# Worker + workspace sources
COPY apps/worker/src ./apps/worker/src
COPY apps/worker/tsconfig.json ./apps/worker/
COPY apps/worker/package.json ./apps/worker/
COPY packages/ai/src ./packages/ai/src
COPY packages/ai/tsconfig.json ./packages/ai/
COPY packages/ai/package.json ./packages/ai/
COPY packages/database/src ./packages/database/src
COPY packages/database/tsconfig.json ./packages/database/
COPY packages/database/package.json ./packages/database/
COPY packages/observability/src ./packages/observability/src
COPY packages/observability/tsconfig.json ./packages/observability/
COPY packages/observability/package.json ./packages/observability/

RUN chown -R worker:nodejs /app /ms-playwright

USER worker
WORKDIR /app/apps/worker
CMD ["npx", "ts-node", "src/worker.ts"]
