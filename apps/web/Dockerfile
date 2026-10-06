# syntax=docker/dockerfile:1.7
#
# V2-H.2 — production Dockerfile for the Next.js web app.
#
# Build context: repository root (docker build -f apps/web/Dockerfile .)
#
# Notes:
#   - next.config.js does NOT enable `output: 'standalone'`; the runtime
#     uses the classic `next start` pattern. No config change was made.
#   - The web workspace declares @agentic/observability as a dependency
#     and imports @agentic/database at runtime via workspace resolution;
#     the workspace symlinks are created by `npm ci` at the repo root.

# ---------- Stage 1: dependencies (full, for build) ----------
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN npm install -g npm@11 --no-fund --no-audit
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/ai/package.json packages/ai/
COPY packages/database/package.json packages/database/
COPY packages/observability/package.json packages/observability/
RUN npm ci

# ---------- Stage 2: build ----------
FROM deps AS builder
COPY . .
RUN npm run build --workspace=web

# ---------- Stage 3: runtime ----------
FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000

RUN groupadd --system --gid 1001 nodejs && \
    useradd  --system --uid 1001 --gid nodejs --home /app nextjs

# Production-only dependency install (workspace-aware symlinks created)
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/ai/package.json packages/ai/
COPY packages/database/package.json packages/database/
COPY packages/observability/package.json packages/observability/
RUN npm ci --omit=dev && npm cache clean --force

# Workspace package sources (runtime resolution via "main": "src/index.ts")
COPY --from=builder /app/packages/ai/src ./packages/ai/src
COPY --from=builder /app/packages/database/src ./packages/database/src
COPY --from=builder /app/packages/observability/src ./packages/observability/src

# Built Next.js app
COPY --from=builder /app/apps/web/.next ./apps/web/.next
COPY --from=builder /app/apps/web/public ./apps/web/public
COPY --from=builder /app/apps/web/next.config.js ./apps/web/
COPY --from=builder /app/apps/web/package.json ./apps/web/

RUN chown -R nextjs:nodejs /app

USER nextjs
WORKDIR /app/apps/web
EXPOSE 3000
CMD ["npx", "next", "start", "-p", "3000"]
