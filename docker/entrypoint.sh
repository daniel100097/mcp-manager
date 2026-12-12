#!/usr/bin/env bash
set -euo pipefail

mkdir -p /app/storage/app/uploads

if [[ "${1:-serve}" == "serve" ]]; then
    if [[ "${SKIP_MIGRATIONS:-false}" != "true" ]]; then
        /app/mcp-manager migrate --force
    fi

    if [[ "${RUN_QUEUE_WORKER:-true}" == "true" ]]; then
        /app/mcp-manager queue:work &
        WORKER_PID=$!

        /app/mcp-manager "$@" &
        SERVER_PID=$!

        terminate() {
            kill -TERM "$SERVER_PID" "$WORKER_PID" 2>/dev/null || true
            wait "$SERVER_PID" 2>/dev/null || true
            wait "$WORKER_PID" 2>/dev/null || true
            exit 0
        }

        trap terminate SIGTERM SIGINT
        wait -n "$SERVER_PID" "$WORKER_PID"
        EXIT_CODE=$?
        kill -TERM "$SERVER_PID" "$WORKER_PID" 2>/dev/null || true
        wait || true
        exit "$EXIT_CODE"
    fi

    exec /app/mcp-manager "$@"
fi

exec /app/mcp-manager "$@"
