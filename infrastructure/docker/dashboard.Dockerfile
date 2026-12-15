# syntax=docker/dockerfile:1.7
# Build context: repository root
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY apps/dashboard/package.json ./apps/dashboard/package.json
RUN pnpm install --no-frozen-lockfile --filter dashboard...
COPY apps/dashboard ./apps/dashboard
ARG NEXT_PUBLIC_API_BASE=/backend
ARG API_INTERNAL_URL=http://api:8000
ENV NEXT_PUBLIC_API_BASE=$NEXT_PUBLIC_API_BASE \
    API_INTERNAL_URL=$API_INTERNAL_URL \
    NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter dashboard build

FROM node:22-alpine AS runtime
RUN apk add --no-cache curl tini
WORKDIR /repo
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build /repo/package.json ./package.json
COPY --from=build /repo/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/packages ./packages
COPY --from=build /repo/apps/dashboard/package.json ./apps/dashboard/package.json
COPY --from=build /repo/apps/dashboard/node_modules ./apps/dashboard/node_modules
COPY --from=build /repo/apps/dashboard/.next ./apps/dashboard/.next
COPY --from=build /repo/apps/dashboard/public ./apps/dashboard/public
COPY --from=build /repo/apps/dashboard/next.config.ts ./apps/dashboard/next.config.ts
WORKDIR /repo/apps/dashboard
EXPOSE 3000
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3000", "-H", "0.0.0.0"]
