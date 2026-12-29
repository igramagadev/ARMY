FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

ENV NODE_ENV=production \
    HOME=/tmp \
    DATABASE_PATH=/app/data/bot_database.db \
    LOG_DIR=/app/data/logs

WORKDIR /app

COPY --chmod=755 scripts/archive.mjs scripts/health.mjs ./scripts/

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh ./
RUN chmod 755 /app/docker-entrypoint.sh \
    && mkdir -p /app/data/logs \
    && chown -R node:node /app/data

USER node

ENTRYPOINT ["/app/docker-entrypoint.sh"]
