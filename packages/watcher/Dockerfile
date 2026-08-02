# Build context is the monorepo root (see docker-compose.yml) — the watcher
# depends on the "cache-coherence" workspace package, so npm needs the whole
# workspace tree present to resolve it during install.

FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/watcher/package.json packages/watcher/package.json
RUN npm ci

COPY packages/core packages/core
COPY packages/watcher packages/watcher
RUN npm run build -w packages/core && npm run build -w packages/watcher

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY --from=builder /app/packages/core/package.json packages/core/package.json
COPY --from=builder /app/packages/core/dist packages/core/dist
COPY --from=builder /app/packages/watcher/package.json packages/watcher/package.json
COPY --from=builder /app/packages/watcher/dist packages/watcher/dist
RUN npm ci --omit=dev --workspace packages/watcher --workspace packages/core

EXPOSE 3100
ENTRYPOINT ["node", "packages/watcher/dist/cli.js"]
CMD ["/config/watcher.json"]
