# syntax=docker/dockerfile:1.7

FROM node:24-bookworm-slim AS frontend-builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY vite.config.ts tsconfig.json ./
COPY resources ./resources
COPY public ./public
RUN npm run build


FROM rust:1-bookworm AS rust-builder
WORKDIR /app

ENV CARGO_INCREMENTAL=0

COPY Cargo.toml Cargo.lock build.rs ./
COPY database ./database
COPY src ./src

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/app/target \
    cargo build --release --locked && \
    cp /app/target/release/mcp-manager /usr/local/bin/mcp-manager


FROM debian:bookworm-slim AS runtime
WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl tini && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd --system --gid 10001 app && \
    useradd --system --uid 10001 --gid app --home-dir /app --shell /usr/sbin/nologin app

COPY --from=rust-builder /usr/local/bin/mcp-manager /app/mcp-manager
COPY --from=frontend-builder /app/public /app/public
COPY resources/views /app/resources/views
COPY docker/entrypoint.sh /app/entrypoint.sh

RUN chmod +x /app/entrypoint.sh && \
    mkdir -p /app/storage/app/uploads && \
    chown -R app:app /app

ENV APP_ENV=production \
    APP_DEBUG=false \
    SERVER_HOST=0.0.0.0 \
    SERVER_PORT=8000 \
    DB_CONNECTION=sqlite \
    DATABASE_URL="sqlite://storage/app/database.sqlite?mode=rwc&journal_mode=wal&synchronous=normal&busy_timeout=5000&foreign_keys=on" \
    SESSION_DRIVER=database \
    SESSION_ENCRYPT=true \
    CACHE_STORE=database \
    QUEUE_CONNECTION=database \
    LOG_CHANNEL=stderr \
    RUN_QUEUE_WORKER=true

USER app
EXPOSE 8000
VOLUME ["/app/storage"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${SERVER_PORT:-8000}/up" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/app/entrypoint.sh"]
CMD ["serve"]
