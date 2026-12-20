# mcp-manager

A self-hosted gateway that gives coding agents one MCP endpoint. The Docker image runs the Bun server,
MCP gateway, and web UI. The standalone `mcp-manager-bridge` executable runs on developer machines.
`docs/ARCHITECTURE.md` covers the data model, gateway, policy, bridge and security. See `docs/operations.md` for operations.

**Stack:** Bun, tRPC, Drizzle ORM on `bun:sqlite`, zod v4, `@modelcontextprotocol/client`, `@modelcontextprotocol/server`, QuickJS (custom tools),
React, React Router, TanStack Query, Tailwind and shadcn/ui.

## Commands

- Run in development: `bun run dev` (`bun --hot src/server/main.ts serve`, reads `.env`)
- Run a CLI command: `bun src/server/main.ts help` or `bun run bridge --help`
- Run tests: `bun test`, one file with `bun test tests/<file>`
- Typecheck: `bunx tsc --noEmit`
- Lint and format: `bunx biome check .`, fix with `bunx biome check --write <files>`
- Build the bridge: `bun build.ts` (`dist/mcp-manager-bridge`), `bun build.ts <bun-target>` to cross-compile,
  `bun build.ts --all` for every release platform
- Build the server image with `docker build -t mcp-manager:local .`.
- Test both with `MCPM_BRIDGE_BINARY=dist/mcp-manager-bridge MCPM_TEST_IMAGE=mcp-manager:local bun test`.

## Layout

```
src/server/main.ts          Bun entry point for serve, user commands, backup, key:generate and import:rust
src/server/env.ts           Settings from the environment (`env()`), replaceable in tests
src/server/db/schema.ts     Drizzle schema (bun:sqlite). Types: User, Machine, Project, McpServer, …
src/server/db/index.ts      `db` (live binding), `openDatabase`, `setDatabase`, `isUniqueViolation`
src/server/db/migrations/   SQL migrations, bundled into the server image and run on start
src/server/db/import-rust.ts    Automatic Rust volume migration and manual snapshot import
src/server/crypto.ts        `encrypt`/`decrypt`/`encryptJson`/`decryptJson`, `sha256Hex`, `randomBase62`
src/server/auth/            Better Auth sessions and password login, openid-client for SSO
src/server/trpc.ts          `router`, `publicProcedure`, `protectedProcedure`, `invalid(field, msg)`, `notFound()`
src/server/domain/          Pure domain logic: slugs, naming, policy, assignments, credentials, tokens, custom tools
src/server/http.ts          Bun.serve wiring; `handleApiRequest(request, info)` routes all non-UI requests
src/server/routers/         tRPC routers, one per resource, combined in src/server/router.ts
src/server/gateway/         The `/mcp` endpoint agents connect to
src/server/bridge-api/      The `/bridge/*` machine-token API the bridge CLI calls
src/server/upstream/        Talking to upstream MCP servers: SSRF guard, client pool, OAuth, tool sync
src/server/custom-tools/    QuickJS sandbox in a separate Bun process for each custom tool
src/server/uploads/         Staged file uploads
src/server/audit.ts         Activity log
src/server/tasks.ts         Recurring housekeeping
src/bridge/                 The `mcp-manager-bridge` CLI: options, project detection, gateway client, local servers
src/web/                    React app (shadcn components in src/web/components/ui)
tests/                      `bun test`; tests/setup.ts gives every test a fresh in-memory database
build.ts                    Compiles the standalone bridge
build-server.ts             Bundles JavaScript and web assets for the image
Dockerfile, docker-compose.yml, .github/workflows/ci.yml   Packaging and CI
```

## Conventions

- **Check sibling files first** and match the existing patterns. Organize by domain; do not add folders or
  abstractions speculatively.
- **Style:** direct, readable TypeScript; clear domain names; short functions. Comments only for a non-obvious
  *why*, never to narrate what the code does. 4-space indent, double quotes (Biome). All user-facing copy in English.
- **Database:** Drizzle with `bun:sqlite` is synchronous: `db.select().from(t).where(...).all()` / `.get()`,
  `db.insert(t).values(...).returning().get()`, `db.update(t).set(...).where(...).run()`,
  `db.transaction((tx) => { ... })` (the callback must be synchronous). Import `db` with a static import
  (`import { db } from "../db"`); it is a live binding assigned at start, so never copy it into a module-level
  constant and never destructure it from a dynamic `import()`.
- Columns are camelCase in TypeScript and snake_case in SQLite. Timestamps are `Date`. JSON columns are typed.
  Schema changes are forward-only: add a migration, never edit one that has shipped.
- **Tenancy:** always scope queries by `userId`. One user must never see or change another user's rows; answer
  as "not found".
- **Secrets** are stored encrypted with `encrypt`/`encryptJson` and never sent to the browser or logged.
- **Errors (tRPC):** `invalid("field", "message")` for a user mistake on one input field (forms show it next to
  the field); `notFound()` for missing or foreign records; plain `TRPCError` otherwise. Validate input with zod.
- **Wire formats are a contract** with agents and with bridge binaries already installed on developer machines:
  the `/mcp` endpoint, the `/bridge/*` API (paths, headers, snake_case JSON), upload URLs, the OAuth callback
  path, tool names, and the error messages agents see. Do not change them casually. The web UI's own API is tRPC
  with camelCase and can change freely.
- **The bridge stays light and self-contained.**
  `src/bridge` may import pure modules from `src/server/domain` but never the database, `env()` or web code.
  Standard output is the bridge's MCP channel, so it logs to standard error only. The compiled binary does not
  autoload `.env` or `bunfig.toml`, because the bridge runs inside other people's repositories.
- **Dependencies:** avoid adding more. Library APIs may be newer than you remember: read the `.d.ts` files in
  `node_modules` instead of guessing.

## Tests

- Test behavior through the public surface: the tRPC caller (`caller(user)`), `handleApiRequest`, exported
  functions, or for the bridge the CLI itself as a child process. Do not test library behavior.
- `tests/helpers.ts` has `createUser`, `createMachine`, `createProject`, `caller(user)`; helpers for one area live
  in `tests/helpers.<area>.ts` (`tests/helpers.bridge.ts` has a fake remote for the bridge).
- For upstream MCP servers, start a real in-process one on port 0 with `Bun.serve` and the MCP SDK (set
  `allowPrivateUpstreamUrls: true` via `setEnv(testEnv({...}))`). No test may need the network.
- Listen on port 0 or a random high port. Stop every process a test starts by PID, never by name: other programs
  named `mcp-manager` may be running on the machine.
- Before you finish: `bunx tsc --noEmit`, `bunx biome check .`, `bun test`.
