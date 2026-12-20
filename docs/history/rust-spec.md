# mcp-manager v2 — Original Rust design and product specification

> For the current Bun server, Docker deployment, bridge and migration instructions, see the [README](../README.md).

> **Status:** Final v3 (Independently reviewed by Claude Opus 5.5 `xhigh` & Claude Fable 5.2 `max` against installed crate sources)  
> **Stack:** Standard Laravel for Rust (`laravel-rust` 0.3, Axum 0.8 + Tokio, **SQLite** in WAL mode, database sessions/cache/queues) · Inertia v3 + React 19 + TypeScript + Tailwind CSS v4 (Vite Plus) · `rmcp` 3.x · `rquickjs` 0.15 (QuickJS-NG)  
> **Deployment Model:** Single-node self-hosted web platform (SQLite on local disk, local temporary upload staging, in-process `/mcp` rate limiter, Laravel ticks for background maintenance).

---

## 1. Product Vision & Paradigm Shift

### Background (v1 → v2)
`mcp-manager` v1 was a Go CLI that maintained a local JSON registry, wrote generated MCP configs to each agent's config file, and ran as a local `stdio` proxy per MCP server.

`mcp-manager` v2 replaces that local-proxy architecture with a **web-based MCP control plane and unified remote MCP gateway**:

1. **One Unified Remote MCP Endpoint:** Instead of configuring every upstream MCP server separately in every agent on every machine, each agent connects to a **single remote MCP gateway endpoint** (`POST /mcp`) hosted by `mcp-manager`.
2. **Machine-Token Device Auth + User-Scoped Project Keys:** Every developer machine holds one or more **Machine Tokens** (managed in the web UI). Each repository/workspace passes a **Project Key**:
   - **Auto-discovery on first use:** The first time an authenticated machine connects with an unknown Project Key, the project automatically appears in the web UI (initially inheriting machine-wide MCPs) so the user can configure project-specific MCPs and tool toggles.
   - **Manual pre-creation:** Users can also pre-create a Project and its Project Key in the web UI and connect later.
   - **Machine-scoped projects:** Every project belongs to exactly one machine (`UNIQUE(machine_id, project_key)`) and gets everything added to that machine, plus what is added to the project itself. The same repository on another machine is a separate project there.
3. **Centralized Upstream Auth Injection & Secret Isolation:** Upstream remote MCP servers (using **External Provider OAuth 2.1** or **static/custom MCP tokens**) are authenticated **exclusively on the server**. Agents never receive, store, or see real upstream credentials.
4. **Simple Scoping & Tool Control:** Users add upstream MCP servers and custom JS tools either **machine-wide** or **per project**, and switch individual tools on or off **on their MCP server**. There are no per-agent filters and no per-machine or per-project tool overrides.
5. **Custom JavaScript MCP Tools + Staged File Uploads:** Users can author lightweight custom MCP tools directly in the web UI using an embedded sandboxed JS runtime (`rquickjs`) to fill gaps in upstream providers (such as **uploading file attachments to YouTrack**). Credentials are injected by Rust into outbound HTTP headers **only** for explicitly allowlisted hosts—never exposed as plaintext strings inside JS—and binary uploads use a **zero-token Staged Upload URL** flow designed to upgrade transparently to local `file_path` arguments when the CLI wrapper is added later.
6. **Interactive Tool Tester in UI:** Users can test **any** upstream MCP tool or custom JS tool directly from the web UI with a parameter form (flat fields generated from `input_schema` + raw JSON toggle + file picker for upload parameters).
7. **Full Auditability & Dashboard Visualization:** Every agent and UI playground action is logged in `activity_logs` with secret redaction, timing, outcome, and snapshotted context—surfaced in a clean control-plane dashboard with a 3-column proportional Bézier flow chart ("Who did what"), grouped activity feed, quick-toggle cards, and one-click global **Pause**.
8. **Multi-Account & Web SSO:** Clean multi-account support from day one (registration + email verification + login + web SSO via OAuth/OIDC). Devices never need interactive SSO because they authenticate with Machine Tokens.

### Explicit Scope & Non-Goals (v1 of Rewrite)
- **In Scope:** Standard Laravel for Rust web app (SQLite + Inertia v3/React/Tailwind), unified remote MCP gateway (`rmcp` 3.x), upstream remote Streamable HTTP MCP client (`2025-03-26..=2026-07-28`), external OAuth 2.1 + custom token injection, custom JS MCP tools runtime with opaque secret injection & staged binary uploads, interactive UI tool tester, granular machine/project/agent/tool scoping, machine token management & connect snippets, audit logging, dashboard visualization, multi-account auth + web SSO.
- **Out of Scope (Deferred):**
  - The thin local CLI helper that writes agent config files and transparently converts local `file_path` parameters into staged `upload_id`s (wire & metadata contracts are defined here so the CLI plugs in cleanly later).
  - Legacy upstream HTTP+SSE (`2024-11-05`) MCP servers (deferred; v1 upstream client uses `rmcp` 3.x Streamable HTTP).
  - Cross-account sharing of credentials, custom tools, or local servers, and team-scoped sharing. (Sharing a remote MCP server with all users of the instance is supported, see §5.6.)
  - Local `stdio` MCP subprocesses on the remote server.
  - MCP Prompts & Resources proxying (v1 focuses on **Tools** — `tools/list` and `tools/call`).

---

## 2. High-Level Architecture

```mermaid
flowchart LR
    subgraph DevMachine["Developer Machine"]
        A1["Claude Code / Codex / Cursor / OpenCode / Antigravity"]
        FutureCLI["(Future thin CLI: writes configs & maps file_path -> upload_id)"]
    end

    subgraph Platform["mcp-manager Platform (Single-Node Laravel for Rust)"]
        WebUI["Inertia v3 + React + Tailwind Web UI\n(Session Auth + SSO + Tool Tester)"]
        McpGW["Unified MCP Gateway\nPOST /mcp (rmcp 3.x · Stateless Streamable HTTP)"]
        UploadEP["Staged Upload Endpoint\nPUT /uploads/{id} (50 MB Stream)"]
        Policy["Scope & Policy Resolver\n(Pause · Machine · Project · Agent · Tool)"]
        Audit["Activity Logger + Tick Flusher\n(Durable Calls + Debounced Last-Seen)"]
        UpstreamClient["Upstream MCP Client Pool\n(rmcp Streamable HTTP 2025–2026)"]
        JsRuntime["Sandboxed JS Tool Runtime\n(rquickjs · Opaque Secret Injection)"]
        Vault["Encrypted Credential Store\n(laravel::crypt AES-256)"]
        DB[(SQLite · WAL Mode\nData · Sessions · Cache · Queues)]
        Disk[(storage/app/uploads/\nEphemeral Staged Files)]
    end

    subgraph External["External Services"]
        Up1["Remote MCP Server A\n(OAuth 2.1)"]
        Up2["Remote MCP Server B\n(Bearer / Custom Header / Query Param)"]
        ExtAPI["External HTTPS APIs\n(e.g. YouTrack Attachments via Custom JS Tool)"]
    end

    A1 -- "HTTPS Streamable HTTP\nBearer Machine Token + Project Key + Agent" --> McpGW
    A1 -- "PUT binary stream (single-use Bearer ticket)" --> UploadEP
    UploadEP --> Disk
    McpGW --> Policy
    Policy --> DB
    McpGW --> Audit
    Audit --> DB
    McpGW --> UpstreamClient
    McpGW --> JsRuntime
    UpstreamClient --> Vault
    JsRuntime --> Vault
    JsRuntime --> Disk
    UpstreamClient -- "SSRF-guarded + Injected OAuth/Token" --> Up1
    UpstreamClient -- "SSRF-guarded + Injected Custom Token" --> Up2
    JsRuntime -- "SSRF-guarded ctx.fetch\n(Host-Scoped Secret Injection + Multipart Stream)" --> ExtAPI
    WebUI --> DB
    WebUI --> Vault
    WebUI --> UpstreamClient
    WebUI --> JsRuntime
```

### Runtime & Framework Stack (Standard Laravel for Rust App)
The application strictly follows standard **Laravel for Rust** conventions (`AGENTS.md` and the bundled `laravel-rust` 0.3 documentation):
- Keep models, their enums, `#[policy]` structs (using `Access::deny_as_not_found()` for tenant isolation), and `#[factory]` definitions together in `src/models/<domain>.rs`.
- Keep HTTP handlers thin and resource-oriented (`index`, `create`, `store`, `show`, `edit`, `update`, `destroy`) under `src/http/handlers/`, extracting sub-resource handler modules instead of custom verb methods.
- Place reusable multi-step domain operations in plain async functions under `src/actions/`.
- Use `#[laravel::input]` / `#[laravel::query]`, `laravel::now()`, `laravel::crypt::Encrypted<T>`, `laravel::auth::social`, `laravel::task::spawn_blocking`, Laravel **ticks** (`ticks.every(...).run_on_shutdown()`), and standard Inertia v3 + React + Tailwind v4 UI conventions.
- Configure `trust_proxies` in `src/app.rs` so `client_ip` reflects real client addresses behind reverse proxies.
- Remove the hard-coded `postgres` default in `src/config/database.rs` and replace `database-postgres`, `redis`, `sqs` in `Cargo.toml` with `database-sqlite`.

| Layer | Technology | Notes |
| --- | --- | --- |
| Web & API Framework | `laravel-rust` `0.3` (`features = ["database-sqlite"]`) | Run `laravel queue:work` alongside the web server for `SyncMcpToolsJob` and emails; use Laravel **ticks** for periodic cleanup (no external cron required) |
| UI (Default Laravel Rust UI) | Inertia v3 (`@inertiajs/react`) + React 19 + TypeScript + Tailwind CSS v4 + Vite Plus (`vp`) | Server-driven props via `inertia::render(...)`, `<Form>`, `<Link>`, `HandleInertiaRequests`, `resources/css/app.css` `@theme` |
| Database | **SQLite** (`database-sqlite` feature) | `DB_CONNECTION=sqlite`, `DATABASE_URL=sqlite://storage/app/database.sqlite?mode=rwc&journal_mode=wal&synchronous=normal&busy_timeout=5000&foreign_keys=on` |
| Sessions, Cache & Queue | Standard Laravel `database` drivers (SQLite) | `SESSION_DRIVER=database`, `SESSION_ENCRYPT=true`, `CACHE_STORE=database` (provides `cache_locks`), `QUEUE_CONNECTION=database`; `/mcp` rate limiting uses a lightweight in-memory limiter to avoid SQLite write amplification |
| Encryption | `laravel::crypt::Encrypted<T>` (AES-256-CBC + MAC via `APP_KEY` + `APP_PREVIOUS_KEYS`) | Encrypts upstream OAuth tokens, static MCP tokens, and custom tool secrets at rest; always paired with `#[serde(skip)]` |
| Downstream MCP Server | `rmcp` `3.x` (`server`, `transport-streamable-http-server`) | Stateless Streamable HTTP supporting `2026-07-28` as primary and `2025-03-26..=2026-07-28` via `StreamableHttpServerConfig::with_legacy_session_mode(false).with_json_response(true)`; called via `service.handle(req)` |
| Upstream MCP Client | `rmcp` `3.x` (`client`, `transport-streamable-http-client-reqwest`, `client-side-sse`, `auth`, `reqwest-tls-no-provider`) | Uses `reqwest-tls-no-provider` (NOT `reqwest`) so it shares Laravel's `ring` TLS provider without pulling in `aws-lc`; supports Streamable HTTP `2025-03-26..=2026-07-28` |
| JSON Schema Validation | `jsonschema` (`default-features = false`) | Disables `resolve-http` & `resolve-file` so user-authored schemas can never fetch remote/local `$ref`s |
| Custom Tool JS Runtime | `rquickjs` `0.15` (default features — **never** enable `rust-alloc` or `allocator` which make `set_memory_limit` a no-op) | Isolated per-invocation VM via `laravel::task::spawn_blocking`, strict heap/stack/interrupt limits, opaque host-scoped secret handles, & SSRF-protected streaming `ctx.fetch` |

---

## 3. Authentication, Multi-Account & SSO

### 3.1 Web Platform Authentication (Users)
- **Session Auth:** Uses Laravel for Rust's built-in session guard (`auth.session::<model::Users<User>>()`), `SESSION_ENCRYPT=true`, `#[laravel::auth::page(login)]`, registration (`/register`), email verification (`verification.md`), logout (`/logout`), and password reset (`/forgot-password`, `/reset-password`).
- **Self-Hosted Registration Guard:** Configurable via `ALLOW_REGISTRATION` (default `true` locally, toggleable to `false` for private self-hosted deployments) and optional `ALLOWED_REGISTRATION_DOMAINS` allowlist. **Applies identically to both password registration and SSO-created new accounts** so a public instance cannot be abused via SSO sign-up either.
- **SSO (Web Only):** Built on `laravel::auth::social`:
  - Built-in drivers: **Google**, **GitHub**, **Microsoft** (configured via env vars; unconfigured providers remain hidden in the UI). For Microsoft Entra work/school accounts, require the `xms_edov` verified-email claim per `social-login.md`.
  - Custom corporate OIDC SSO: A generic `OidcSso` implementation of `laravel::auth::social::Driver` configured via `OIDC_ISSUER_URL`, `OIDC_AUTHORIZE_URL`, `OIDC_TOKEN_URL`, `OIDC_USERINFO_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, and `OIDC_DISPLAY_NAME`. Profiles are fetched strictly via `tokens.user_info(...)` (never parsing unverified `id_token` claims), and the provider key is namespaced as `oidc:<issuer_url>` so `sub` values across different issuers can never collide.
  - **Multiple linked identities:** Stored in `user_identities(user_id, provider, provider_subject, provider_email)`. `users.password` is nullable (`Option<PasswordHash>`) for SSO-only accounts.
  - **Safe account linking (prevents pre-registration takeover):** Follow `laravel-rust`'s `social-login.md` rule: when auto-linking a trusted provider's `verified_email()` to an existing local user whose `email_verified_at` is `NULL`, **clear `user.password = None`** and set `email_verified_at = laravel::now()` so an attacker's pre-registered unverified password cannot survive.
  - **Linking while signed in & unlinking safeguard:** Authenticated users can link additional SSO providers via `GET /settings/identities/{provider}/redirect` + `GET /settings/identities/{provider}/callback`. `DELETE /settings/identities/{identity}` refuses to unlink the user's last remaining login method if `user.password.is_none()`.
- **Multi-Account Isolation (Defense in Depth):**
  - Every `#[policy]` returns `Access::deny_as_not_found()` on cross-tenant access so unauthorized IDs return `404 Not Found`.
  - Every user-owned parent table carries `UNIQUE(id, user_id)` and child references enforce **composite foreign keys** `(child_fk, user_id) -> parent(id, user_id)` directly in SQLite, preventing cross-tenant reference spoofing via request body IDs.

### 3.2 Device / Agent Authentication (Machine Tokens)
- **No SSO on devices.** Each Machine can have **multiple Machine Tokens** (e.g., `"Laptop - Claude Code"`, `"Laptop - Codex"`, `"CI runner"`).
- **Optional server-enforced scoping locks on a token:**
  - `bound_agent_slug` (nullable): pins the token to one agent identity.
  - `bound_project_id` (nullable): pins the token to a single project (preventing a restricted "CI runner" token from passing another `?project=<key>` to widen its toolset).
- **Token format:** `mcpm_mt_<32_random_base62_chars>` (≥ 190 bits of CSPRNG entropy).
- **Storage & Display:** `token_prefix` (first 12 chars), `token_hash` (SHA-256 hex digest, indexed `UNIQUE`, used for verification), and `secret` (`Encrypted<String>`, `#[serde(skip)]`) are persisted. On creation the plaintext token is returned via encrypted `inertia::flash` (with `SESSION_ENCRYPT=true`) and displayed on redirect with inline copyable Connect snippets. The token lists always show usable tokens in full: `GET /machine-token-secrets` (session auth, throttled, `Cache-Control: no-store`) returns the decrypted secrets of the user's non-revoked tokens keyed by token id, fetched by the page rather than sent as an Inertia page prop, which browsers keep in their history state. Revoking a token erases `secret`; tokens issued before `secret` existed can only be shown by their prefix.
- **Verification:** Indexed lookup on `token_hash`, rejecting revoked (`revoked_at IS NOT NULL`) or expired (`expires_at <= now`) tokens with `401 Unauthorized` + `WWW-Authenticate: Bearer`. `last_used_at` and `last_used_ip` are debounced in memory and flushed via a Laravel tick.

---

## 4. Data Model & SQLite Schema (Laravel Schema Builder)

All migrations use Laravel for Rust's real schema builder methods (`table.id()`, `table.timestamps()`, `table.foreign_id(...)`, `table.big_integer(...)`, `table.integer(...)`, `table.string(...)`, `table.text(...)`, `table.json(...)`, `table.boolean(...)`, `table.check(...)`, `table.unique([...])`, `table.index([...])`, and composite `table.foreign([...]).references(...)`).

> **SQLite `UNIQUE` with `NULL`s:** Because SQLite treats `NULL` values as distinct in `UNIQUE` constraints, standard `table.unique([...])` constraints enforce uniqueness cleanly on nullable scope/target pairs without raw SQL partial indexes.

SQLite runs with:
```ini
DB_CONNECTION=sqlite
DATABASE_URL=sqlite://storage/app/database.sqlite?mode=rwc&journal_mode=wal&synchronous=normal&busy_timeout=5000&foreign_keys=on
```

All primary keys are `u64` (`table.id()`). Sensitive fields use `table.text(...)` backed by `laravel::crypt::Encrypted<...>` and `#[serde(skip)]`.

### 4.1 Identity & Auth

#### `users`
| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` (`u64`) | |
| `name` | `string(255)` | |
| `email` | `string(255) UNIQUE` | Stored lowercase |
| `email_verified_at` | `timestamp NULL` | |
| `password` | `string(255) NULL` | `Option<PasswordHash>`, `#[serde(skip)]` |
| `remember_token` | `string(100) NULL` | `#[serde(skip)]` |
| `gateway_paused` | `boolean` | Default `false` — Dashboard one-click global Pause kill-switch (see §7) |
| `created_at`, `updated_at` | `timestamps` | |

#### `user_identities`
| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()`, indexed |
| `provider` | `string(255)` | `google`, `github`, `microsoft`, or `oidc:<issuer>` |
| `provider_subject` | `string(255)` | External `sub` / user ID |
| `provider_email` | `string(255) NULL` | |
| `created_at`, `updated_at` | `timestamps` | `UNIQUE(provider, provider_subject)` |

---

### 4.2 Machines, Tokens & Projects

#### `machines`
| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | `UNIQUE(id, user_id)` for tenant composite FKs |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()`, indexed |
| `name` | `string(120)` | e.g., `"MacBook Pro"`, `"Devbox EU"` |
| `slug` | `string(120)` | `UNIQUE(user_id, slug)` |
| `description` | `text NULL` | |
| `allow_project_auto_discovery` | `boolean` | Default `true` |
| `is_enabled` | `boolean` | Default `true` — Dashboard per-machine quick-toggle kill-switch (see §7) |
| `last_seen_at` | `timestamp NULL` | Debounced via tick flusher |
| `created_at`, `updated_at` | `timestamps` | |

#### `machine_tokens`
| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()`, indexed |
| `machine_id` | `foreign_id` | Composite FK `(machine_id, user_id) -> machines(id, user_id)` `cascade_on_delete()` |
| `name` | `string(120)` | Human label (e.g., `"Claude Code"`) |
| `token_prefix` | `string(20)` | First 12 chars for UI display |
| `token_hash` | `string(64) UNIQUE` | SHA-256 hex digest of raw bearer token |
| `secret` | `text NULL` | `Encrypted<String>` (`#[serde(skip)]`) copy of the raw token so its owner can show it again; `NULL` for revoked tokens and tokens issued before this column existed |
| `bound_agent_slug` | `string(64) NULL` | Optional: pins token to one agent identity (server-enforced) |
| `bound_project_id` | `foreign_id NULL` | Composite FK `(bound_project_id, user_id) -> projects(id, user_id)`; optional: locks token to one project, which must be on the token's machine, so caller cannot widen scope |
| `last_used_at` | `timestamp NULL` | Debounced via tick flusher |
| `last_used_ip` | `string(64) NULL` | |
| `expires_at` | `timestamp NULL` | Optional expiration |
| `revoked_at` | `timestamp NULL` | Soft revoke |
| `created_at`, `updated_at` | `timestamps` | |

#### `projects`
Every project belongs to one **machine** (`machine_id`) and inherits everything added to that machine. A project key is looked up on the connecting machine only, so the same repository on a second machine is a second project.

| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | `UNIQUE(id, user_id)` for composite FKs |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()`, indexed |
| `machine_id` | `foreign_id` | Composite FK `(machine_id, user_id) -> machines(id, user_id)` `cascade_on_delete()`, indexed. Required. |
| `project_key` | `string(128)` | Always lowercased (`^[a-z0-9._-]{1,128}$`), `UNIQUE(machine_id, project_key)` |
| `name` | `string(160)` | Defaults to `project_key` when auto-discovered; editable in UI |
| `path_hint` | `string(512) NULL` | Optional informational path (populated manually or via `X-MCP-Project-Path`) |
| `auto_discovered` | `boolean` | `true` if created on first MCP connection, `false` if manually created |
| `first_seen_at` | `timestamp NULL` | |
| `last_seen_at` | `timestamp NULL` | Debounced via tick flusher |
| `created_at`, `updated_at` | `timestamps` | |

> **Auto-discovery guardrails:** Enforces per-user auto-discovered project cap (default max 500 per user) + per-machine rate limit + `machine.allow_project_auto_discovery` toggle. When auto-discovery is disabled on the connecting machine or the cap is reached, requests with an unknown `project_key` gracefully fall back to the machine-wide policy (no error, logged with `project_key_ignored` metadata). Unbound project keys are a **context selector**, not a security boundary; use `machine_tokens.bound_project_id` when hard project restriction is required.

---

### 4.3 Credentials Vault, Upstream MCP Servers & Tools

#### `credentials`
Central encrypted credential vault per user — usable by upstream `mcp_servers` and **custom JS tools** (via host-scoped opaque secret injection).

| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | `UNIQUE(id, user_id)` for composite FKs |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()`, indexed |
| `name` | `string(120)` | e.g., `"YouTrack Token"`, `"Linear OAuth"` |
| `slug` | `string(120)` | `UNIQUE(user_id, slug)` |
| `kind` | `string(32)` | `static_secret` \| `oauth2` |
| `allowed_hosts` | `json` | Lowercase host allowlist (e.g., `["tickets.example.com"]`, optional explicit `:port`, no wildcards). **Required non-empty** before binding to any custom JS tool; Rust injects the secret into `ctx.fetch` **only** for matching HTTPS hosts. |
| `secret_payload` | `text` | `Encrypted<CredentialPayload>` (`#[serde(skip)]`) — JSON containing `{ value }` or `rmcp` `StoredCredentials` (access/refresh token + scope) |
| `oauth_status` | `string(32) NULL` | `disconnected` \| `connected` \| `expired` \| `error` |
| `oauth_expires_at` | `timestamp NULL` | Single source of truth for OAuth access token expiry |
| `last_refreshed_at` | `timestamp NULL` | |
| `created_at`, `updated_at` | `timestamps` | |

> **Deletion rule:** Because SQLite composite FKs with `NOT NULL user_id` cannot `SET NULL`, `DELETE /credentials/{credential}` explicitly checks references in `mcp_servers` and `custom_tool_credentials` and refuses with a validation error listing the referencing servers/tools. Deleting an `mcp_server` with a dedicated 1:1 `oauth2` credential deletes that credential together inside a transaction.

#### `mcp_servers`
Represents an upstream remote MCP server added by a user.

| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | `UNIQUE(id, user_id)` for composite FKs |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()`, indexed |
| `name` | `string(120)` | Display name, e.g. `"YouTrack"`, `"Linear"` |
| `slug` | `string(24)` | Immutable after creation; `^[a-z][a-z0-9_]{0,23}$` (no `__`; `custom` and `mcp_manager` reserved after normalization); `UNIQUE(user_id, slug)`. Identifies the server; only used in tool names as a fallback (§5.3). |
| `tool_prefix` | `string(24)` | Optional name put in front of the server's tools (`<prefix>__<tool>`), same format as `slug`, unique among the user's servers. Empty (default) means no prefix. |
| `endpoint_url` | `string(1024)` | Upstream HTTPS URL |
| `transport_mode` | `string(32)` | `streamable_http` (default) \| `local_stdio` (runs on developer machines through `mcp-manager-bridge`, see §5.5) |
| `detected_protocol_version` | `string(32) NULL` | e.g., `2026-07-28`, `2025-11-25`, `2025-06-18`, `2025-03-26` |
| `auth_mode` | `string(32)` | `none` \| `bearer_token` \| `custom_header` \| `query_param` \| `oauth2` |
| `credential_id` | `foreign_id NULL` | Composite FK `(credential_id, user_id) -> credentials(id, user_id)`; for `oauth2`, strictly 1:1 per server (audience-bound tokens are never shared across servers) |
| `auth_injection_config` | `json` | Structured fields without trailing whitespace (safe under Laravel's global `TrimStrings` / `ConvertEmptyStringsToNull`): `{ "header_name": "X-API-Key", "scheme": "Bearer" \| null, "query_param": "api_key", "extra_headers": { ... } }` (when `scheme` is set, Rust joins with one space: `"{scheme} {secret}"`) |
| `oauth_config` | `json NULL` | Discovery & client registration metadata (`authorization_endpoint`, `token_endpoint`, `registration_endpoint`, `client_id`, `scopes`, `resource`, `use_client_metadata_doc`) |
| `oauth_client_secret` | `text NULL` | `Encrypted<String>` (`#[serde(skip)]`) for confidential DCR / pre-registered OAuth apps |
| `share_mode` | `string(16)` | How the owner offers this server to every other user of the instance: `off` (default), `with_credentials` (others link to it and call it with the owner's credentials; never for `local_stdio` or linked servers), or `template` (others copy its settings and bring their own credentials), see §5.6 |
| `linked_server_id` | `foreign_id NULL -> mcp_servers(id)` | `cascade_on_delete()`. Set on a *linked server*: another user's shared server whose endpoint and credentials serve it. `UNIQUE(user_id, linked_server_id)`; linked servers have an empty `endpoint_url`, `auth_mode = none`, and no credential. |
| `local_config` | `json NULL` | Only for `local_stdio`: `{ "command": "npx", "args": ["-y", "@acme/notes-mcp"], "env": { "NAME": "value" }, "cwd": "/path" \| null, "secret_env": "NOTES_API_KEY" \| null }`. `secret_env` receives the static secret of `credential_id`. Optional `"local_only": true` keeps the server's tools and calls on the machine (§5.5). `endpoint_url` is empty and `auth_mode` is `none` for local servers. |
| `is_enabled` | `boolean` | Global server kill-switch (default `true`) |
| `default_new_tools_mode` | `string(24)` | Controls newly synced tools: `enable_all` (default) \| `read_only_hint_only` (UI convenience—note `readOnlyHint` is upstream-reported and untrusted) \| `disable_all` |
| `sync_status` | `string(32)` | `pending` \| `ok` \| `auth_required` \| `error` |
| `last_synced_at` | `timestamp NULL` | |
| `last_sync_error` | `text NULL` | Always sanitized with `reqwest::Error::without_url()` |
| `timeout_ms` | `integer` | Per-call upstream timeout (default `30000`, max `60000`) |
| `created_at`, `updated_at` | `timestamps` | |

#### `mcp_tools`
Cached tool definitions discovered from each `mcp_server`.

| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | `UNIQUE(id, user_id)` for composite FKs |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()` |
| `mcp_server_id` | `foreign_id` | Composite FK `(mcp_server_id, user_id) -> mcp_servers(id, user_id)` `cascade_on_delete()` |
| `upstream_name` | `string(255)` | Exact tool name on upstream server; `UNIQUE(mcp_server_id, upstream_name)` |
| `exposed_name` | `string(40)` | Unique gateway name (`UNIQUE(user_id, exposed_name)`), charset `^[a-z0-9_]{1,40}$` so even with agent prefixes (e.g., `mcp__mcpm__`) total length stays ≤ 64 chars for LLM APIs. Recomputed for all of a user's tools whenever their set of tools changes (§5.3). |
| `raw_definition` | `json` | Full upstream MCP `Tool` JSON (`description`, `inputSchema`, `title`, `outputSchema`, `icons`, `annotations`, `_meta`) — single source of truth, passed through faithfully |
| `is_enabled` | `boolean` | Whether the tool is offered at all, wherever its server is added. The only per-tool switch. |
| `is_removed_upstream` | `boolean` | Marks tools absent on last sync without losing the user's switch |
| `last_seen_at` | `timestamp` | |
| `created_at`, `updated_at` | `timestamps` | |

---

### 4.4 Custom JavaScript MCP Tools & Staged Uploads

#### `custom_tools`
| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | `UNIQUE(id, user_id)` for composite FKs |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()`, indexed |
| `name` | `string(120)` | Display name |
| `slug` | `string(32)` | Immutable after creation; `^[a-z][a-z0-9_]{0,31}$` (no `__`); `UNIQUE(user_id, slug)` |
| `tool_prefix` | `string(24)` | Optional, normalized like a server prefix (`mcp_manager` reserved, `custom` allowed). Default empty; tools created before prefixes existed keep `custom`. |
| `exposed_name` | `string(40)` | `<tool_prefix>__<slug>`, or `<slug>` without a prefix. `UNIQUE(user_id, exposed_name)`, and never the name of one of the user's MCP tools (refused on save; MCP tools are named around custom tools). |
| `description` | `text` | Shown to agents |
| `input_schema` | `json` | Stored from raw JSON string input (bypassing `TrimStrings`/`ConvertEmptyStringsToNull`); validated on save to reject any non-local `$ref` (must start with `#/`). Upload parameters marked `"x-mcp-upload": true` internally. |
| `code` | `text` | JS ES module source (`export default async function (args, ctx) { ... }`) |
| `allowed_hosts` | `json` | Lowercase host allowlist for `ctx.fetch` (required non-empty whenever credentials are bound) |
| `timeout_ms` | `integer` | End-to-end deadline enforced inside worker including fetches (default `15000`, max `30000`) |
| `memory_limit_mb` | `integer` | QuickJS heap cap (default `16`, max `64`) |
| `is_enabled` | `boolean` | Global kill-switch (default `true`) |
| `created_at`, `updated_at` | `timestamps` | |

#### `custom_tool_credentials`
Explicit allowlist binding specific `credentials` to a `custom_tool`.

| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()` |
| `custom_tool_id` | `foreign_id` | Composite FK `(custom_tool_id, user_id) -> custom_tools(id, user_id)` `cascade_on_delete()` |
| `credential_id` | `foreign_id` | Composite FK `(credential_id, user_id) -> credentials(id, user_id)` `cascade_on_delete()` |
| `alias` | `string(64)` | Name passed to `ctx.secret("<alias>")`; `UNIQUE(custom_tool_id, alias)` |
| `created_at`, `updated_at` | `timestamps` | |

#### `staged_uploads`
Short-lived binary uploads staged by agents (or by the Web UI Tool Tester) for zero-token file transfers into custom MCP tools.

| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | |
| `public_id` | `string(40) UNIQUE` | Opaque ID (`upl_<random>`) |
| `ticket_hash` | `string(64) NULL UNIQUE` | SHA-256 of the single-use `Authorization: Bearer <ticket>` secret for `PUT /uploads/{public_id}` (`NULL` for Web UI Tool Tester uploads) |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()`, indexed |
| `machine_id` | `foreign_id NULL` | Composite FK `(machine_id, user_id) -> machines(id, user_id)` `cascade_on_delete()`; `NULL` for Web UI uploads |
| `filename` | `string(255)` | Original filename (sanitized) |
| `mime_type` | `string(120)` | Declared/detected MIME type |
| `reserved_size_bytes` | `big_integer` | Declared `size_bytes` if supplied, otherwise full 50 MB cap — enforced against per-user (200 MB) and global (2 GB) active upload quotas |
| `actual_size_bytes` | `big_integer NULL` | Exact received bytes |
| `storage_path` | `string(512) NULL` | Relative path under `storage/app/uploads/` |
| `sha256` | `string(64) NULL` | File digest recorded in audit logs |
| `status` | `string(24)` | `pending` \| `uploading` \| `uploaded` \| `consumed` \| `expired` |
| `upload_expires_at` | `timestamp` | Deadline to start/complete `PUT` (5 min from creation) |
| `expires_at` | `timestamp` | Total retention deadline for consumption & cleanup (15 min from creation) |
| `created_at`, `updated_at` | `timestamps` | |

---

### 4.5 Scoping

#### `mcp_assignments`
Attaches an `McpServer` or `CustomTool` to **either** a Machine (`machine_id IS NOT NULL`, machine-wide) **or** a Project (`project_id IS NOT NULL`, project-scoped across any machine).

| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()`, indexed |
| `mcp_server_id` | `foreign_id NULL` | Composite FK `(mcp_server_id, user_id) -> mcp_servers(id, user_id)` `cascade_on_delete()` |
| `custom_tool_id` | `foreign_id NULL` | Composite FK `(custom_tool_id, user_id) -> custom_tools(id, user_id)` `cascade_on_delete()` |
| `machine_id` | `foreign_id NULL` | Composite FK `(machine_id, user_id) -> machines(id, user_id)` `cascade_on_delete()` |
| `project_id` | `foreign_id NULL` | Composite FK `(project_id, user_id) -> projects(id, user_id)` `cascade_on_delete()` |
| `created_at`, `updated_at` | `timestamps` | `CHECK((mcp_server_id IS NULL) != (custom_tool_id IS NULL))` + `CHECK((machine_id IS NULL) != (project_id IS NULL))` + 4 standard `table.unique(...)` constraints: `(machine_id, mcp_server_id)`, `(machine_id, custom_tool_id)`, `(project_id, mcp_server_id)`, `(project_id, custom_tool_id)`. A target is never added both to a machine and to one of its projects: adding it to the machine removes it from the machine's projects, and adding it to a project whose machine has it is refused. |

--- | --- | --- |
| `id` | `id` | |
| `user_id` | `foreign_id -> users(id)` | `cascade_on_delete()`, indexed |
| `machine_id` | `foreign_id NULL` | Composite FK `(machine_id, user_id) -> machines(id, user_id)` `cascade_on_delete()` |
| `project_id` | `foreign_id NULL` | Composite FK `(project_id, user_id) -> projects(id, user_id)` `cascade_on_delete()` |
| `mcp_tool_id` | `foreign_id` | Composite FK `(mcp_tool_id, user_id) -> mcp_tools(id, user_id)` `cascade_on_delete()` |
| `is_enabled` | `boolean` | `false` disables this tool in this scope; `true` enables it |
| `created_at`, `updated_at` | `timestamps` | `CHECK((machine_id IS NULL) != (project_id IS NULL))` + `table.unique(["machine_id", "mcp_tool_id"])` + `table.unique(["project_id", "mcp_tool_id"])` |

---

### 4.6 Audit / Activity Logs

#### `activity_logs`
Intentionally has **no foreign key constraints** (keeping indexed IDs + snapshotted names) so deleting a machine, project, or MCP server never locks/rewrites the audit table and never erases historical audit context.

| Column | Laravel Schema Type | Notes |
| --- | --- | --- |
| `id` | `id` | |
| `user_id` | `big_integer` | Indexed `(user_id, created_at, id)` |
| `source` | `string(24)` | `mcp_gateway` \| `web_playground` \| `staged_upload` \| `local_bridge` |
| `machine_id` | `big_integer NULL` | |
| `machine_name` | `string(120) NULL` | Snapshot at call time |
| `machine_token_id` | `big_integer NULL` | |
| `project_id` | `big_integer NULL` | |
| `project_key` | `string(128) NULL` | Snapshot at call time |
| `agent_slug` | `string(64) NULL` | Normalized agent slug (e.g., `claude-code`, `web-playground`, `unknown`) |
| `agent_raw` | `string(255) NULL` | Raw header / `User-Agent` |
| `mcp_method` | `string(64)` | `server/discover`, `initialize`, `tools/list`, `tools/call`, `upload_put` |
| `target_kind` | `string(16) NULL` | `mcp_server` \| `custom_tool` \| `gateway` |
| `mcp_server_id` | `big_integer NULL` | |
| `server_slug` | `string(32) NULL` | Snapshot at call time |
| `custom_tool_id` | `big_integer NULL` | |
| `tool_name` | `string(255) NULL` | Exposed gateway tool name |
| `status` | `string(24)` | `ok` \| `denied` \| `error` \| `timeout` \| `auth_error` |
| `request_summary` | `json NULL` | Redacted arguments (max 16 KB; large strings > 4 KB summarized as `"[omitted: N bytes]"`) |
| `response_summary` | `json NULL` | Redacted error/metadata summary + response byte size |
| `console_output` | `text NULL` | Captured `console.*` for custom JS tools (redacted, max 8 KB) |
| `duration_ms` | `integer` | End-to-end latency |
| `client_ip` | `string(64) NULL` | |
| `created_at` | `timestamp` | Pruned in 1,000-row chunks via a daily Laravel tick (`AUDIT_LOG_RETENTION_DAYS`, default `90`) |

---

## 5. Unified Remote MCP Gateway (`rmcp` 3.x)

### 5.1 Downstream Protocol & Laravel Context Propagation
- **Endpoint:** `POST /mcp` (mounted via `routing.routes(routes::mcp::routes)` — stateless, no web session/CSRF middleware, custom `MachineTokenMiddleware`, in-memory rate limiter, `Timeout::after(90.seconds())` strictly above max tool timeouts so Laravel's 503 never races a clean MCP timeout error).
- **Protocol Compatibility (Stateless Streamable HTTP):**
  - Primary target is **MCP `2026-07-28`**, while also supporting **`2025-03-26..=2026-07-28`** completely statelessly via `StreamableHttpServerConfig::default().with_legacy_session_mode(false).with_json_response(true)`. Optional `MCP_REQUIRE_2026=true` restricts to `2026-07-28` only.
  - Configure `rmcp` `allowed_hosts` from `APP_URL`'s host (overriding loopback-only default) and call `.enforce_origin_validation()` to reject browser origins (CSRF / DNS-rebinding defense).
  - Because stateless mode has no persistent server-push SSE stream (`notifications/tools/list_changed`), agents pick up UI policy changes on their next `tools/list` call or reconnect.
- **Laravel Context Propagation into `rmcp` (CRITICAL — Verified in Phase 3 Pre-Spike):**
  - `rmcp` spawns every `ServerHandler` method on a raw `tokio::spawn` task, which does **not** inherit Laravel's Tokio task-local `Context` (calling DB, `crypt`, `cache`, or `config` without it panics!).
  - **Wiring:**
    1. `MachineTokenMiddleware` authenticates the token, resolves/auto-discovers the project, resolves `agent_slug`, checks uncached `user.gateway_paused` / `machine.is_enabled`, and attaches `GatewayContext` to request extensions.
    2. The route handler accepts `axum::extract::Request` and calls `service.handle(req).await` directly (no `tower`/`oneshot` wrapper needed).
    3. The `rmcp` service factory captures `let ctx = laravel::context::Context::current();` (running inside the request task) and stores it on the `GatewayServerHandler`.
    4. Every `ServerHandler` method (`list_tools`, `call_tool`, etc.) wraps its body in `self.laravel_ctx.scope(async move { ... }).await` and reads `GatewayContext` from `RequestContext.extensions` (via `http::request::Parts`).
    5. The Phase 3 spike explicitly verifies this under `#[laravel::test]` to confirm transaction/fixture visibility!

### 5.2 Request Context Identification (Machine, Project, Agent)
1. **Machine Token (Required):** `Authorization: Bearer mcpm_mt_...` → resolves `(user_id, machine_id, machine_token_id, bound_agent_slug, bound_project_id, user_gateway_paused, machine_is_enabled)`. Invalid/revoked/expired → `401 Unauthorized` + `WWW-Authenticate: Bearer`.
2. **Project Key (Optional):**
   - If `machine_token.bound_project_id` is set, **always use that project** (rejecting conflicting caller-supplied project keys with `denied` on `tools/call`).
   - Otherwise read `X-MCP-Project` header or `?project=<key>` query param, normalized to lowercase (`^[a-z0-9._-]{1,128}$`). Optional `X-MCP-Project-Path` updates `path_hint`. Auto-discovered atomically via `insert_or_ignore` when enabled and below cap; otherwise falls back to machine-wide policy.
3. **Agent Identity:**
   - Resolved in middleware without consuming the request body:
     1. `machine_token.bound_agent_slug` (server-enforced when set).
     2. `X-MCP-Agent` header.
     3. `?agent=<slug>` query parameter (always included in Connect snippets!).
     4. `User-Agent` of a known agent (Claude Code, Codex, Cursor, OpenCode, Antigravity, T3 Code).
   - **A name is required.** A request whose agent cannot be named by any of these is rejected with `400` and an explanation before it resolves a project or reaches the gateway, so no activity is ever attributed to an unknown agent. `mcp-manager-bridge` refuses to start without `--agent`/`MCP_MANAGER_AGENT` for the same reason.
   - *Security note:* Unbound agent headers/params are client-reported and only used to attribute activity; they are not a security boundary. Users needing strict per-project isolation create a dedicated Machine Token with `bound_project_id`.

### 5.3 Tool Namespacing & Routing
- Every `mcp_tool` and `custom_tool` stores a user-unique `exposed_name` (≤ 40 chars, `^[a-z0-9_]{1,40}$`).
- **The prefix is the server's choice.** A server has an optional `tool_prefix`, set when adding it or on its page (`PUT /mcp-servers/{mcp_server}/tool-prefix`). With one, its tools are exposed as `<prefix>__<tool>`, e.g. `pw__browser_navigate`. Without one (the default) a tool keeps its sanitized upstream name (non-alphanumeric chars collapsed to `_`, trimmed), e.g. `signoz_aggregate_traces`. Only when several unprefixed tools of the user share a name do those get their server's slug in front. Sanitized names never contain `__`, so plain names, prefixed names, and the built-in `mcp_manager__*` tools cannot collide. Custom tools take part as names already in use: an MCP tool is never given a custom tool's name, and a custom tool can not take an MCP tool's. Reserved prefixes (checked after normalization): `custom`, `mcp_manager`.
- **Fitting 40 chars:** a prefixed name that is too long gives up prefix before tool name: the prefix is cut back to whole words (at least 4 chars, never to a reserved prefix). If the tool name itself does not fit, it is cut behind a prefix of at most 12 chars and gets `_<6-char-sha256-of-prefix-and-upstream-name>` to stay unique; the same suffix resolves any remaining collision.
- **Names follow the current setup** (`actions::mcp_servers::refresh_tool_names`): after every tool sync, bridge tool report, shared-tool refresh, prefix change, and server deletion, all of the user's MCP tool names are recomputed and changed ones renamed in one transaction; the tool's switch stays with it. The bridge applies the same rules to local-only tools, treating the names the remote lists as taken.
- `tools/call` routes strictly by exact `(user_id, exposed_name)` lookup, re-evaluates policy on every call, and forwards the original `upstream_name` to the upstream server.
- In `tools/list`, custom tool schemas strip the internal `"x-mcp-upload"` property from `inputSchema` (strict MCP/JSON-Schema compatibility) and carry upload field names in `_meta["io.mcp-manager/uploadFields"]`.

### 5.4 Upstream Remote MCP Client & OAuth 2.1 Injection
- **Hardened SSRF-Guarded HTTP Client:**
  - **Pre-request IP-literal check:** Before EVERY outbound request (because `hyper-util` skips custom DNS resolvers for IP-literal hosts like `https://10.0.0.5/` or `https://[::1]/`!), parse the URL host, enforce `https` scheme, and reject any IP literal matching the non-global blocklist.
  - **Connect-time DNS check:** Pass `SafeDnsResolver` via `ClientBuilder::dns_resolver(...)` so resolved hostnames are checked at connect time (preventing DNS rebinding).
  - **No automatic redirects & no ambient proxy:** Configure `.https_only(true)`, `.no_proxy()`, and **`redirect::Policy::none()`** (because `reqwest` cannot strip custom headers like `X-API-Key` or 307/308 bodies on cross-host redirects!). Follow redirects manually only if explicitly needed, re-validating IP/DNS/host allowlist and stripping sensitive headers on every hop.
  - **Full blocked IP ranges:** `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`, `::/128`, `::1/128`, `::ffff:0:0/96` (unmapped IPv4 checked), `64:ff9b::/96`, `2002::/16`, `fc00::/7`, `fe80::/10`, `ff00::/8`.
  - Optional self-hosted env override `ALLOW_PRIVATE_UPSTREAM_URLS=true` (for LAN/homelab upstream MCPs only; never enabled for custom JS `ctx.fetch`).
  - **Error sanitization:** Always call `err.without_url()` on `reqwest::Error` before storing in `last_sync_error`, `activity_logs`, or returning to agents (prevents `query_param` secret leakage!).
- **Upstream Streamable HTTP Transport & Session Pool:**
  - Uses `rmcp` `StreamableHttpClientTransport::with_client(safe_client, ...)` (supports `2025-03-26..=2026-07-28`, including SSE-framed responses via `client-side-sse`).
  - Stateful upstream sessions are pooled per `(mcp_server_id, effective_config_hash)` — where `effective_config_hash` covers `endpoint_url`, `auth_mode`, `auth_injection_config`, `timeout_ms`, and `credential_updated_at`. Entries are evicted immediately on server/credential update and after 10 minutes idle; `404` session expiry re-initializes automatically.
  - Advertise **no client capabilities** upstream (no sampling, elicitation, or roots), and propagate downstream disconnect cancellation.
- **Auth Injection & Native `rmcp` OAuth 2.1 Management:**
  - `none`, `bearer_token`, `custom_header`, `query_param`, `oauth2`.
  - For `oauth2`, leverage **`rmcp`'s built-in `AuthorizationManager`, `CredentialStore`, and `StateStore`**:
    - Construct with `AuthorizationManager::new` (or `new_allowing_private_addresses` when `ALLOW_PRIVATE_UPSTREAM_URLS=true`) so `rmcp`'s built-in no-redirect token policy and address filter remain active!
    - Implement `CredentialStore` backed by encrypted `credentials` rows, taking a Laravel database cache lock (`cache::lock("oauth_refresh:{id}", ...)`) inside `acquire_refresh_guard`. Never hold a SQLite write transaction across the HTTP refresh call, and save rotated tokens directly (no fragile `WHERE updated_at = ?` that could discard a rotated refresh token!).
    - Call `manager.get_access_token().await` inside the request task (with Laravel context active).
  - **External OAuth 2.1 Web Connect Flow:**
    - Single callback URL `GET /mcp-servers/oauth/callback`; store `state -> mcp_server_id` in the encrypted web session (since `rmcp` generates `state`).
    - Public Client ID Metadata Document served at `GET /.well-known/mcp-client-metadata.json` and advertised via `with_client_metadata_url` when `APP_URL` is public HTTPS; falls back to Dynamic Client Registration with `application_type = "web"` + PKCE (`S256`) + RFC 8707 `resource`.
    - Dispatches `SyncMcpToolsJob` upon callback completion.

### 5.5 Local Bridge (`mcp-manager-bridge`)
Some MCP servers only exist on a developer machine (a stdio command with access to local files or apps). They are registered in the web UI like any other MCP server, with `transport_mode = local_stdio`, and get the same assignments, tool switches, kill switches, and activity log. Only execution happens on the machine.

- **Standalone bridge.** The server runs in Docker. A developer machine runs `mcp-manager-bridge` without a database, `.env`, or `APP_KEY`. It requires `--url`/`MCP_MANAGER_URL`, `--token`/`MCP_MANAGER_TOKEN`, and `--agent`/`MCP_MANAGER_AGENT`. The project can be supplied with `--project`/`MCP_MANAGER_PROJECT`.
- **Project from the repository:** unless `--project` is given, the bridge takes the project from the git repository it is started in: the key is the repository directory's name and `X-MCP-Project-Path` its main working tree. A linked worktree (`.git` file → `gitdir` → `commondir`) resolves to the repository it was added from, so worktrees never appear as projects of their own; a submodule is its own repository, and outside a repository there is no project. Whether an unknown key becomes a project is still the machine's auto-discovery setting.
- **Agent side:** the agent launches the bridge as a stdio MCP server (Connect page → "Local bridge" snippets). The bridge identifies itself to the remote with the machine token plus `X-MCP-Bridge`, `X-MCP-Agent`, `X-MCP-Project`, and `X-MCP-Project-Path`, so the remote resolves the same `GatewayContext` as for direct `/mcp` clients.
- **Startup and `tools/list`:** the bridge loads `GET /bridge/servers` (the enabled local servers assigned to this machine or project, including environment and the injected credential secret), starts each command as a child process, and reports its tools with `PUT /bridge/servers/{mcp_server}/tools` (stored as regular `mcp_tools`; a failed start is reported as the server's sync error). It then returns the remote's policy-filtered `tools/list`. Every `tools/list` repeats this reconciliation, so a changed definition restarts its child and a removed one stops it.
- **Local tools are bridge-only:** `POST /mcp` lists tools of local servers only for requests carrying `X-MCP-Bridge`, marked with `_meta["io.mcp-manager/local"] = { server_id, upstream_name }` (stripped by the bridge before the agent sees them). A direct `tools/call` for a local tool is denied with a hint to connect through the bridge, and the web Tool Tester refuses local tools.
- **`tools/call`:** remote tools are forwarded to `POST /mcp` unchanged. For a local tool the bridge calls `POST /bridge/tool-calls` first: the remote applies kill switches and `authorize_tool_call`, logs a denial or opens an `activity_logs` row (`source = local_bridge`, redacted arguments) and returns `{ allowed, call_id, server_id, upstream_name, timeout_ms }`. The bridge runs the tool on its child process and closes the row with `PATCH /bridge/tool-calls/{call_id}` (`status`, `duration_ms`, `response_bytes`). A row whose bridge never reports back stays an `error` saying so. Tool results never leave the machine.
- **Local-only servers:** with `local_config.local_only` the remote still defines how the server is launched and where (assignments, enable switch, pause), but learns nothing else. The bridge neither reports the server's tools or start failures nor asks about or reports its calls; `PUT /bridge/servers/{mcp_server}/tools` rejects such a server, and switching a server to local-only deletes the `mcp_tools` it reported before. The bridge names the tools itself (`<server_slug>__<tool>`, kept clear of the remote's names) and appends them to `tools/list`. There are no per-tool toggles and no activity log for these servers. Because no call is authorized remotely, the bridge re-reads `GET /bridge/servers` before a local-only call when its last look is older than 30 seconds, so disabling, unassigning, or pausing stops the server shortly after.
- **Trust model:** enforcement for local tools is cooperative, because the bridge and the local server both run under the developer's account. Commands and environment are defined on the remote and run without a local confirmation step, so anyone who controls the web account can run commands on machines that run the bridge. Credential secrets attached to a local server are delivered to machine tokens of assigned machines.

### 5.6 Shared MCP Servers
An owner chooses how a server is offered to every other user of the instance (`PUT /mcp-servers/{mcp_server}/share` with `mode`): not at all, **with credentials**, or **as a template**. Only the owner can edit it, delete it, or manage its credentials.

- **As a template** (remote or local servers): others see it under "Shared with you" and open `/mcp-servers/create?template={id}`, which prefills the Add server form with its settings — name, slug, tool prefix, endpoint URL, auth mode, header and query parameter names, extra header *names*, local command, arguments, working directory and environment variable *names*. Credentials, extra header values, and environment values are never copied. The result is an ordinary server of the other user's own, with their own secret, and no link to the template.

The rest of this section describes sharing **with credentials** (remote servers only):

- **Linked servers keep tenant isolation intact:** another user adds a shared server with `POST /mcp-servers/{mcp_server}/links`. This creates a server row in *their* account (`linked_server_id` → the shared server) with its own slug and its own copies of the offered tools, so their assignments and tool switches all reference rows they own. No composite foreign key is loosened, and exposed tool names stay unique per user.
- **What other users see:** shared servers they have not added appear under "Shared with you" with name, owner, endpoint host, and tool count. A linked server shows the owner's name and endpoint host only (never the full URL, auth mode, or credential), and accepts no changes besides its enable switch and removal.
- **Execution:** `authorize_tool_call` and the Tool Tester resolve a linked server to its shared source (`policy::connection_server`) and call upstream through the owner's server and credentials. Activity is logged for the calling user only.
- **The owner's switches apply to everyone:** a linked server works only while its source is shared and enabled, and a tool only while the owner has it enabled and it still exists upstream; this is checked on every `tools/list` and `tools/call`. Linked tool copies are refreshed when the owner syncs, toggles a tool, or changes sharing, and on the linked server's "Refresh tools". After the owner stops sharing, linked servers remain in other accounts but are unavailable until the server is shared again. Deleting the shared server deletes its linked servers.

### 5.7 Agent Management Tools (`mcp_manager__*`)
An account owner can let agents change the mcp-manager setup itself. `users.agent_management_enabled` (default `false`; `POST`/`DELETE /settings/agent-management`, a switch on the account settings page) is a single account-wide switch. While it is on, `tools/list` on the gateway additionally offers the built-in tools below to every agent using one of the owner's machine tokens; while it is off they are not listed and calling one is denied. Calls are logged like other gateway tools (`target_kind = gateway`), with secret arguments redacted, and are blocked by the pause and machine kill switches.

| Tool | Effect |
| --- | --- |
| `mcp_manager__get_setup` | Machines, projects, MCP servers with their tools, custom tools, where each is added, and the *names* of stored credentials. For a remote server only the endpoint host is returned. |
| `mcp_manager__set_server_enabled`, `mcp_manager__set_tool_enabled` | The server and tool switches. |
| `mcp_manager__assign`, `mcp_manager__unassign` | Add or remove a server or custom tool on a machine (`machine`), or on a project (`project`, looked up on the agent's machine, or on `machine` when both are given). Adding to a machine takes it off the machine's projects; adding to a project whose machine has it is refused. |
| `mcp_manager__create_remote_server` | Register a remote server (`none`, `bearer_token`, `custom_header`, `query_param`; SSRF-validated like the web form). A given secret becomes a new credential. OAuth servers are connected in the web UI. |
| `mcp_manager__create_local_server` | Register a local stdio server and add it to the calling machine, optionally with a secret injected as an environment variable and `local_only`. |
| `mcp_manager__set_credential` | Store a static secret, or replace the secret of the credential with that name. |
| `mcp_manager__sync_server` | Fetch a server's current tool list. |

**What agents can not do, by construction:**
- **Read a secret.** No tool returns one, and none lets an existing credential be attached to a new or changed endpoint: a server's URL, auth settings, and command are immutable through these tools, and secrets can only be supplied together with the server that uses them. A local server that injects a stored credential can not be assigned through these tools, because the bridge would deliver that secret to the agent's machine.
- **Run commands on other machines.** A local server can only be added to the machine the calling token belongs to, never to another machine or to a project.
- **Destroy.** Nothing is deleted; servers and tools are switched off or unassigned instead.
- **Leave their account.** Everything is looked up by slug within the token owner's account.

---

## 6. Custom JavaScript MCP Tools & Staged File Uploads

Designed around real provider gaps such as **uploading file attachments to YouTrack** without giving the agent a raw YouTrack token or falling back to `curl` with local env vars.

### 6.1 Staged File Uploads (Zero-Token Binary Transfer + Future CLI `file_path` Upgrade)
1. **Schema Convention & Wire Metadata:**
   - In the DB & UI editor, upload parameters in `custom_tools.input_schema` are marked `"x-mcp-upload": true`.
   - On the wire in `tools/list`, `"x-mcp-upload"` is stripped from `inputSchema` (keeping pure standard JSON Schema) and listed in `_meta["io.mcp-manager/uploadFields"]`.
   - **v1 Remote Gateway:** Exposes built-in `mcp_manager__create_upload({ filename, mime_type?, size_bytes? })` iff the resolved effective toolset contains at least one tool with an upload field.
   - **Web UI Tool Tester:** Renders a native file picker for any field marked `"x-mcp-upload": true`.
   - **Future CLI Wrapper:** Reads `_meta["io.mcp-manager/uploadFields"]`, accepts a local `file_path` from the agent, streams the file to the staging endpoint with the Machine Token, and passes `upload_id` transparently—zero server or JS-tool changes.
2. **Two-Step Upload Flow (v1):**
   - Agent calls `mcp_manager__create_upload({ filename: "screenshot.png", mime_type: "image/png", size_bytes: 245120 })`.
   - Gateway reserves `reserved_size_bytes` (`size_bytes` if provided, else full 50 MB cap) against per-machine pending count (max 10), per-user active bytes (max 200 MB), and global active bytes (max 2 GB), creates `staged_uploads` (`upload_expires_at = now + 5m`, `expires_at = now + 15m`), and returns:
     - `upload_id`: `"upl_..."`
     - `upload_url`: `"https://<host>/uploads/upl_..."`
     - `upload_ticket`: `"mcpm_ut_..."` (sent via `Authorization: Bearer` header, never in the URL path)
     - `curl_command`: `curl -sfS -H "Authorization: Bearer <ticket>" -T <LOCAL_FILE> "https://<host>/uploads/upl_..."`
     - `note`: Actionable hint if the agent's shell sandbox blocks outbound network (e.g., Codex requiring user approval).
   - `PUT /uploads/{public_id}` uses `LimitBody::none()`, `Timeout::after(5.minutes())`, and a raw Axum `Body` stream extractor:
     - Atomically claims the ticket: `UPDATE staged_uploads SET status = 'uploading' WHERE public_id = ? AND ticket_hash = ? AND status = 'pending' AND upload_expires_at > ?`.
     - Streams bytes to a temp file while enforcing the 50 MB cap and computing SHA-256. If streaming fails or exceeds 50 MB, deletes the temp file and resets `status = 'pending'` (allowing retry until `upload_expires_at`). On success, atomically renames to `storage/app/uploads/<public_id>` and sets `status = 'uploaded'`.
   - When the agent invokes the custom tool, **Rust resolves & validates the `staged_uploads` row (scoped to `user_id`, `status = 'uploaded'`, `expires_at > now`) BEFORE starting the QuickJS VM**, then streams the file straight from disk into `reqwest::multipart::Form`. Marks `status = 'consumed'` and deletes the file only on upstream 2xx (preserving it for retries on 5xx until `expires_at`). A Laravel tick every 5 minutes deletes expired DB rows **and** any orphaned files in `storage/app/uploads/` older than 20 minutes by file mtime.

### 6.2 Canonical Custom JS Tool Example (YouTrack Attachment Upload)

```js
// Input schema: { issue_id: string, upload_id: string (x-mcp-upload: true) }
// Bound credential: YOUTRACK_TOKEN (allowed_hosts: ["tickets.example.com"])
export default async function (args, ctx) {
  const res = await ctx.fetch(
    `https://tickets.example.com/api/issues/${encodeURIComponent(args.issue_id)}/attachments?fields=id,name,size,url`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.secret("YOUTRACK_TOKEN")}`,
        Accept: "application/json",
      },
      multipart: [
        {
          name: "upload",
          uploadId: args.upload_id, // Streamed from disk in Rust (zero JS heap copy)
        },
      ],
    }
  );

  if (!res.ok) {
    throw new Error(`YouTrack returned ${res.status}: ${await res.text()}`);
  }

  return await res.json();
}
```

### 6.3 Sandbox Security & Opaque Secret Handles (`rquickjs` 0.15)
- **Opaque Secret Handles (No Plaintext Secrets in JS!):**
  - `ctx.secret(alias)` returns a per-invocation opaque sentinel handle (`__MCPM_SECRET_0_<random_hex>__`), **never** plaintext.
  - `ctx.basicAuth(username, secretHandle)` returns an opaque Basic-auth handle so Basic auth works without JS ever needing to base64-encode a plaintext secret.
  - Bound credentials **must** have non-empty `allowed_hosts` (exact parsed lowercase hostname, optional `:port`, HTTPS-only, no wildcards), and any custom tool with bound credentials must also declare non-empty `allowed_hosts`.
  - Bound credentials must be `static_secret` credentials with non-empty `allowed_hosts` (OAuth 2.1 credentials remain scoped per upstream MCP server) and are resolved **in Rust inside the request task before starting the QuickJS VM**.
  - Inside Rust's `ctx.fetch(url, init)`:
    - **Headers only:** Rust **rejects** any call if a secret sentinel appears anywhere in the URL, query string, request body, or multipart text fields.
    - **Forbidden headers:** Rejects JS-supplied `Host`, `Content-Length`, and `Transfer-Encoding`.
    - **Strict host match:** Substitutes real secrets into request headers **only** when the destination URL's parsed lowercase host matches that credential's `allowed_hosts` (and with `redirect::Policy::none()`, credentials can never be redirected cross-host!).
  - **Defense-in-Depth Leak Guard:** Serialized tool return values and `console.*` output are additionally scrubbed for any resolved secret plaintext (in case an upstream API echoes a token back).
- **Strict Isolation & Deadline Enforcement:**
  - Runs via **`laravel::task::spawn_blocking`** (preserving Laravel context!) with **both** a per-user concurrency permit (max 4) and a global concurrency permit (max 16) **moved into the closure** so permits are only released when the worker actually exits.
  - **Single internal deadline (`Instant::now() + timeout_ms`):** QuickJS interrupt handler aborts JS execution when `Instant::now() >= deadline`, and every `ctx.fetch` runs under `tokio::time::timeout(deadline - now)` so a hung fetch cannot outlive the timeout or leak the worker thread!
  - Default `rquickjs` allocator only (**no** `rust-alloc` / `allocator` Cargo features!) so `set_memory_limit` (`memory_limit_mb`, default `16 MB`, max `64 MB`) and `set_max_stack_size(512 KB)` are strictly enforced.
  - No `fs`, no `process`, no `env`, no `setTimeout`, no dynamic imports. Max 10 `ctx.fetch` calls per invocation; 4 MB response body cap enforced **while streaming chunks**.
  - Arguments validated before JS runs via `jsonschema` (`default-features = false`).

---

## 7. Policy, Kill Switches & Effective Tool Resolution Engine

Given `(user_id, machine_id, project_id: Option<u64>)`, the resolver evaluates:

1. **Kill Switches (Checked Uncached on Every `/mcp` & Upload Request):**
   - If `user.gateway_paused == true` OR `machine.is_enabled == false`:
     - `initialize`, `server/discover`, and `tools/list` **continue to succeed** (preventing clients from re-triggering OAuth flows or caching an empty tool list until reconnect).
     - `tools/call`, `mcp_manager__create_upload`, and `PUT /uploads/{public_id}` are **immediately rejected** with a clear MCP tool error (`"Gateway is currently paused"` / `"This machine is disabled in mcp-manager"`) and logged with `status = 'denied'`.
2. **Global Target Kill-Switch:** If `mcp_server.is_enabled == false` (or `custom_tool.is_enabled == false`), it is never available anywhere.
3. **Scope Resolution (Machine + Project):** the target is available iff it is added to the connecting machine (`machine_id = req.machine_id`) or to the current project (`project_id = req.project_id`, a project on that machine). A project always has everything its machine has; there is no per-project off switch.
4. **Per-Tool Switch (for `mcp_server` targets):** a tool is offered iff `mcp_tool.is_enabled == true` and `mcp_tool.is_removed_upstream == false`. The switch lives on the server and applies wherever the server is added.
5. **Shared Servers:** tools of a linked server additionally require that its owner still offers the server and the tool (§5.6).
6. **Conditional Built-in Upload Tool:** Include `mcp_manager__create_upload` iff at least one effective tool has an `"x-mcp-upload": true` field.
7. **Enforcement:** `tools/list` returns only effective tools; `tools/call` re-evaluates all rules before executing and logs denied attempts synchronously.

---

## 8. Audit & Activity Logging (SQLite-Friendly & Test-Safe)

- **Durable Direct Writes for Activity Logs (v1):** Each `tools/call`, `upload_put`, and `tools/list` writes its `activity_logs` row directly using a single-statement `INSERT` (wrapped in `db::transaction_with_attempts` only if needed). In SQLite WAL mode on a single node, single inserts take < 1 ms, guarantee 100% crash durability (including denials), and work natively inside `#[laravel::test]` transactions with zero detached-task context issues.
- **Debounced `last_used_at` / `last_seen_at` via Laravel Ticks:** High-frequency timestamp updates (`machine_tokens.last_used_at`, `machines.last_seen_at`, `projects.last_seen_at`) are buffered in a singleton `HashMap` and flushed every 30 seconds via a registered Laravel tick (`ticks.every(30.seconds()).name("flush-last-seen").run_on_shutdown()`), testable cleanly with `app.tick("flush-last-seen")`.
- **Zero Secret Leakage & Payload Hygiene:** Injected headers/query params and secret values are never logged; `reqwest::Error::without_url()` strips query-param secrets; sensitive JSON keys are redacted; strings > 4 KB are summarized as `"[omitted: N bytes]"`.
- **Background Maintenance via Laravel Ticks (No External Cron Needed):**
  - Every 5 minutes: purge expired `staged_uploads` rows and orphaned files in `storage/app/uploads/` older than 20 minutes.
  - Every 24 hours: prune `activity_logs` older than `AUDIT_LOG_RETENTION_DAYS` (default `90`) in 1,000-row chunks.

---

## 9. Web Platform Routes, Resource Handlers & Default Laravel Rust UI

All UI pages use **Laravel for Rust's default UI stack**: Inertia v3 (`inertia::render`), React 19, TypeScript, Tailwind CSS v4 (`resources/css/app.css`), Vite Plus, persistent `AppLayout.tsx`, `<Form>`, `<Link>`, and `usePage().flash`.

### 9.1 Visual Design System & Dashboard Layout

The UI follows a calm, high-clarity light control-plane aesthetic:
- **Canvas & Surfaces:** `#f7f7f8` neutral canvas (`bg-[#f7f7f8]`), crisp `rounded-2xl bg-white` cards with whisper-thin hairline borders/shadows (`shadow-[0_0_0_1px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.04),0_4px_12px_rgb(0_0_0/0.04)]`), high-contrast ink typography (`text-zinc-950` titles, `text-zinc-500` labels, `text-zinc-400` timestamps), dark ink primary buttons (`bg-zinc-950 text-white`), and crisp blue active toggle switches (`bg-blue-600`).
- **Persistent Left Sidebar (`AppLayout.tsx`):**
  - Clean light sidebar on `#f7f7f8` with a hairline right divider (`border-black/[0.06]`), compact brand mark + account summary header (e.g., `"mcp-manager"` / `"2 machines · 6 MCPs"`).
  - Active nav link rendered as an elevated white pill (`bg-white shadow-xs rounded-xl font-medium text-zinc-950`).
  - **Primary nav:** `Home` (Dashboard), `Machines`, `Projects`, `Activity`, `Tokens`.
  - **Secondary section (`What agents use`):** `MCP Servers`, `Custom Tools`, `Credentials`.
- **Dashboard (`Dashboard.tsx`) Structure:**
  - **Header bar:** Greeting (`"Good evening, <first_name>"`) on the left + a quick **`Pause`** / **`Resume`** safety button on the top right (`POST /gateway/pause`, `DELETE /gateway/pause` toggling `users.gateway_paused`).
  - **Hero Card — `"Who did what"` Flow Visualization (`<ActivityFlowChart />`):**
    - Built natively in **React + inline SVG** (zero heavy charting dependencies, crisp at any DPR, interactive hover & click).
    - Top-right segmented controls:
      - Time window: `24 hours` | `7 days`
      - Grouping pivot: `By agent` | `By machine` | `By project`
    - **3-column proportional cubic Bézier flow diagram** computed from a single aggregated `GROUP BY` query over `activity_logs`:
      1. **Left root node:** Elevated rounded card with total action count (`73 actions`).
      2. **Middle column (Agents / Machines / Projects):** Rounded pill nodes with icon, label, and count (`Claude Code · 63`, `Codex · 10`).
      3. **Right column (MCP Servers & Custom Tools):** Provider icon, server/tool label, and count (`YouTrack · 38`, `Linear · 14`, `Custom Tools · 11`), collapsing overflow rows beyond the top 3 per branch into an expandable `N more` leaf.
      4. **Curved Bézier ribbons:** Smooth `<path>` curves linking Left → Middle → Right with **stroke width proportional to action volume** (`1.5px–18px`) and soft translucent branch palette colors (warm coral, slate blue, sage, amber). Hovering highlights the connected path; clicking filters `/activity`.
  - **Lower 2-Column Asymmetric Grid (`lg:grid-cols-[2fr_1fr]`):**
    - **Left — `"Recent activity"` card:** `"See all"` link to `/activity`; entries grouped by day in the **browser's local timezone** (`Today`, `Yesterday`, formatted date), showing muted timestamp (`10:15 PM`), agent icon, readable action summary (e.g., `Codex called youtrack__get_issue on acme-api`, collapsing consecutive identical calls with a right-aligned `4 times` badge), and inline muted error/denial detail with a red `Failed` or `Denied` status label.
    - **Right — Stacked quick-manage cards:**
      - **`Machines` card** (`Manage` link): list of machines with icon, name, instant enable/disable toggle switch (`machines.is_enabled`) + full-width soft `+ Add machine` button.
      - **`MCP Servers` card** (`Manage` link): list of connected upstream MCP servers & custom tools with icon, name, quick enable/disable toggle switch + `+ Add MCP server` button.

### 9.2 Web Routes & Handlers (`src/routes/web.rs`)

| Area | Routes | Handler Module | Inertia Pages (`resources/js/pages/`) |
| --- | --- | --- | --- |
| **Auth & SSO** | `GET/POST /login`, `GET/POST /register`, `POST /logout`, email verification, password reset, `GET /auth/{provider}/redirect`, `GET /auth/{provider}/callback` | `auth/login`, `auth/register`, `auth/verification`, `auth/social`, `auth/passwords` | `Auth/Login`, `Auth/Register`, `Auth/VerifyEmail`, `Auth/ForgotPassword`, `Auth/ResetPassword` |
| **Dashboard & Pause** | `GET /`, `POST /gateway/pause`, `DELETE /gateway/pause` | `dashboard`, `gateway_pauses` | `Dashboard` |
| **Machines** | `GET/POST /machines`, `GET/PATCH/DELETE /machines/{machine}` | `machines` | `Machines/Index`, `Machines/Show` (tabs: Overview & Connect, Tokens, Machine-wide MCPs, Effective Tools + Tester) |
| **Tool Name Prefix** | `PUT /mcp-servers/{mcp_server}/tool-prefix` | `mcp_server_tool_prefixes` | `McpServers/Show` ("Tool name prefix" field, also on the create forms; see §5.3) |
| **Shared MCP Servers** | `PUT /mcp-servers/{mcp_server}/share` (`{ mode: off \| with_credentials \| template }`), `POST /mcp-servers/{mcp_server}/links`, `GET /mcp-servers/create?template={id}` | `mcp_server_shares`, `mcp_server_links`, `mcp_servers::create` | `McpServers/Show` (owner's share mode control; read-only linked server view), `McpServers/Index` ("Shared with you": add with the owner's credentials, or use as template) |
| **Local MCP Servers** | `POST /local-mcp-servers`, `PATCH /local-mcp-servers/{mcp_server}` | `local_mcp_servers` | `McpServers/Create` ("Local (stdio via bridge)" form), `McpServers/Show` (launch settings; list, toggles, and deletion are shared with remote servers) |
| **Agent Management Switch** | `POST/DELETE /settings/agent-management` | `agent_management` | `Settings/Profile` ("Agent management" switch, off by default; see §5.7) |
| **Token Management** | `GET /tokens`, `POST /machines/{machine}/tokens`, `DELETE /machine-tokens/{token}`, `GET /machine-token-secrets` | `machine_tokens`, `machine_token_secrets` | `Tokens/Index` (all tokens across machines shown in full with copy, optional `bound_agent_slug` & `bound_project_id`, revoke) |
| **Connect Flow** | `GET /machines/{machine}/connect` (`?project=...`) | `machine_connections::show` | `Machines/Connect` (agent selector: Claude Code, Codex, Cursor, OpenCode, Antigravity, T3 Code, Generic HTTP; always includes `?agent=<slug>`, optional `?project=<key>` where client supports per-project configs; offers env-var snippets like `${MCP_MANAGER_TOKEN}` / `bearer_token_env_var` AND inline-token snippets during one-time creation for GUI-launched apps) |
| **Projects** | `GET/POST /projects`, `GET/PATCH/DELETE /projects/{project}` | `projects` | `Projects/Index` (`Auto-discovered` vs `Manual` badges), `Projects/Show` (what the project gets from its machine, linking there; servers and tools added only to the project with one-click "Add"; the tools agents get + Tester; tokens locked to the project; connect snippets in a modal behind "Connect agent") |
| **MCP Servers** | `GET/POST /mcp-servers`, `GET/PATCH/DELETE /mcp-servers/{server}` | `mcp_servers` | `McpServers/Index`, `McpServers/Create`, `McpServers/Show` (auth injection config, OAuth Connect button, Sync status, Tools list with per-tool default toggles + **Test Tool** drawer) |
| **MCP Sub-Resources** | `POST /mcp-servers/{server}/sync`, `GET /mcp-servers/{server}/oauth/redirect`, `GET /mcp-servers/oauth/callback`, `PATCH /mcp-tools/{tool}` | `mcp_server_syncs`, `mcp_server_oauth`, `mcp_tools` | Redirects back with flash status |
| **Assignments** | `POST /assignments` (`{ mcp_server_id \| custom_tool_id, machine_id \| project_id }`), `DELETE /assignments/{assignment}` | `mcp_assignments` | Inline list with "Add" buttons on `Machines/Show` and `Projects/Show` |
| **Custom JS Tools** | `GET/POST /custom-tools`, `GET/PATCH/DELETE /custom-tools/{tool}` | `custom_tools` | `CustomTools/Index`, `CustomTools/Edit` (code editor, visual parameter builder + raw JSON Schema string editor with `"x-mcp-upload"` toggle, credential binding + `allowed_hosts`, inline **Test Tool** panel) |
| **Interactive Tool Tester** | `POST /tool-executions` (`Timeout::after(90.seconds())`, accepts raw JSON `arguments_json` string to avoid `TrimStrings` mutation), `POST /tool-executions/uploads` (`LimitUploads::megabytes(50)`) | `tool_executions`, `tool_execution_uploads` | Reusable `<ToolTesterDrawer />` embedded in `McpServers/Show`, `CustomTools/Edit`, `Machines/Show`, `Projects/Show` — flat typed form fields from `input_schema` (`string`/`number`/`boolean`/`enum` + native file picker for `"x-mcp-upload": true`) plus a raw JSON editor for complex nested inputs; executes via real server-side auth injection / JS sandbox, displays structured result, `isError`, latency, & `console`, and logs to `activity_logs` (`source = 'web_playground'`) |
| **Credentials Vault** | `GET/POST /credentials`, `PATCH/DELETE /credentials/{credential}` | `credentials` | `Credentials/Index` (manage static secrets with `allowed_hosts`, inspect OAuth statuses — refuses deletion while referenced) |
| **Activity Logs** | `GET /activity`, `GET /activity/{log}` | `activity_logs` | `Activity/Index` (filter by source, machine, project, agent, provider, tool, status, date), `Activity/Show` (full redacted payload, console output, latency) |
| **Account Settings** | `GET/PATCH /settings/profile`, `GET /settings/identities/{provider}/redirect`, `GET /settings/identities/{provider}/callback`, `DELETE /settings/identities/{identity}` | `settings/profile`, `settings/identities` | `Settings/Profile` (profile, password, linked SSO identities with link + last-method unlink protection) |

### 9.3 Gateway, Upload & Metadata Routes (`src/routes/mcp.rs`, mounted via `routing.routes(...)`)
- `POST /mcp` — Unified stateless Streamable HTTP MCP endpoint (`rmcp` 3.x, `2025-03-26..=2026-07-28`, `MachineTokenMiddleware`, in-memory rate limiter, 2 MB body cap, `Timeout::after(90.seconds())`, `service.handle(req)` with captured Laravel `Context`).
- `GET /mcp` — Returns `405 Method Not Allowed` explaining stateless `POST /mcp`.
- `PUT /uploads/{public_id}` — Single-use binary staging endpoint (`Authorization: Bearer <ticket>`, `LimitBody::none()` + 50 MB streaming byte cap, `Timeout::after(5.minutes())`, raw Axum `Body` stream extractor).
- `GET /.well-known/mcp-client-metadata.json` — Public OAuth 2.1 Client ID Metadata Document (active when `APP_URL` is public HTTPS).
- `GET /bridge/servers`, `PUT /bridge/servers/{mcp_server}/tools`, `POST /bridge/tool-calls`, `PATCH /bridge/tool-calls/{activity_log}` — Machine-token API used by `mcp-manager-bridge` (§5.5). They share the per-token rate limiter with `POST /mcp`, except closing a call.

---

## 10. Security Threat Model & Invariants

1. **Zero Secret Exposure to Agents or JS:** Upstream OAuth tokens, static API keys, and custom tool secrets live encrypted in SQLite (`laravel::crypt`, `#[serde(skip)]`). The one deliberate exception is a static secret attached to a `local_stdio` server, which the bridge on an assigned machine receives to pass to the local command (§5.5). Custom JS scripts receive only opaque sentinel handles substituted by Rust in `ctx.fetch` headers **exclusively** for requests matching `credential.allowed_hosts` (rejected in URL/body/multipart text; never redirected cross-host).
2. **Zero Secret Exposure to Frontend / Logs / Sessions:** `SESSION_ENCRYPT=true`; plaintext Machine Tokens are revealed via encrypted `inertia::flash` on creation and afterwards only on demand to their owner through a `no-store` endpoint (never page props); upload tickets travel in `Authorization` headers; `reqwest::Error::without_url()` strips query-param secrets from all errors.
3. **Database-Enforced Multi-Tenant Isolation:** Composite foreign keys `(fk_id, user_id)` across all tenant-scoped tables prevent cross-account ID spoofing in request bodies; all `#[policy]` structs return `Access::deny_as_not_found()` (`404`). The only cross-account reference is `mcp_servers.linked_server_id` (§5.6), which lets a user call a server its owner explicitly shares without exposing the owner's endpoint URL or credentials.
4. **End-to-End SSRF Defense:** Pre-request IP-literal blocklist check + `SafeDnsResolver` at connect time + `.https_only(true)` + `.no_proxy()` + `redirect::Policy::none()` + full non-global IPv4/IPv6/IPv4-mapped blocklists across upstream MCP transports, OAuth flows (`AuthorizationManager::new`), and custom JS `ctx.fetch`. `jsonschema` built with `default-features = false` + non-local `$ref` rejection on save.
5. **SSO Account-Takeover & Registration Protection:** `ALLOW_REGISTRATION` and `ALLOWED_REGISTRATION_DOMAINS` apply to both password and SSO sign-ups; auto-linking an unverified local email via trusted SSO clears the local password; OIDC reads `userinfo` and namespaces `oidc:<issuer>`.
6. **JS Sandbox & Upload Abuse Controls:** Fresh QuickJS-NG VM via `laravel::task::spawn_blocking`, default allocator (`set_memory_limit` active), single internal deadline covering JS + fetches, per-user & global concurrency permits held inside the worker, streaming response size caps, atomic single-use upload ticket claiming, and reserved-size per-user/global upload quotas.

---

## 11. Phased Implementation Plan & Verification Strategy

### Phase 1: Foundation, SQLite Switch, Auth, SSO & Core Models
- Switch `Cargo.toml` to `laravel-rust = { version = "0.3", features = ["database-sqlite"] }`, update `src/config/database.rs` (remove hard-coded `postgres`), configure `trust_proxies`, update `.env` / `.env.example` to SQLite WAL (`&foreign_keys=on`, `SESSION_ENCRYPT=true`, `database` drivers).
- Migrations + models + `#[policy]` + `#[factory]` for `users`, `user_identities`, `machines`, `machine_tokens`, `projects`.
- Session auth (login, register with `ALLOW_REGISTRATION` / domain allowlist, email verification, logout, password reset) + `laravel::auth::social` SSO (Google, GitHub, Microsoft + generic `OidcSso` driver, link/unlink in settings).
- Inertia `AppLayout` (light `#f7f7f8` sidebar design system), Dashboard shell (greeting, Pause switch, right-rail Machines card), Machines CRUD, Token Management UI (multi-token creation, optional `bound_agent_slug` & `bound_project_id`, encrypted flash one-time reveal, revoke), Projects CRUD, and Connect Flow UI.

### Phase 2: Credentials Vault, Upstream MCP Servers, Tool Sync & UI Tool Tester
- Migrations + models for `credentials`, `mcp_servers`, `mcp_tools`.
- Shared SSRF-guarded `reqwest::Client` (pre-request IP-literal check + `SafeDnsResolver` + `.https_only(true)` + `.no_proxy()` + `redirect::Policy::none()`).
- `rmcp` 3.x upstream client (`reqwest-tls-no-provider`, `StreamableHttpClientTransport::with_client`) + config-hashed session pool + auth injection (`bearer_token`, `custom_header`, `query_param`, `oauth2` via `rmcp`'s `AuthorizationManager` + `CredentialStore` with `cache::lock` refresh guard).
- External OAuth 2.1 flow (`/mcp-servers/oauth/callback`, `/.well-known/mcp-client-metadata.json`, DCR `application_type = "web"`, PKCE, RFC 8707 `resource`) + `SyncMcpToolsJob` + unique ≤ 40-char `exposed_name` generator.
- MCP Server UI + per-tool default toggles + `<ToolTesterDrawer />` (`POST /tool-executions` with `Timeout::after(90.seconds())`, raw JSON `arguments_json` string to bypass `TrimStrings`).

### Phase 3: Unified MCP Gateway (`POST /mcp`), Scoping, Audit Logs & Dashboard Flow Chart
- **First step (Pre-Spike):** Compile & test `rmcp` 3.x `StreamableHttpService::handle(req)` inside a Laravel for Rust `routing.routes(...)` handler, capturing `laravel::context::Context::current()` in the service factory and scoping every `ServerHandler` method, verifying DB/crypt access and fixture visibility under `#[laravel::test]`.
- Migrations + models for `mcp_assignments`, `activity_logs` (the original `tool_overrides` table and assignment agent filters were removed later).
- `MachineTokenMiddleware` (uncached `gateway_paused` / `machine.is_enabled`, `WWW-Authenticate: Bearer`, `bound_agent_slug` / `bound_project_id`), in-memory rate limiter, lowercase Project Key auto-discovery (`insert_or_ignore`).
- `rmcp` 3.x downstream `ServerHandler` (`with_legacy_session_mode(false)`, `with_json_response(true)`, `allowed_hosts`, `.enforce_origin_validation()`).
- Policy resolution engine, direct `activity_logs` writes + Laravel tick flusher for debounced `last_used_at`/`last_seen_at` + chunked retention tick, Assignments UI, Effective Tools preview + Tester, Activity Logs UI, and Dashboard `<ActivityFlowChart />` + grouped `"Recent activity"`.

### Phase 4: Custom JavaScript MCP Tools (`rquickjs`) & Staged Uploads
- Migrations + models for `custom_tools`, `custom_tool_credentials`, `staged_uploads`.
- `PUT /uploads/{public_id}` streaming endpoint (`LimitBody::none()`, 50 MB cap, `Timeout::after(5.minutes())`, atomic ticket claim, reset-on-failure) + `POST /tool-executions/uploads` (`LimitUploads::megabytes(50)`) + `mcp_manager__create_upload` built-in tool + 5-min cleanup tick (DB + orphaned files by age).
- Sandboxed QuickJS-NG executor (`laravel::task::spawn_blocking`, default allocator, single internal deadline, per-user & global concurrency permits inside closure, opaque `ctx.secret` + `ctx.basicAuth` host-scoped header substitution, SSRF-safe streaming `ctx.fetch` with `multipart` disk streaming, `jsonschema` `default-features = false`).
- Custom Tools UI (code editor, visual parameter builder + raw JSON Schema editor with `"x-mcp-upload"` toggle, credential binder, live `<ToolTesterDrawer />` with file picker).

### Verification Strategy (`#[laravel::test]`)
- **Feature tests:** Auth, email verification, SSO (`social::fake`, including registration gating, unverified-password clearing & last-identity unlink refusal), composite FK & `404` cross-tenant isolation, machine token lifecycle (`bound_agent_slug`, `bound_project_id`), `gateway_paused` & `machine.is_enabled` enforcement, project auto-discovery caps, policy precedence matrix, OAuth callback state verification, `TrimStrings` preservation on `arguments_json` / `input_schema`, and UI Tool Tester execution.
- **Gateway tests:** Mock upstream MCP servers (2026 stateless HTTP and 2025 stateful HTTP with session expiry 404 recovery) verifying `2025-03-26..=2026-07-28` downstream compatibility, Laravel `Context` propagation inside `rmcp` tasks, `exposed_name` ≤ 40-char collision handling, `reqwest::Error::without_url()` sanitization, hidden/blocked tools, and `activity_logs` + tick flusher (`app.tick(...)`).
- **JS sandbox & staged upload tests:** Opaque secret handle & `ctx.basicAuth` substitution only on `allowed_hosts`, rejection of sentinels in URL/body/multipart, SSRF IP-literal + DNS + no-redirect blocking, `jsonschema` `$ref` blocking, memory limit & single internal deadline enforcement (including hung `ctx.fetch`), atomic single-use upload ticket claiming, failed-PUT reset, 50 MB cap, 5xx retry preservation, and YouTrack-style multipart upload end-to-end.
