use laravel::auth::{Access, policy};
use laravel::model::{BelongsTo, HasMany, model};
use laravel::time::Timestamp;
use serde_json::{Map, Value};

use crate::models::{Credential, HostAllowlist, User};

#[model]
pub struct CustomTool {
    pub id: u64,
    pub user_id: u64,
    pub name: String,
    pub slug: String,
    pub exposed_name: String,
    pub description: String,
    pub input_schema: Value,
    pub code: String,
    pub allowed_hosts: HostAllowlist,
    #[default]
    pub timeout_ms: i32,
    #[default]
    pub memory_limit_mb: i32,
    #[default]
    pub is_enabled: bool,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
    #[has_many]
    pub credential_bindings: HasMany<CustomToolCredential>,
}

impl CustomTool {
    pub fn upload_fields(&self) -> Vec<String> {
        extract_upload_fields(&self.input_schema)
    }

    pub fn wire_input_schema(&self) -> Value {
        strip_upload_markers_for_wire(&self.input_schema)
    }
}

pub struct CustomToolPolicy;

#[policy]
impl CustomToolPolicy {
    pub fn view(user: &User, tool: &CustomTool) -> Access {
        if user.id == tool.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }

    pub fn update(user: &User, tool: &CustomTool) -> Access {
        Self::view(user, tool)
    }

    pub fn delete(user: &User, tool: &CustomTool) -> Access {
        Self::view(user, tool)
    }
}

#[model]
pub struct CustomToolCredential {
    pub id: u64,
    pub user_id: u64,
    pub custom_tool_id: u64,
    pub credential_id: u64,
    pub alias: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
    #[belongs_to]
    pub custom_tool: BelongsTo<CustomTool>,
    #[belongs_to]
    pub credential: BelongsTo<Credential>,
}

/// Validates and normalizes a custom tool slug:
/// `^[a-z][a-z0-9_]{0,31}$` (no `__`), producing `custom__<slug>` (<= 40 chars).
pub fn normalize_custom_tool_slug(raw: &str) -> Result<String, String> {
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
    if trimmed.len() > 32 {
        return Err("Slug may not be longer than 32 characters.".to_owned());
    }
    if !trimmed.as_bytes()[0].is_ascii_lowercase() {
        return Err("Slug must start with a lowercase letter.".to_owned());
    }
    if trimmed.contains("__") {
        return Err("Slug may not contain double underscores (`__`).".to_owned());
    }

    Ok(trimmed)
}

pub fn normalize_credential_alias(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("Credential alias must be between 1 and 64 characters.".to_owned());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(format!(
            "Invalid alias `{trimmed}`: use letters, numbers, underscores, or hyphens."
        ));
    }
    Ok(trimmed.to_owned())
}

/// Extracts top-level property names marked `"x-mcp-upload": true` from a custom tool's `input_schema`.
pub fn extract_upload_fields(schema: &Value) -> Vec<String> {
    let Some(props) = schema.get("properties").and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let mut fields = Vec::new();
    for (name, def) in props {
        if def.get("x-mcp-upload").and_then(|v| v.as_bool()) == Some(true) {
            fields.push(name.clone());
        }
    }
    fields.sort();
    fields
}

/// Returns a wire-safe copy of `input_schema` with internal `"x-mcp-upload"` keys stripped
/// (carried separately in `_meta["io.mcp-manager/uploadFields"]` on `tools/list`).
pub fn strip_upload_markers_for_wire(schema: &Value) -> Value {
    match schema {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                if k == "x-mcp-upload" {
                    continue;
                }
                out.insert(k.clone(), strip_upload_markers_for_wire(v));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(strip_upload_markers_for_wire).collect()),
        other => other.clone(),
    }
}
