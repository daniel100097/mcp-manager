# How mcp-manager works

The Bun server hosts the React console, the MCP gateway and the bridge API. It stores account
data in a single SQLite database. A separate executable runs on each developer machine that needs
local stdio servers. The bridge needs a machine token and the public gateway URL. It has no database
access or application encryption key.

For service administration, see [Operations](operations.md). For JavaScript examples and the sandbox
API, see [Writing custom tools](custom-tools.md). The [Rust specification](history/rust-spec.md)
documents the earlier product. Its routes, job queue, schema and authentication model are historical.

## Identity and storage

[The schema](../src/server/db/schema.ts) is the source of truth. Drizzle uses camelCase names in
TypeScript and snake_case columns on disk. Dates are stored as Unix milliseconds. The server bundles
forward-only SQL migrations at build time and opens SQLite in WAL mode. Changes inside a Drizzle
transaction are synchronous. Network and QuickJS work happen outside those transactions.

| Records | What they control |
| --- | --- |
| Users, identities, sessions and verifications | One account can have a password and multiple provider identities. Browser sessions are handled by Better Auth. OAuth and SSO redirects use short-lived, single-use flow records. |
| Machines and projects | A project key is unique on its machine. A project inherits machine assignments and can add its own. |
| Machine tokens | Each token identifies one machine and can be locked to a project and an agent. The lookup uses a hash. The encrypted copy supports deliberate reveal by the owner. Revocation and rotation erase that copy. |
| MCP servers and credentials | Transports are `streamable_http` and `local_stdio`. A remote endpoint can use no authentication, bearer, a custom header, a query parameter or OAuth 2.1. Static secrets and OAuth tokens are encrypted. |
| Tools, local definitions and catalogs | The account owns each tool's name and switch. Each reporting machine owns its local definition. Catalogs hold remote prompt, resource and template metadata. |
| Custom tools, credential bindings and assignments | A tool has code, an input schema, resource limits and a host allowlist. Bindings give it named credential handles. Each assignment grants a server or a custom tool to a machine or project, for good or until an end time. |
| Staged uploads | Metadata and a ticket hash live in SQLite. The file lives under the storage directory. Uploads move from reserved to uploaded and then consumed or expired. |
| Activity | Each event belongs to a user. Historical names and IDs survive removal of their targets. Account deletion explicitly removes the user's events. |

Foreign keys include the owning user wherever a relationship must stay inside one account. API reads
and writes check ownership before acting. A foreign record looks missing. Sharing is a deliberate
exception. A linked server mirrors the enabled tools of a source shared with credentials. The gateway
checks that the source owner is active, still shares the server and still offers the tool on each call.
The recipient's session is isolated from other accounts even when credentials are shared. Templates
copy connection settings with credential references and header and environment values left out.
Treat endpoint URLs, command arguments and launch settings as visible configuration. Keep secrets
in credentials.

## From agent to tool

1. The [HTTP dispatcher](../src/server/http.ts) routes the web console's tRPC API, sign-in callbacks,
   uploads, bridge requests, health checks and the stateless Streamable HTTP endpoint. React Router
   handles console navigation.
2. [Gateway context](../src/server/gateway/context.ts) verifies the bearer token, owner, expiry,
   revocation and request limits. The token binding takes precedence over agent and project hints.
   Project auto-discovery is optional. A conflicting project lock blocks calls.
3. [Protocol handling](../src/server/gateway/protocol.ts) supports the older initialize handshake
   and the 2026-07-28 per-request envelope. It checks Host, Origin and media types and hands
   JSON-RPC to the MCP SDK. Discovery includes example names of effective tools and owner-written
   guidance. Third-party instructions are never automatically inserted into the agent prompt.
4. [Policy](../src/server/domain/policy.ts) resolves the union of applicable assignments. It excludes
   disabled and removed tools and checks local availability per machine. The gateway adds upload
   support only when an assigned tool uses it. Account management tools require separate opt-in.
   Temporary assignments stop applying at their end time. Every policy read checks it, so access never
   depends on the cleanup task that deletes ended assignments each minute. A project keeps its own
   assignment while that outlasts the one on its machine.
5. The gateway checks policy again for each call. Pausing an account or disabling a machine blocks
   execution. The web tester runs as the signed-in owner and cannot launch local commands.
6. Requests to remote servers use [pooled clients](../src/server/upstream/client.ts). Every connection
   resolves current credential settings. A timed-out call cancels its own request. A forgotten MCP
   session can be reopened once after a 404. Other failures do not trigger automatic call replay.

A server can publish prompts and resources independently. Both switches default to off. Remote sync
stores only advertised metadata. The [catalog handlers](../src/server/gateway/catalog.ts) resolve the
current assignment, refuse ambiguous resource routes and send reads only to the server advertising
the URI or a matching supported template. Prompt names are prefixed. Resource bodies and prompt
arguments stay out of activity summaries. Linked servers expose only shared tools. Reconnect after
enabling a capability that the agent did not negotiate at startup.

### Discovery and review

Remote discovery has four states, `pending`, `ok`, `auth_required` and `error`. New tools follow the
server's enable-all, read-only-hint or disable-all default. A tool the server stops listing keeps its
row and switch until it returns or the owner deletes it. Review mode holds changed definitions for
known tools on remote, linked and supervised local servers. Each machine has a separate baseline for
local tools, retained across failed launches. Local-only tools stay outside the gateway.
The last approved schema remains visible until the owner approves the exact revision shown.
A subsequent change invalidates stale approval. Turning off review accepts changes on the next sync.
**Review covers metadata.**
An upstream can change its implementation at any time. Disable a tool to stop calls.

The server checks for pending and overdue syncs shortly after startup, then hourly. It refreshes
assigned remote servers one at a time and skips disabled accounts, disabled servers, OAuth sign-ins,
linked copies and local commands. Linked copies follow updates to their source. Manual sync remains
available. A local server reports again when the bridge starts. After an upgrade, restart bridges to
populate their per-machine definitions.

## Bridge protocol

The bridge speaks stdio to the agent. Standard output carries MCP messages. Diagnostics go to
standard error. It sends its version in `X-MCP-Bridge`, a bearer machine token and optional
`X-MCP-Agent`, `X-MCP-Project` and `X-MCP-Project-Path` hints over HTTP.

| Endpoint | Purpose |
| --- | --- |
| `POST /mcp` | List and call remote tools and access published prompts and resources. A local tool carries the private routing marker `io.mcp-manager/local`, stripped before delivery to the agent. |
| `GET /bridge/servers` | Fetch assigned commands, arguments, working directories and environment. These can contain injected secrets. |
| `PUT /bridge/servers/{id}/tools` | Report a supervised server's current tool definitions or a startup error. |
| `POST /bridge/tool-calls` | Ask permission for a supervised local call, creating a pending activity entry when allowed. |
| `PATCH /bridge/tool-calls/{id}` | Report outcome, time and size for that token's pending call. Local result text stays local. |
| `GET /bridge/revision` | Check a keyed digest of the effective tools and launches without recording a tool listing. `access_ends_in_ms` says how long until temporary access ends next, or is null. |
| `GET /bridge/whoami` | Resolve the machine, agent and project for diagnostics. |

A local-only server publishes its tools directly through the bridge and skips tool reporting and
per-call authorization. Local prompt and resource requests run on the machine against opted-in
servers. The bridge checks assignments before catalog access. Local commands inherit the developer's
permissions. The bridge removes inherited `MCP_MANAGER_*` variables before adding the server's own
environment. Review commands before assigning them. Other inherited environment variables remain
available to children.

The bridge polls the revision every 30 seconds, after management calls and when temporary access
ends. It refreshes changed assignments and sends `notifications/tools/list_changed` to the connected
agent. Once an end time has passed, a call to a local-only tool first asks the gateway whether the
server is still assigned. The end time is relative, so the clocks of the machine and the server may
differ. The bridge also listens for changes reported by local children. A 404 on the first check
disables polling for older gateways. Direct HTTP clients use fresh request-time listings.

## Security and limits

Browser login uses an HTTP-only session cookie. Password attempts have separate account and network
limits. SSO callbacks check state, provider and the initiating browser before linking an identity.
The upstream OAuth callback is `/mcp-servers/oauth/callback`. Stored tokens and flow payloads use
authenticated encryption under `APP_KEY`. Concurrent refreshes of one expired grant share the result.

The [outbound policy](../src/server/upstream/ssrf.ts) checks DNS answers and redirects and connects
to a vetted address. The private network switch applies to upstream servers only. Custom tools use
a fresh QuickJS runtime in a Bun subprocess. The parent enforces the deadline, kills and reaps a
stuck process before returning its slot. Schema compilation and validation also run outside the server
event loop. A file parameter uses a short-lived upload ID. The agent reserves it through
`mcp_manager__create_upload`, then sends bytes with a separate ticket to `PUT /uploads/{id}`.

| Limit | Value |
| --- | --- |
| HTTP request / MCP JSON body | 64 MiB / 2 MiB |
| Machine token / project discovery | 120 requests per minute / 30 discoveries per machine per hour |
| Upstream operation | 1–60 seconds, 8 MiB across response pages, at most 100 listing pages |
| Custom tool | 1–30 seconds, 4–64 MiB QuickJS memory, 4 MiB result, depth 32 |
| Tool execution and schema validation | 4 simultaneous jobs per user, 16 per instance |
| Input schema | 64 KiB of compact JSON |
| Staged files | 50 MiB per file, 200 MiB per user, 2 GiB total, 10 pending per machine |
| Ticket window / upload lifetime | 5 minutes / 15 minutes |
| Activity summaries / console | 16 KiB per summary, 8 KiB console output |

The audit log records attribution, status, duration, bounded summaries and failure categories.
Remote tool failures can include up to 2 KiB of sanitized error text. Sensitive field names,
known credentials and recognizable token formats are masked. Redaction cannot recognize arbitrary
confidential text. Restrict access to the database, backups and exports.
