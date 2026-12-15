# syntax=docker/dockerfile:1.7
FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml* ./
RUN pnpm install --no-frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build
RUN pnpm prune --prod

FROM node:22-alpine AS runtime
RUN apk add --no-cache docker-cli docker-cli-compose zip unzip su-exec tini \
  && rm -rf /var/cache/apk/*
ENV NODE_ENV=production \
    AGENT_HOST=0.0.0.0 \
    AGENT_PORT=9090 \
    AGENT_STATE_DIR=/var/lib/cloud-panel/agent \
    AGENT_HOST_ROOT=/host
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN mkdir -p /var/lib/cloud-panel/agent
# The agent runs as root so it can access the Docker socket (/var/run/docker.sock).
# It is never published publicly: keep it on a private network or behind mTLS.
EXPOSE 9090
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:9090/livez >/dev/null 2>&1 || exit 1
