use laravel::auth::{Access, policy};
use laravel::model::model;
use laravel::time::Timestamp;
use serde_json::{Map, Value, json};

use crate::models::User;

pub const ACTIVITY_SOURCE_MCP_GATEWAY: &str = "mcp_gateway";
pub const ACTIVITY_SOURCE_WEB_PLAYGROUND: &str = "web_playground";
pub const ACTIVITY_SOURCE_STAGED_UPLOAD: &str = "staged_upload";
pub const ACTIVITY_SOURCE_LOCAL_BRIDGE: &str = "local_bridge";

pub const ACTIVITY_STATUS_OK: &str = "ok";
pub const ACTIVITY_STATUS_DENIED: &str = "denied";
pub const ACTIVITY_STATUS_ERROR: &str = "error";
pub const ACTIVITY_STATUS_TIMEOUT: &str = "timeout";
pub const ACTIVITY_STATUS_AUTH_ERROR: &str = "auth_error";

pub const TARGET_KIND_MCP_SERVER: &str = "mcp_server";
pub const TARGET_KIND_CUSTOM_TOOL: &str = "custom_tool";
pub const TARGET_KIND_GATEWAY: &str = "gateway";

const MAX_STRING_BYTES: usize = 4 * 1024;
const MAX_SUMMARY_BYTES: usize = 16 * 1024;
const MAX_CONSOLE_BYTES: usize = 8 * 1024;

const SENSITIVE_KEY_FRAGMENTS: &[&str] = &[
    "password",
    "passwd",
    "secret",
    "token",
    "authorization",
    "api_key",
    "apikey",
    "cookie",
    "credential",
    "private_key",
    "client_secret",
    "upload_ticket",
];

#[model]
pub struct ActivityLog {
    pub id: u64,
    pub user_id: i64,
    pub source: String,
    pub machine_id: Option<i64>,
    pub machine_name: Option<String>,
    pub machine_token_id: Option<i64>,
    pub project_id: Option<i64>,
    pub project_key: Option<String>,
    pub agent_slug: Option<String>,
    pub agent_raw: Option<String>,
    pub mcp_method: String,
    pub target_kind: Option<String>,
    pub mcp_server_id: Option<i64>,
    pub server_slug: Option<String>,
    pub custom_tool_id: Option<i64>,
    pub tool_name: Option<String>,
    pub status: String,
    pub request_summary: Option<Value>,
    pub response_summary: Option<Value>,
    pub console_output: Option<String>,
    #[default]
    pub duration_ms: i32,
    pub client_ip: Option<String>,
    pub created_at: Timestamp,
}

pub struct ActivityLogPolicy;

#[policy]
impl ActivityLogPolicy {
    pub fn view(user: &User, log: &ActivityLog) -> Access {
        if user.id as i64 == log.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    SENSITIVE_KEY_FRAGMENTS.iter().any(|frag| lower.contains(frag))
}

fn redact_value(value: &Value, depth: usize) -> Value {
    if depth > 12 {
        return Value::String("[truncated: max depth]".to_owned());
    }
    match value {
        Value::String(s) => {
            if s.len() > MAX_STRING_BYTES {
                Value::String(format!("[omitted: {} bytes]", s.len()))
            } else {
                Value::String(s.clone())
            }
        }
        Value::Array(items) => {
            let capped: Vec<Value> = items.iter().take(64).map(|v| redact_value(v, depth + 1)).collect();
            Value::Array(capped)
        }
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                if is_sensitive_key(k) {
                    out.insert(k.clone(), Value::String("[REDACTED]".to_owned()));
                } else {
                    out.insert(k.clone(), redact_value(v, depth + 1));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Redacts sensitive JSON keys, summarizes strings > 4 KB, and caps total serialized JSON at 16 KB.
pub fn redact_and_summarize_json(value: &Value) -> Value {
    let redacted = redact_value(value, 0);
    let serialized = serde_json::to_string(&redacted).unwrap_or_default();
    if serialized.len() <= MAX_SUMMARY_BYTES {
        redacted
    } else {
        let preview: String = serialized.chars().take(1024).collect();
        json!({
            "_truncated": true,
            "bytes": serialized.len(),
            "preview": preview,
        })
    }
}

pub fn truncate_console_output(raw: &str) -> String {
    if raw.len() <= MAX_CONSOLE_BYTES {
        raw.to_owned()
    } else {
        let mut end = MAX_CONSOLE_BYTES;
        while !raw.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}…\n[truncated: {} total bytes]", &raw[..end], raw.len())
    }
}
