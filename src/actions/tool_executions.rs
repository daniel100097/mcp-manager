use std::time::Instant;

use rmcp::model::JsonObject;
use serde::Serialize;
use serde_json::{Value, json};
use thiserror::Error;

use crate::models::{
    ACTIVITY_SOURCE_WEB_PLAYGROUND, ACTIVITY_STATUS_AUTH_ERROR, ACTIVITY_STATUS_ERROR, ACTIVITY_STATUS_OK,
    ACTIVITY_STATUS_TIMEOUT, McpServer, McpTool, TARGET_KIND_MCP_SERVER,
};
use crate::services::audit::{self, NewActivityLog};
use crate::services::upstream_mcp::{self, UpstreamMcpError};

#[derive(Debug, Error)]
pub enum ToolExecutionError {
    #[error("Invalid JSON arguments: {0}")]
    InvalidJson(String),
    #[error("Tool arguments must be a JSON object")]
    ArgumentsMustBeObject,
    #[error("Argument validation failed: {0}")]
    SchemaValidation(String),
    #[error("Tool is no longer available on the upstream MCP server")]
    ToolRemovedUpstream,
    #[error("MCP server is currently disabled")]
    ServerDisabled,
    #[error("{0}")]
    Upstream(#[from] UpstreamMcpError),
    #[error("MCP server not found")]
    ServerNotFound,
}

#[derive(Debug, Serialize)]
pub struct ToolExecutionOutput {
    pub tool_name: String,
    pub server_slug: Option<String>,
    pub is_error: bool,
    pub duration_ms: u64,
    pub content: Value,
    pub structured_content: Option<Value>,
    pub console_output: Option<String>,
}

/// Parses a raw JSON arguments string (used instead of a nested JSON body so Laravel's
/// global `TrimStrings` and `ConvertEmptyStringsToNull` never alter user arguments).
pub fn parse_raw_arguments_json(raw: &str) -> Result<JsonObject, ToolExecutionError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(JsonObject::new());
    }
    let parsed: Value =
        serde_json::from_str(trimmed).map_err(|err| ToolExecutionError::InvalidJson(err.to_string()))?;

    match parsed {
        Value::Object(map) => Ok(map),
        _ => Err(ToolExecutionError::ArgumentsMustBeObject),
    }
}

/// Recursively checks a JSON Schema to reject any `$ref` that is not a same-document fragment (`#/...`).
pub fn reject_external_schema_refs(schema: &Value) -> Result<(), String> {
    match schema {
        Value::Object(map) => {
            if let Some(ref_val) = map.get("$ref") {
                match ref_val.as_str() {
                    Some(s) if s.starts_with("#/") || s == "#" => {}
                    Some(other) => {
                        return Err(format!(
                            "External `$ref` `{other}` is not allowed; only local `#/...` references are permitted."
                        ));
                    }
                    None => {
                        return Err("`$ref` must be a local JSON Pointer string starting with `#/`.".to_owned());
                    }
                }
            }
            for value in map.values() {
                reject_external_schema_refs(value)?;
            }
            Ok(())
        }
        Value::Array(items) => {
            for item in items {
                reject_external_schema_refs(item)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Validates tool call arguments against a JSON Schema with remote/file resolution disabled
/// (`jsonschema` compiled with `default-features = false`).
pub fn validate_arguments_against_schema(schema: &Value, args: &JsonObject) -> Result<(), ToolExecutionError> {
    if reject_external_schema_refs(schema).is_err() {
        // Upstream schemas with external refs cannot be fetched; skip validation rather than failing unsafely.
        return Ok(());
    }

    let validator = match jsonschema::validator_for(schema) {
        Ok(v) => v,
        Err(_) => return Ok(()),
    };

    let instance = Value::Object(args.clone());
    let errors: Vec<String> = validator
        .iter_errors(&instance)
        .take(5)
        .map(|err| err.to_string())
        .collect();

    if !errors.is_empty() {
        return Err(ToolExecutionError::SchemaValidation(errors.join("; ")));
    }

    Ok(())
}

pub async fn execute_upstream_tool(
    tool: &McpTool,
    arguments_json: &str,
) -> laravel::Result<Result<ToolExecutionOutput, ToolExecutionError>> {
    if tool.is_removed_upstream {
        return Ok(Err(ToolExecutionError::ToolRemovedUpstream));
    }

    let args = match parse_raw_arguments_json(arguments_json) {
        Ok(args) => args,
        Err(err) => return Ok(Err(err)),
    };

    if let Err(err) = validate_arguments_against_schema(&tool.input_schema(), &args) {
        return Ok(Err(err));
    }

    let Some(server) =
        McpServer::first_where(McpServer::id.eq(tool.mcp_server_id) & McpServer::user_id.eq(tool.user_id)).await?
    else {
        return Ok(Err(ToolExecutionError::ServerNotFound));
    };

    if !server.is_enabled {
        return Ok(Err(ToolExecutionError::ServerDisabled));
    }

    let req_summary = Some(Value::Object(args.clone()));
    let started = Instant::now();
    let call_result = upstream_mcp::session_pool()
        .call_tool(&server, &tool.upstream_name, Some(args))
        .await;
    let duration_ms = started.elapsed().as_millis() as u64;

    match call_result {
        Ok(result) => {
            let is_error = result.is_error.unwrap_or(false);
            let content = serde_json::to_value(&result.content)?;
            let bytes = serde_json::to_vec(&content).map(|b| b.len()).unwrap_or(0);

            let _ = audit::record_activity(NewActivityLog {
                user_id: tool.user_id,
                source: ACTIVITY_SOURCE_WEB_PLAYGROUND,
                machine_id: None,
                machine_name: None,
                machine_token_id: None,
                project_id: None,
                project_key: None,
                agent_slug: Some("web-playground".to_owned()),
                agent_raw: None,
                mcp_method: "tools/call",
                target_kind: Some(TARGET_KIND_MCP_SERVER),
                mcp_server_id: Some(server.id),
                server_slug: Some(server.slug.clone()),
                custom_tool_id: None,
                tool_name: Some(tool.exposed_name.clone()),
                status: if is_error {
                    ACTIVITY_STATUS_ERROR
                } else {
                    ACTIVITY_STATUS_OK
                },
                request_summary: req_summary,
                response_summary: Some(json!({ "is_error": is_error, "bytes": bytes })),
                console_output: None,
                duration_ms,
                client_ip: None,
            })
            .await;

            Ok(Ok(ToolExecutionOutput {
                tool_name: tool.exposed_name.clone(),
                server_slug: Some(server.slug),
                is_error,
                duration_ms,
                content,
                structured_content: result.structured_content,
                console_output: None,
            }))
        }
        Err(err) => {
            let status = match &err {
                UpstreamMcpError::Timeout(_) => ACTIVITY_STATUS_TIMEOUT,
                UpstreamMcpError::AuthRequired(_) => ACTIVITY_STATUS_AUTH_ERROR,
                _ => ACTIVITY_STATUS_ERROR,
            };
            let _ = audit::record_activity(NewActivityLog {
                user_id: tool.user_id,
                source: ACTIVITY_SOURCE_WEB_PLAYGROUND,
                machine_id: None,
                machine_name: None,
                machine_token_id: None,
                project_id: None,
                project_key: None,
                agent_slug: Some("web-playground".to_owned()),
                agent_raw: None,
                mcp_method: "tools/call",
                target_kind: Some(TARGET_KIND_MCP_SERVER),
                mcp_server_id: Some(server.id),
                server_slug: Some(server.slug.clone()),
                custom_tool_id: None,
                tool_name: Some(tool.exposed_name.clone()),
                status,
                request_summary: req_summary,
                response_summary: Some(json!({ "error": err.to_string() })),
                console_output: None,
                duration_ms,
                client_ip: None,
            })
            .await;

            Ok(Err(ToolExecutionError::Upstream(err)))
        }
    }
}
