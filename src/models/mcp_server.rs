use std::collections::{BTreeMap, HashMap, HashSet};

use laravel::auth::{Access, policy};
use laravel::crypt::Encrypted;
use laravel::db;
use laravel::model::{BelongsTo, Faker, HasMany, IntoCreate, create, factory, model};
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::models::{Credential, User};

pub const TRANSPORT_STREAMABLE_HTTP: &str = "streamable_http";
pub const TRANSPORT_LOCAL_STDIO: &str = "local_stdio";

pub const AUTH_MODE_NONE: &str = "none";
pub const AUTH_MODE_BEARER_TOKEN: &str = "bearer_token";
pub const AUTH_MODE_CUSTOM_HEADER: &str = "custom_header";
pub const AUTH_MODE_QUERY_PARAM: &str = "query_param";
pub const AUTH_MODE_OAUTH2: &str = "oauth2";

pub const NEW_TOOLS_ENABLE_ALL: &str = "enable_all";
pub const NEW_TOOLS_READ_ONLY_HINT_ONLY: &str = "read_only_hint_only";
pub const NEW_TOOLS_DISABLE_ALL: &str = "disable_all";

pub const SYNC_STATUS_PENDING: &str = "pending";
pub const SYNC_STATUS_OK: &str = "ok";
pub const SYNC_STATUS_AUTH_REQUIRED: &str = "auth_required";
pub const SYNC_STATUS_ERROR: &str = "error";

pub const RESERVED_SLUGS: &[&str] = &["custom", "mcp_manager"];

const MAX_EXPOSED_NAME_LEN: usize = 40;
/// Length of the `_` and six hash characters that keep a cut-off tool name unique.
const HASH_SUFFIX_LEN: usize = 7;
/// A shorter server prefix would no longer tell servers apart.
const MIN_TOOL_PREFIX_LEN: usize = 4;
/// Prefix length left to a tool whose own name is too long to keep whole.
const CUT_NAME_PREFIX_LEN: usize = 12;

#[derive(Clone, Debug, Default, Serialize, Deserialize, db::Json)]
pub struct AuthInjectionConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header_name: Option<String>,
    /// Auth scheme prefix without trailing whitespace (e.g. `"Bearer"`, `"Token"`, or `None`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheme: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query_param: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra_headers: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, db::Json)]
pub struct OAuthServerConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorization_endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registration_endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issuer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scopes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
    #[serde(default)]
    pub use_client_metadata_doc: bool,
}

/// How the `mcp-manager bridge` CLI launches a server that only exists on the developer's machine.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, db::Json)]
pub struct LocalServerConfig {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Environment variable that receives the attached credential's secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_env: Option<String>,
    /// The bridge passes this server's tools straight to the agent and reports neither tools nor calls.
    #[serde(default)]
    pub local_only: bool,
}

#[model]
pub struct McpServer {
    pub id: u64,
    pub user_id: u64,
    pub name: String,
    pub slug: String,
    /// Put in front of this server\'s tool names as `<prefix>__<tool>`. Empty for no prefix.
    #[default]
    pub tool_prefix: String,
    pub endpoint_url: String,
    #[default]
    pub transport_mode: String,
    pub detected_protocol_version: Option<String>,
    #[default]
    pub auth_mode: String,
    pub credential_id: Option<u64>,
    pub auth_injection_config: AuthInjectionConfig,
    pub oauth_config: Option<OAuthServerConfig>,
    #[serde(skip)]
    pub oauth_client_secret: Option<Encrypted<String>>,
    pub local_config: Option<LocalServerConfig>,
    /// Offered to every other user of this instance, who use it through a linked server of their own.
    #[default]
    pub is_shared: bool,
    /// Set on a linked server: the shared server of another user whose endpoint and credentials serve it.
    pub linked_server_id: Option<u64>,
    #[default]
    pub is_enabled: bool,
    #[default]
    pub default_new_tools_mode: String,
    #[default]
    pub sync_status: String,
    pub last_synced_at: Option<Timestamp>,
    pub last_sync_error: Option<String>,
    #[default]
    pub timeout_ms: i32,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
    #[belongs_to]
    pub credential: BelongsTo<Option<Credential>>,
    #[has_many]
    pub tools: HasMany<McpTool>,
}

impl McpServer {
    pub fn is_local(&self) -> bool {
        self.transport_mode == TRANSPORT_LOCAL_STDIO
    }

    /// Whether the server's tools and calls stay on the machine, unknown to this application.
    pub fn is_local_only(&self) -> bool {
        self.is_local() && self.local_config.as_ref().is_some_and(|config| config.local_only)
    }

    pub fn is_linked(&self) -> bool {
        self.linked_server_id.is_some()
    }

    /// Whether other users may currently reach this server through their linked servers.
    pub fn is_offered_to_others(&self) -> bool {
        self.is_shared && self.is_enabled && !self.is_linked() && !self.is_local()
    }
}

pub struct McpServerPolicy;

#[policy]
impl McpServerPolicy {
    pub fn view(user: &User, server: &McpServer) -> Access {
        if user.id == server.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }

    pub fn update(user: &User, server: &McpServer) -> Access {
        Self::view(user, server)
    }

    pub fn delete(user: &User, server: &McpServer) -> Access {
        Self::view(user, server)
    }
}

#[factory(McpServer)]
pub struct McpServerFactory;

impl McpServerFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<McpServer> {
        let word = fake.unique().word();
        let slug = normalize_server_slug(&word).unwrap_or_else(|_| "srv".to_owned());
        create!(McpServer {
            user_id: 0,
            name: format!("{word} MCP"),
            slug,
            endpoint_url: "https://mcp.example.com/mcp",
            auth_injection_config: AuthInjectionConfig::default(),
        })
    }
}

#[model]
pub struct McpTool {
    pub id: u64,
    pub user_id: u64,
    pub mcp_server_id: u64,
    pub upstream_name: String,
    pub exposed_name: String,
    pub raw_definition: serde_json::Value,
    #[default]
    pub is_enabled: bool,
    #[default]
    pub is_removed_upstream: bool,
    pub last_seen_at: Timestamp,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
    #[belongs_to]
    pub mcp_server: BelongsTo<McpServer>,
}

impl McpTool {
    pub fn description(&self) -> Option<&str> {
        self.raw_definition.get("description").and_then(|v| v.as_str())
    }

    pub fn input_schema(&self) -> serde_json::Value {
        self.raw_definition
            .get("inputSchema")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }))
    }

    pub fn read_only_hint(&self) -> bool {
        self.raw_definition
            .get("annotations")
            .and_then(|a| a.get("readOnlyHint"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    }
}

pub struct McpToolPolicy;

#[policy]
impl McpToolPolicy {
    pub fn view(user: &User, tool: &McpTool) -> Access {
        if user.id == tool.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }

    pub fn update(user: &User, tool: &McpTool) -> Access {
        Self::view(user, tool)
    }
}

#[factory(McpTool)]
pub struct McpToolFactory;

impl McpToolFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<McpTool> {
        let name = format!("tool_{}", fake.unique().word().to_ascii_lowercase());
        let exposed = generate_exposed_name("srv", &name, &HashSet::new());
        create!(McpTool {
            user_id: 0,
            mcp_server_id: 0,
            upstream_name: name.clone(),
            exposed_name: exposed,
            raw_definition: serde_json::json!({
                "name": name,
                "description": "Test MCP tool",
                "inputSchema": { "type": "object", "properties": {} },
            }),
            last_seen_at: laravel::now(),
        })
    }
}

/// Normalizes and validates an MCP server slug:
/// `^[a-z][a-z0-9_]{0,23}$`, no `__`, and not in `RESERVED_SLUGS` (`custom`, `mcp_manager`).
pub fn normalize_server_slug(raw: &str) -> Result<String, String> {
    let mut out = String::with_capacity(raw.len());
    let mut prev_underscore = false;

    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_underscore = false;
        } else if (ch == '_' || ch == '-' || ch == ' ') && !prev_underscore && !out.is_empty() {
            out.push('_');
            prev_underscore = true;
        }
    }

    let trimmed = out.trim_matches('_').to_owned();
    if trimmed.is_empty() {
        return Err(
            "Slug must start with a letter and contain only lowercase letters, numbers, and underscores.".to_owned(),
        );
    }
    if trimmed.len() > 24 {
        return Err("Slug may not be longer than 24 characters.".to_owned());
    }
    if !trimmed.as_bytes()[0].is_ascii_lowercase() {
        return Err("Slug must start with a lowercase letter.".to_owned());
    }
    if trimmed.contains("__") {
        return Err("Slug may not contain double underscores (`__`).".to_owned());
    }
    if RESERVED_SLUGS.contains(&trimmed.as_str()) {
        return Err(format!("Slug `{trimmed}` is reserved."));
    }

    Ok(trimmed)
}

pub fn sanitize_tool_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_underscore = false;

    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_underscore = false;
        } else if !prev_underscore && !out.is_empty() {
            out.push('_');
            prev_underscore = true;
        }
    }

    let trimmed = out.trim_matches('_').to_owned();
    if trimmed.is_empty() { "tool".to_owned() } else { trimmed }
}

/// A tool to name for the gateway: its server's slug and tool prefix, and the name that server gave it.
pub struct NamedTool<'a> {
    pub server_slug: &'a str,
    pub tool_prefix: &'a str,
    pub upstream_name: &'a str,
}

/// Names tools for the gateway (`^[a-z0-9_]{1,40}$`, unique). A server with a tool prefix has its tools
/// named `<prefix>__<tool>`. Without one, a tool keeps its own name, unless several unprefixed tools
/// share that name: then each gets its server's slug in front. `taken` holds names in use elsewhere.
pub fn exposed_tool_names(tools: &[NamedTool<'_>], taken: &HashSet<String>) -> Vec<String> {
    let own_names: Vec<String> = tools
        .iter()
        .map(|tool| sanitize_tool_segment(tool.upstream_name))
        .collect();

    let mut unprefixed_with_name: HashMap<&str, usize> = HashMap::new();
    for (tool, own_name) in tools.iter().zip(&own_names) {
        if tool.tool_prefix.is_empty() {
            *unprefixed_with_name.entry(own_name).or_default() += 1;
        }
    }

    let mut used = taken.clone();
    tools
        .iter()
        .zip(&own_names)
        .map(|(tool, own_name)| {
            let keeps_own_name = tool.tool_prefix.is_empty()
                && unprefixed_with_name[own_name.as_str()] == 1
                && own_name.len() <= MAX_EXPOSED_NAME_LEN
                && !used.contains(own_name);
            let name = if keeps_own_name {
                own_name.clone()
            } else if tool.tool_prefix.is_empty() {
                generate_exposed_name(tool.server_slug, tool.upstream_name, &used)
            } else {
                generate_exposed_name(tool.tool_prefix, tool.upstream_name, &used)
            };
            used.insert(name.clone());
            name
        })
        .collect()
}

/// Generates a deterministic, ≤40-char prefixed tool name (`<prefix>__<tool>`) that avoids collisions
/// with `existing_names`.
pub fn generate_exposed_name(tool_prefix: &str, upstream_name: &str, existing_names: &HashSet<String>) -> String {
    let sanitized = sanitize_tool_segment(upstream_name);
    let candidate = format!("{tool_prefix}__{sanitized}");

    if candidate.len() <= MAX_EXPOSED_NAME_LEN && !existing_names.contains(&candidate) {
        return candidate;
    }

    // A long server prefix gives way before the tool name does, because the tool name is what agents read...
    if candidate.len() > MAX_EXPOSED_NAME_LEN {
        let room = MAX_EXPOSED_NAME_LEN.saturating_sub(sanitized.len() + 2);
        if let Some(shorter_prefix) = shorten_tool_prefix(tool_prefix, room) {
            let shortened = format!("{shorter_prefix}__{sanitized}");
            if !existing_names.contains(&shortened) {
                return shortened;
            }
        }
    }

    let mut hasher = Sha256::new();
    hasher.update(tool_prefix.as_bytes());
    hasher.update(b"::");
    hasher.update(upstream_name.as_bytes());
    let digest = hasher.finalize();
    let digest_hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();

    let room = MAX_EXPOSED_NAME_LEN.saturating_sub(sanitized.len() + 2 + HASH_SUFFIX_LEN);
    let hashed_prefix = shorten_tool_prefix(tool_prefix, room.max(CUT_NAME_PREFIX_LEN));
    let hashed_candidate = format!("{}__{sanitized}", hashed_prefix.as_deref().unwrap_or(tool_prefix));
    let head: String = hashed_candidate
        .chars()
        .take(MAX_EXPOSED_NAME_LEN - HASH_SUFFIX_LEN)
        .collect();
    let head = head.trim_end_matches('_');

    // Try deterministic 6-char hash first, then alternate slices if an astronomically rare collision occurs.
    for offset in (0..=56).step_by(2) {
        let suffix = &digest_hex[offset..offset + 6];
        let hashed = format!("{head}_{suffix}");
        if !existing_names.contains(&hashed) {
            return hashed;
        }
    }

    format!("{head}_{}", &digest_hex[..6])
}

/// Cuts a server prefix down to `max_len`, at a word boundary when that leaves enough to recognize it.
fn shorten_tool_prefix(tool_prefix: &str, max_len: usize) -> Option<String> {
    if tool_prefix.len() <= max_len {
        return Some(tool_prefix.to_owned());
    }
    if max_len < MIN_TOOL_PREFIX_LEN || !tool_prefix.is_ascii() {
        return None;
    }

    let cut = &tool_prefix[..max_len];
    let whole_words = if tool_prefix.as_bytes()[max_len] == b'_' {
        cut
    } else {
        cut.rfind('_').map_or("", |last_break| &cut[..last_break])
    };
    let shortened = if whole_words.len() >= MIN_TOOL_PREFIX_LEN {
        whole_words
    } else {
        cut
    };
    let shortened = shortened.trim_end_matches('_');

    // `custom__` and `mcp_manager__` are how the gateway recognizes its own tools...
    let is_usable = shortened.len() >= MIN_TOOL_PREFIX_LEN && !RESERVED_SLUGS.contains(&shortened);
    is_usable.then(|| shortened.to_owned())
}

pub fn is_valid_auth_mode(mode: &str) -> bool {
    matches!(
        mode,
        AUTH_MODE_NONE | AUTH_MODE_BEARER_TOKEN | AUTH_MODE_CUSTOM_HEADER | AUTH_MODE_QUERY_PARAM | AUTH_MODE_OAUTH2
    )
}

pub fn is_valid_new_tools_mode(mode: &str) -> bool {
    matches!(
        mode,
        NEW_TOOLS_ENABLE_ALL | NEW_TOOLS_READ_ONLY_HINT_ONLY | NEW_TOOLS_DISABLE_ALL
    )
}
