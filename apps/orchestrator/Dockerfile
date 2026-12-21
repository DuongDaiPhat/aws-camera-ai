# syntax=docker/dockerfile:1
# Build context la ROOT cua monorepo (xem docker-compose.yml)

# ---------- base ----------
FROM node:22-alpine AS base
RUN corepack enable && apk add --no-cache wget ffmpeg
WORKDIR /workspace

# ---------- deps ----------
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/orchestrator/package.json apps/orchestrator/
COPY packages/contracts/package.json packages/contracts/tsconfig.json packages/contracts/tsconfig.build.json packages/contracts/
COPY packages/contracts/src packages/contracts/src/
COPY packages/eslint-config/package.json packages/eslint-config/
RUN pnpm install --frozen-lockfile

# ---------- development ----------
FROM deps AS development
COPY apps/orchestrator ./apps/orchestrator
COPY packages ./packages
WORKDIR /workspace/apps/orchestrator
EXPOSE 3001
CMD ["pnpm", "dev"]

# ---------- build ----------
FROM deps AS build
COPY apps/orchestrator ./apps/orchestrator
COPY packages ./packages
COPY db/migrations ./db/migrations
COPY tools/cd/migrate.mjs ./tools/cd/migrate.mjs
RUN pnpm --filter @cam/orchestrator build

# ---------- production ----------
FROM base AS production
ENV NODE_ENV=production
COPY --from=build /workspace/apps/orchestrator/dist ./apps/orchestrator/dist
COPY --from=build /workspace/node_modules ./node_modules
COPY --from=build /workspace/apps/orchestrator/node_modules ./apps/orchestrator/node_modules
COPY --from=build /workspace/packages/contracts/dist ./packages/contracts/dist
COPY --from=build /workspace/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build /workspace/db/migrations /workspace/db/migrations
COPY --from=build /workspace/tools/cd/migrate.mjs /workspace/apps/orchestrator/cd-migrate.mjs
EXPOSE 3001
USER node
WORKDIR /workspace/apps/orchestrator
CMD ["node", "dist/main.js"]
