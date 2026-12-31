<img src="src/web/favicon.svg" width="64" height="64" alt="mcp-manager logo">

# mcp-manager

A self-hosted gateway that gives every coding agent you use (Claude Code, Codex, Cursor, OpenCode, …) one MCP
endpoint. You decide in a web UI which MCP servers and tools each machine and project gets. Upstream credentials
stay on the server, and every tool call is recorded in an activity log.

## Concepts

| Thing | What it is |
| --- | --- |
| **Machine** | A computer your agents run on (laptop, devbox, CI). Agents authenticate with one of its **machine tokens**. |
| **Project** | A code base on **one machine**, identified by a project key such as `acme-api`. A project gets **everything added to its machine**, plus what you add to the project itself. The same repository on a second machine is a second project. |
| **MCP server** | A remote MCP server (Streamable HTTP), or a local stdio server that `mcp-manager-bridge` starts on your machine. Its tools are switched on or off on the server and apply everywhere it is added. |
| **Custom tool** | A small JavaScript tool that runs in a sandbox on the server. |
| **Credential** | An encrypted secret (API key, bearer token, OAuth connection) that the server injects into upstream calls. Agents never see it. |

You add MCP servers and custom tools in two places:

- **On a machine**: available to agents on that machine in every project.
- **On a project**: available only while an agent works on that project, on top of what the machine has.

Something added to a machine can't also be added to one of its projects, because the project already has it. If you
add a server to a machine, it is removed from that machine's projects. The project page lists what it gets from its
machine and links to that machine.

## Running the server

Upgrading from Rust v0.14.0? The Docker image [migrates the existing volume automatically](#importing-a-rust-installation).

The server ships as a Docker image. Bun runs the web UI, API, MCP gateway, and custom tool workers in one
container. Install the separate `mcp-manager-bridge` executable on developer machines that run local stdio tools.
Agents that use only the HTTP endpoint need no local installation.

### Docker Compose

Build the image from this checkout, then generate a key once for a **new installation**.

```sh
docker build -t mcp-manager:local .
docker run --rm mcp-manager:local key:generate
```

Save the output as `APP_KEY` in `.env` and set `APP_URL` to the URL users and agents will visit. Keep the key
safe because it encrypts credentials. For an existing installation, reuse the original key.

```sh
docker compose up -d
docker compose run --rm mcp-manager user:create you@example.com "Your Name"
```

The account command prompts for a password. For automation, pass an existing environment variable with
`docker compose run --rm -e MCPM_PASSWORD mcp-manager user:create you@example.com "Your Name"`.
The same command works against a running instance because Compose shares the `mcp_manager_storage` volume.
SQLite and staged uploads live there. The server creates and migrates its database on startup.

Published images are at `ghcr.io/daniel100097/mcp-manager`. To use one, replace `mcp-manager:local` in the Compose
file and key generation command with your chosen image tag and skip the local build.

### Signing in

People sign in with a password for accounts created with `user:create`, or through single sign-on.
For single sign-on, configure at least one provider: `GOOGLE_*`, `GITHUB_*`, `MICROSOFT_*`, or a generic `OIDC_*`
provider (see `.env.example`), and register `<APP_URL>/auth/<google|github|microsoft|oidc>/callback` as its redirect
URL. Better Auth manages password sign-in and signed browser sessions. The app uses `openid-client` to handle
the provider redirects and validate responses. A new identity needs a verified email to create an account or
match an existing verified account. Registration and email domain settings still apply to new accounts.

For generic OpenID Connect, set `OIDC_ISSUER_URL` to the exact issuer, including any trailing slash, and set
`OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`. The app discovers the endpoints and signing keys. To bypass discovery,
set all four endpoint overrides, including `OIDC_JWKS_URL` for the provider's public signing keys. The provider
must return a signed ID token and a matching UserInfo subject.

### Importing a Rust installation

**Docker automatically imports v0.14.0 on first startup.** Stop the Rust service, back up its storage volume
and original `APP_KEY`, and keep the previous image available for rollback. Use the same Compose project name,
`mcp_manager_storage` volume, `APP_KEY`, public URL, and SSO settings. Set `COMPOSE_PROJECT_NAME` to the old
project name if the new checkout is in another directory.

```sh
# Stop the old service before starting the new one. Keep its volume.
docker compose stop mcp-manager
# From the Bun checkout, with the original project name and environment
docker compose up -d --build
docker compose logs mcp-manager
```

The server reads `/app/storage/app/database.sqlite` and creates `/app/storage/database.sqlite`. It includes
committed SQLite WAL records and keeps the original database intact. The import runs before the server accepts
requests. A completion record is committed with the imported rows, so restarts keep later changes. If the Bun
database already contains data, automatic import leaves it alone. A failed conversion rolls back every imported
record and stops startup. Correct the error and restart to retry.

To preview the counts before starting the new image, run `docker compose build` and then
`docker compose run --rm mcp-manager import:rust --dry-run`. The dry run converts the data in memory.
The import never runs tools or contacts providers. Only use a trusted source database.

**With a separate snapshot**, use the manual import command before starting the service. It requires an empty
Bun installation. Create a consistent backup with SQLite because copying only a live database file can omit
recent writes. Mount the backup directory read-only and grant the container user (UID 10001) read access.

```sh
mkdir -p rust-backup
sqlite3 /path/to/rust/storage/app/database.sqlite ".backup 'rust-backup/rust.sqlite'"
docker compose run --rm -v "$PWD/rust-backup:/import:ro" mcp-manager import:rust /import/rust.sqlite --dry-run
docker compose run --rm -v "$PWD/rust-backup:/import:ro" mcp-manager import:rust /import/rust.sqlite
docker compose up -d
```

**Changing encryption keys** is optional. If the Bun `APP_KEY` differs, set `RUST_APP_KEY` to the original
key for the first start. If Rust previously rotated keys, set `RUST_APP_PREVIOUS_KEYS` to the comma-separated
list of older keys. Compose also recognizes the old `APP_PREVIOUS_KEYS` setting. Keep keys out of command
arguments. Laravel AES-CBC and AES-GCM payloads are authenticated and re-encrypted with the Bun key. Remove
the old key variables from the service environment after successful migration and retain them with the backup.

The import keeps users and password hashes, linked SSO identities, machines, projects, token restrictions and
revocations, credentials, OAuth tokens, server settings and shares, synced tools, custom tools and their
credential bindings, assignments, and activity history. For older project layouts the importer picks a machine
using bound tokens, then recent activity, then the owner's first machine, creating one if needed. When
several machines have active tokens locked to the same project, each gets a copy with its own token bindings
and project assignments. Projects inherit machine assignments. Disabled and redundant project assignments are omitted. If your source still has
per-agent filters or tool overrides, apply Rust migrations to a backup copy first.

The v0.14.0 bridge continues to work with the migrated gateway. After startup, sign in again and check your
machines, projects and a representative tool call. Reconnect
any OAuth provider that lacks refresh metadata or rejects the old grant. Sessions, pending authorization flows,
temporary uploads, caches and queued jobs stay behind. Pending remote syncs resume on startup. To roll back, stop Bun
and restart the previous Rust release with its original database and key. Later Bun writes are separate.

### Upgrading an existing Bun installation

Run `docker compose exec -T mcp-manager bun main.js backup` to take a live SQLite snapshot. Keep the matching
`APP_KEY` separately. Automatic pre-migration snapshots also protect the last three upgrades. See
[Operations](docs/operations.md) for rollback, account recovery and disabling or deleting accounts.

Start the new container with the original database path and key. Restart existing bridges to populate the new
per-machine tool lists, and reload browser tabs before using the tool tester. Existing tokens keep their locks.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `APP_KEY` | none, required | Encrypts stored secrets. Generate with `docker run --rm mcp-manager:local key:generate`. |
| `APP_URL` | `http://localhost:8000` | The address browsers and agents reach the instance under. |
| `SERVER_HOST`, `SERVER_PORT` | `0.0.0.0`, `8000` | Where the server listens. |
| `DATABASE_PATH` | `storage/database.sqlite` | The SQLite database. |
| `STORAGE_DIR` | `storage` | Directory for staged uploads. |
| `ALLOW_REGISTRATION` | `true` | Set to `false` to stop single sign-on from creating new accounts. |
| `ALLOWED_REGISTRATION_DOMAINS` | empty | Comma-separated email domains allowed to sign up. |
| `ALLOW_PRIVATE_UPSTREAM_URLS` | `false` | Allow MCP servers on private or LAN addresses (homelab). |
| `AUDIT_LOG_RETENTION_DAYS` | `90` | Days to keep activity, from 1 to 36500. |
| `TOOL_SYNC_INTERVAL_HOURS` | `24` | Refresh assigned remote servers after this many hours. Zero disables recurring refresh. |
| `TRUSTED_PROXY_HOPS` | `0` | Number of reverse proxies in front, so client IPs are recorded correctly. |
| `MCP_REQUIRE_2026` | `false` | Only accept agents that speak the 2026-07-28 MCP protocol version. |

Settings are checked at start. An invalid value stops the server with a message that names the variable. Switches
accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`; `APP_URL` must be an HTTP or HTTPS origin without a path, query, credentials or fragment. An empty
value counts as unset.

## Getting started

1. **Add a machine** under *Machines*, then issue a **token** for it. Tokens are masked; click **Show** or **Copy** to
   see one. Set an expiry, bind it to an agent or project, or rotate it with an optional grace period.
2. **Add MCP servers** under *MCP Servers → Add MCP server*. For a server that needs a key, paste the secret straight
   into the form. It is stored as an encrypted credential with the server, and you can pick a stored credential
   instead. OAuth servers are connected from the server page after adding.
3. **Add servers to the machine** (all projects there) on the machine page, or to a single **project** on the project
   page. Server names link to their pages. The *MCP Servers* list and each server's page link back to every machine
   and project the server is available on. The page includes projects that get it from their machine.
   Both pages mark servers and custom tools that are disabled, need a sign-in or failed their last sync, also before
   you add them. **Enable** switches a disabled one back on for every machine and project.
4. **Connect an agent**: click *Connect agent* on the machine or project page for ready-made snippets.

### Connecting agents

Agents can connect two ways:

- **Directly over HTTP**: point the agent at `https://<your-host>/mcp?agent=<name>&project=<key>` with the header
  `Authorization: Bearer <machine token>`. The agent must be named (`?agent=`, an `X-MCP-Agent` header, or a token
  locked to an agent). The project key is looked up **on the token's machine**.
- **Through the bridge** (needed for local stdio servers): put the `mcp-manager-bridge` binary on the machine's `PATH` and
  register it as a stdio MCP server:

  ```sh
  claude mcp add mcpm -e MCP_MANAGER_URL=https://mcp.example.com -e MCP_MANAGER_TOKEN=mcpm_mt_... \
    -- mcp-manager-bridge --agent claude-code
  ```

  Without `--project`, the bridge uses the name of the git repository it starts in, the same for all of the
  repository's worktrees. `mcp-manager-bridge --help` lists all options.

[Download](https://github.com/daniel100097/mcp-manager/releases/latest) `mcp-manager-bridge-<version>-<os>-<arch>.tar.gz` for Linux or macOS (x64 or arm64), or the
Windows x64 ZIP from the releases page. Unpack the executable into a directory on your `PATH`. To build
locally, run `bun install && bun run build:bridge` and copy `dist/mcp-manager-bridge`.

Existing agent configs that use `mcp-manager bridge --agent …` can switch to `mcp-manager-bridge --agent …`.
The bridge also accepts the old leading `bridge` argument if you install it under the old executable name.

The bridge runs without a database or `APP_KEY` and ignores `.env` files. When connecting to a local stdio
server, the SDK starts a short-lived process for protocol discovery before starting the session. Local server
commands should tolerate this extra startup.

If a project key is unknown on a machine, the project is created there on first use. You can switch this off per
machine with *Auto-discover project keys*. You can also create projects yourself under *Projects*; pick the machine
they belong to.

The bridge strips inherited `MCP_MANAGER_*` variables before launching local servers. Other environment
variables and the server's own explicit settings are passed through. Use `--version` to identify a binary and
`--check --agent codex` to check a connection. The check starts assigned local servers. Updated bridges check
for tool changes every 30 seconds and when temporary access ends, and notify connected agents. Older gateways work
without periodic checks.

### Controlling what agents see

Under **MCP Servers → Agent access**, add a short instruction for assigned agents. Enable prompts and
resources separately for trusted servers. Reconnect agents to negotiate new capabilities. Enable review to
hold changed definitions on remote, linked and supervised local servers. Compare the old and new metadata
before approving. Each machine has its own local definitions. Disable a tool while investigating its behavior.

Tools a server no longer lists are marked **Removed upstream** and keep their switch in case they return. Delete them
one by one or all at once on the server's page. A deleted tool that returns counts as new.

**Activity** supports paging, date ranges, method, token and failure filters, and CSV and NDJSON downloads.
Failed remote tools can log a sanitized error excerpt. Avoid including private information in error messages.

### Temporary access

Give agents a powerful server only while they need it. On a machine or project page, pick a time under **Add for…**
in place of **Add**. The server or custom tool is removed again when the time is up. A badge counts down. Click it to
restart the limit from now or lift it. **Remove** ends access early.

Access ends on time in connected sessions too. The gateway denies every call from that moment, and lets one already
running finish. The bridge stops local servers at the same time, which also ends their running calls, and tells the
agent that the tools are gone. That includes local-only servers, whose calls never reach the gateway.

This needs version 0.18.0 or later of both the server and the bridge. Older bridges notice up to 30 seconds late, and
until then tools of a local-only server still work. The same delay applies in every version when you remove a
local-only server by hand.

If **Settings → Agent management** is on, agents can add servers themselves, including one whose time is up. Keep it off
where the time limit has to hold.

## Rate limits and custom tool execution

The gateway and bridge share 120 requests per minute per machine token. Project auto-discovery allows 30 new
projects per hour per machine. Limits use `rate-limiter-flexible` in memory and reset on process restart.

Each custom tool runs in a fresh QuickJS sandbox in a separate Bun process inside the server container.
The server stops the process at the deadline, even when a native operation hangs. Tool runs and schema checks
share four slots per user and sixteen in total. Each run has a 1–30 second deadline, a configurable memory limit,
and a 128 KiB QuickJS stack. See the [custom tool reference](docs/custom-tools.md) for examples and all limits.

## Tool names

Agents see a server's tools under their own names, e.g. `get_issue`. Give a server a **tool name prefix** to name them
`<prefix>__<tool>`, e.g. `yt__get_issue`. Without a prefix, a name is only prefixed with the server's slug when two of
your servers have a tool of that name.

Custom tools work the same way. A custom tool is named after its slug, or `<prefix>__<slug>` if you give it a prefix
in its settings. A custom tool can't take a name an MCP tool already uses. Custom tools created before prefixes
existed keep their `custom__<slug>` names.

## Sharing MCP servers

On a server's page, choose how it is shared with all users of the instance:

| Mode | What others get |
| --- | --- |
| **Not shared** | Nothing. |
| **With my credentials** | They add the server as is, and their calls use your endpoint and credentials, which they never see. Tools you switch off are off for them too. If you stop sharing, their copy stops working. Remote servers only. |
| **As template** | They get your settings prefilled in *Add MCP server*: endpoint URL, auth mode, header names, or for local servers the command, arguments, and environment variable names. They add their own secret. Your credentials, header values, and environment values are never shared. |

Offers show up under *MCP Servers → Shared with you*, with **Add to my servers** or **Use template**. Your own shared
servers are listed under *Shared by you*. Those shared with your credentials show how many users added them.

## Letting agents manage the setup

Under *Settings*, you can switch on **agent management**. Agents then get `mcp_manager__*` tools: they can read the
setup, add servers (secrets they pass are stored as credentials and never returned), add servers to machines or
projects, and switch servers and tools on or off. A project is looked up on the agent's own machine unless `machine` is
given too.

## Development

mcp-manager is written in TypeScript and runs on [Bun](https://bun.com): tRPC and Drizzle (SQLite) on the server,
React and shadcn/ui in the web UI.

The gateway and bridge use the official [MCP server](https://www.npmjs.com/package/@modelcontextprotocol/server)
and [client](https://www.npmjs.com/package/@modelcontextprotocol/client) packages. They negotiate MCP 2026-07-28
through `server/discover` and support older clients through `initialize`. For older clients, the SDK wraps scalar
and array tool output in an object with a `result` field and provides a text fallback.

```sh
bun install
cp .env.example .env
bun src/server/main.ts key:generate        # put the output into .env as APP_KEY
bun src/server/main.ts user:create you@example.com "Your Name"
bun run dev                         # http://localhost:8000, reloads on changes
```

```sh
bun test                            # all tests; bun test tests/<file> for one
bunx tsc --noEmit                   # typecheck
bunx biome check .                  # lint and format; add --write to fix
bun run build:bridge                # native executable in dist/mcp-manager-bridge
bun run build:all                   # cross-compile the bridge for all five release targets
bun run build:server                # JavaScript and web assets used by the Docker image
MCPM_BRIDGE_BINARY=dist/mcp-manager-bridge MCPM_SERVER_ENTRY=dist/server/main.js bun test
docker build -t mcp-manager:local .
MCPM_BRIDGE_BINARY=dist/mcp-manager-bridge MCPM_TEST_IMAGE=mcp-manager:local bun test tests/docker.test.ts
```

After editing the Drizzle schema, run `bunx drizzle-kit generate --name <description>` and review the SQL under
`src/server/db/migrations`. Rebuild the server image to include the new journal and migration files.

See [Architecture](docs/ARCHITECTURE.md) for the Bun data model, wire contracts, security controls and limits.
[`AGENTS.md`](AGENTS.md) describes the layout of the code and its conventions.

## License

MIT, see [LICENSE](LICENSE).
