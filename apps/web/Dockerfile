# syntax=docker/dockerfile:1
# Build context la ROOT cua monorepo
FROM node:22-alpine AS base
RUN corepack enable
WORKDIR /workspace

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/tsconfig.json packages/contracts/tsconfig.build.json packages/contracts/
COPY packages/contracts/src packages/contracts/src/
COPY packages/eslint-config/package.json packages/eslint-config/
RUN pnpm install --frozen-lockfile

FROM deps AS development
COPY apps/web ./apps/web
COPY packages ./packages
WORKDIR /workspace/apps/web
EXPOSE 3000
CMD ["pnpm", "dev"]

FROM deps AS build
COPY apps/web ./apps/web
COPY packages ./packages
ARG NEXT_PUBLIC_API_BASE_URL
ARG NEXT_PUBLIC_WEBRTC_ICE_SERVERS
RUN pnpm --filter @cam/web build

FROM base AS production
ENV NODE_ENV=production
COPY --from=build /workspace/apps/web/.next/standalone ./
COPY --from=build /workspace/apps/web/.next/static ./apps/web/.next/static
COPY --from=build /workspace/apps/web/public ./apps/web/public
EXPOSE 3000
USER node
CMD ["node", "apps/web/server.js"]
