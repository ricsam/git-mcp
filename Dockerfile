# syntax=docker/dockerfile:1

# The official Bun Alpine image, pinned by its multi-arch index digest (verify against Docker Hub when bumping).
ARG BUN_IMAGE=oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b

FROM ${BUN_IMAGE} AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM dependencies AS build
COPY . .
# Web app -> dist/
RUN bun run build

FROM ${BUN_IMAGE} AS production-dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM ${BUN_IMAGE} AS runtime
WORKDIR /app

# git serves every repository operation (clone, push, browsing, merges); merges need git >= 2.40.
# tini runs as PID 1: git leaves orphaned helper processes behind (for example when a hook refuses a push), and only an
# init process reaps them; under Bun as PID 1 they would pile up as zombies. -s also covers `docker run --init`.
RUN apk add --no-cache git tini \
 && git --version

ENV NODE_ENV=production \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=3000 \
    SSH_PORT=2222 \
    HOME=/tmp

RUN mkdir -p /data && chown 1000:1000 /data
COPY --from=production-dependencies --chown=1000:1000 /app/node_modules ./node_modules
COPY --from=build --chown=1000:1000 /app/package.json ./package.json
COPY --from=build --chown=1000:1000 /app/server ./server
COPY --from=build --chown=1000:1000 /app/shared ./shared
COPY --from=build --chown=1000:1000 /app/dist ./dist

USER 1000:1000
EXPOSE 3000 2222
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const response = await fetch(`http://127.0.0.1:${process.env.PORT || 3000}/healthz`); if (!response.ok) process.exit(1)"]

ENTRYPOINT ["/sbin/tini", "-s", "--"]
CMD ["bun", "server/index.ts"]
