# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:26.13.1-slim
# Targets: `gateway` and `mock-provider` (ADR-027). Node runs the .ts sources directly, so there
# is no compile step. Workspace packages stay symlinked outside node_modules because Node refuses
# to strip types from files under node_modules (so no `pnpm deploy`).

FROM ${NODE_IMAGE} AS base
ARG PNPM_VERSION=12.23.0
RUN npm install -g pnpm@${PNPM_VERSION} && npm cache clean --force
WORKDIR /app

# Manifests only: the install layer is cached until a dependency changes.
FROM base AS manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/gateway/package.json apps/gateway/package.json
COPY apps/mock-provider/package.json apps/mock-provider/package.json
COPY packages/providers/package.json packages/providers/package.json
COPY packages/pii-scrub/package.json packages/pii-scrub/package.json
COPY packages/ratelimit/package.json packages/ratelimit/package.json
COPY packages/semcache/package.json packages/semcache/package.json
COPY packages/sse-proxy/package.json packages/sse-proxy/package.json
COPY tests/compat/package.json tests/compat/package.json
COPY tests/system/package.json tests/system/package.json

FROM manifests AS gateway-build
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "@gatekeeper/gateway..."
COPY apps/gateway apps/gateway
COPY packages/providers packages/providers
COPY packages/pii-scrub packages/pii-scrub
COPY packages/ratelimit packages/ratelimit
COPY packages/semcache packages/semcache
COPY packages/sse-proxy packages/sse-proxy
# migrate.ts resolves ../../../../db/migrations from apps/gateway/src/db
COPY db/migrations db/migrations

FROM manifests AS mock-build
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "@gatekeeper/mock-provider..."
COPY apps/mock-provider apps/mock-provider

FROM ${NODE_IMAGE} AS mock-provider
ENV NODE_ENV=production
WORKDIR /app/apps/mock-provider
COPY --from=mock-build --chown=node:node /app /app
USER node
EXPOSE 4010
CMD ["node", "src/main.ts"]

# Keep last: Render (and a plain `docker build .`) builds the final stage, which must be the gateway.
FROM ${NODE_IMAGE} AS gateway
ENV NODE_ENV=production
ENV HOST=0.0.0.0
WORKDIR /app/apps/gateway
COPY --from=gateway-build --chown=node:node /app /app
USER node
EXPOSE 8080
CMD ["node", "src/main.ts"]
