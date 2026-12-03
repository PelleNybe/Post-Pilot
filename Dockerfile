FROM node:22-bookworm-slim

ARG NEXT_PUBLIC_VERSION=1.0.0
ENV NEXT_PUBLIC_VERSION=${NEXT_PUBLIC_VERSION} \
    NODE_ENV=production

LABEL org.opencontainers.image.title="PostPilot" \
      org.opencontainers.image.source="https://github.com/PelleNybe/Post-Pilot" \
      org.opencontainers.image.url="https://coraxcolab.com" \
      org.opencontainers.image.licenses="AGPL-3.0"

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates curl g++ make nginx python3 \
    && rm -rf /var/lib/apt/lists/* \
    && addgroup --system www \
    && adduser --system --ingroup www --home /www --shell /usr/sbin/nologin www \
    && mkdir -p /www /uploads /config \
    && chown -R www:www /www /uploads /config /var/lib/nginx /var/log/nginx \
    && npm install -g pnpm@10.6.1 pm2 --no-fund --no-update-notifier

WORKDIR /app

# Install dependencies in a cached layer first
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/backend/package.json apps/backend/package.json
COPY apps/frontend/package.json apps/frontend/package.json
COPY apps/orchestrator/package.json apps/orchestrator/package.json
COPY apps/commands/package.json apps/commands/package.json
COPY apps/extension/package.json apps/extension/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/sdk/package.json apps/sdk/package.json
COPY libraries/nestjs-libraries/src/database/prisma libraries/nestjs-libraries/src/database/prisma

RUN pnpm install --frozen-lockfile

COPY . .
COPY var/docker/nginx.conf /etc/nginx/nginx.conf

RUN NODE_OPTIONS="--max-old-space-size=6144" pnpm run build

EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -fsS http://localhost:5000/api/health || exit 1

CMD ["sh", "-c", "nginx && pnpm run pm2"]
