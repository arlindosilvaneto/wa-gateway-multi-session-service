# Proxy service image (Fastify + Prisma + SQLite).
# Forward-looking: package.json / src / prisma migrations land with the
# implementation (AGENTS.md steps 1-6). This file pins the runtime contract now
# so `docker compose up` has a stable build to target.
FROM node:20-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
COPY prisma ./prisma
RUN npm ci && npx prisma generate

FROM node:20-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S app && adduser -S app -G app && mkdir -p /data && chown app:app /data
COPY --from=builder --chown=app:app /app/node_modules ./node_modules
COPY --from=builder --chown=app:app /app/dist ./dist
COPY --from=builder --chown=app:app /app/prisma ./prisma
COPY --chown=app:app package.json ./
USER app
EXPOSE 8080
VOLUME /data
# Applies pending Prisma migrations, then boots the Fastify composition root.
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/index.js"]
