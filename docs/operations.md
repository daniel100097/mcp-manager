# Operating mcp-manager

The examples use the repository's Compose service. For source installations use
`bun src/server/main.ts <command>` with the same configuration as the server.

## Deployment

Use one server process per SQLite database. Put HTTPS in front of it. Set `APP_URL` to the
external origin, for example `https://mcp.example.com`. Preserve the Host and Authorization
headers and the MCP headers. Allow streamed responses and a request timeout above 90 seconds.
Allow at least 50 MiB plus multipart overhead if users upload large files. The application rejects
HTTP request bodies above 64 MiB. Keep the public routes at the root of the origin.

Set `TRUSTED_PROXY_HOPS` to the number of trusted forwarding proxies. Keep it at zero for direct
connections. With one proxy, overwrite any incoming X-Forwarded-For with the socket address.
With multiple proxies, sanitize at the edge and append at each trusted hop. Prevent direct access
to the origin from untrusted networks. The selected address is used for login throttling and audit.

A successful `GET /up` reads the database and returns `ok`. It does not contact upstream services.
Verify connectivity with a real machine token from the intended development directory.

```sh
mcp-manager-bridge --version
mcp-manager-bridge --check --agent codex
```

Set `MCP_MANAGER_URL` and `MCP_MANAGER_TOKEN` in the bridge's environment. The check starts assigned
local commands, reports supervised tool lists and checks the gateway. Only run it for trusted assignments.

## Accounts and access

```sh
docker compose exec mcp-manager bun main.js user:list
docker compose exec mcp-manager bun main.js user:create dev@example.com Developer
docker compose exec mcp-manager bun main.js user:password dev@example.com
docker compose exec mcp-manager bun main.js user:disable dev@example.com
docker compose exec mcp-manager bun main.js user:enable dev@example.com
docker compose exec mcp-manager bun main.js user:delete dev@example.com
```

Password commands prompt without echo. For automation, supply `MCPM_PASSWORD` through a protected
environment variable. Resetting a password invalidates browser sessions and can add password login
to an SSO account. Disabling an account signs out browsers, blocks machine access and stops its
shared servers from serving other users. Enabling it again restores otherwise valid machine tokens.
Revoke compromised tokens separately. Deletion without `--force` previews affected linked servers
and exits with an error. Appending `--force` permanently removes the account, linked copies, owned
configuration, uploads and activity.

An active machine token can be rotated from the console. The replacement keeps the machine and
agent and project locks. The default invalidates the old token immediately and keeps the original
expiry on the replacement. For a planned change, choose up to 168 hours of overlap. The original
expiry still applies to the old token. Update agents and check last use before the overlap ends.
A rotated token cannot be revealed again. Deleting a revoked or expired token preserves its audit history.

## Backups, upgrades and rollback

While the server is running, create a consistent snapshot of committed SQLite data, including
changes in the WAL.

```sh
docker compose exec -T mcp-manager bun main.js backup
```

The command prints the size and path. It defaults to a timestamped file under
`STORAGE_DIR/backups`. A final filename argument selects a different destination, for example
`backup /app/storage/backups/pre-upgrade.sqlite`. It refuses to overwrite an existing file.
Use a writable filesystem that supports hard links. Schedule the command on the host if needed.
Copy snapshots off the host and protect them as carefully as the live database. Store the matching
`APP_KEY` separately. The snapshot contains encrypted secrets, identities, sessions and log data.
It excludes staged file contents. For a complete recovery point, preserve the storage volume too.

Before an upgrade, check available space for the database, snapshot and migration work. Save the
current image reference and configuration. Stop the old service before starting the new one on the
same volume. When an existing Bun database needs migration the server takes another snapshot in
`backups/` beside `DATABASE_PATH`. Failed backups block the upgrade. After a successful migration
it keeps the newest three automatic snapshots for that database. Manual backups are left alone.
For Rust installations follow the [import and rollback instructions](../README.md#importing-a-rust-installation).

To restore a Bun snapshot or roll back an upgrade, follow these steps.

1. Stop every writer. Preserve the current database, its `-wal` and `-shm` files and the volume
   together in a separate location.
2. Check the chosen snapshot with SQLite's `PRAGMA integrity_check` and `PRAGMA foreign_key_check`.
   Expect `ok` and no rows, respectively.
3. Put a copy of the snapshot at `DATABASE_PATH` with no stale sidecar files. Restore ownership
   and permissions for the runtime user (UID 10001 in the image).
4. Restore the matching key and configuration. Start the image that wrote the snapshot for a
   rollback. Check `/up`, sign in, and verify a representative assignment and tool call.
5. Review credentials and tokens changed since the snapshot. Restoring older data can undo a
   revocation. Discard or re-stage any missing temporary uploads.

## Housekeeping and activity

About ten seconds after startup the service flushes last-seen data, removes expired uploads,
temporary access, sessions and sign-in flows, prunes activity and resumes pending syncs. Normal
intervals are 30 seconds for last-seen writes, one minute for ended temporary access, five minutes
for upload cleanup, one hour for sessions and server checks, and one day for logs.
`AUDIT_LOG_RETENTION_DAYS` defaults to 90. `TOOL_SYNC_INTERVAL_HOURS` defaults to 24 and accepts
zero to turn off periodic refresh of previously synced servers. A pending sync is still recovered on
restart.

Use **Activity** to filter by method, token, project, time or failure type. Pages use a stable
timestamp and row ID cursor. CSV and NDJSON downloads stream matching summary columns. Open an
individual event to inspect sanitized details. Local-only activity stays on the machine.
