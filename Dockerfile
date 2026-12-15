ARG BUN_VERSION=1.4.5
FROM oven/bun:${BUN_VERSION} AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY tsconfig.json bunfig.toml build-server.ts ./
COPY src/server ./src/server
COPY src/web ./src/web
RUN bun run build:server

FROM oven/bun:${BUN_VERSION} AS runtime
WORKDIR /app
COPY --from=builder /app/dist/server/ ./
RUN mkdir -p /app/storage && chown 10001:10001 /app/storage

ENV NODE_ENV=production \
    SERVER_HOST=0.0.0.0 \
    SERVER_PORT=8000 \
    DATABASE_PATH=/app/storage/database.sqlite \
    STORAGE_DIR=/app/storage

USER 10001:10001
EXPOSE 8000
VOLUME ["/app/storage"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["bun", "-e", "process.exit((await fetch('http://127.0.0.1:' + process.env.SERVER_PORT + '/up')).ok ? 0 : 1)"]

ENTRYPOINT ["bun", "/app/main.js"]
CMD ["serve"]
