# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS base
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

FROM base AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src
RUN --mount=type=secret,id=prisma_ca,target=/run/secrets/prisma-ca.pem,required=false \
    if [ -f /run/secrets/prisma-ca.pem ] && grep -q 'BEGIN CERTIFICATE' /run/secrets/prisma-ca.pem; then \
      NODE_OPTIONS=--use-system-ca NODE_EXTRA_CA_CERTS=/run/secrets/prisma-ca.pem DATABASE_URL=postgresql://build:build@localhost/build npm run db:generate; \
    else \
      NODE_OPTIONS=--use-system-ca DATABASE_URL=postgresql://build:build@localhost/build npm run db:generate; \
    fi \
    && npm run build

FROM build AS production-dependencies
RUN npm prune --omit=dev

FROM base AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/prisma.config.ts ./prisma.config.ts
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node docker-entrypoint.sh ./docker-entrypoint.sh
COPY --chown=node:node certs/ap-southeast-1-bundle.pem /app/certs/ap-southeast-1-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/app/certs/ap-southeast-1-bundle.pem
USER node
EXPOSE 5001
ENTRYPOINT ["sh", "/app/docker-entrypoint.sh"]
CMD ["node", "dist/src/server.js"]
