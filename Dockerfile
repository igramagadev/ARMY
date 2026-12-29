FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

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
