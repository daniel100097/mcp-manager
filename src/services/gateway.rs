use std::sync::Arc;
use std::time::Instant;

use laravel::context::Context as LaravelContext;
use rmcp::ErrorData as McpError;
use rmcp::handler::server::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation, ListToolsResult,
    PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use serde_json::{Value, json};
use url::Url;

use crate::config::services::PlatformConfig;
use crate::models::{
    ACTIVITY_SOURCE_MCP_GATEWAY, ACTIVITY_STATUS_AUTH_ERROR, ACTIVITY_STATUS_DENIED, ACTIVITY_STATUS_ERROR,
    ACTIVITY_STATUS_OK, ACTIVITY_STATUS_TIMEOUT, TARGET_KIND_CUSTOM_TOOL, TARGET_KIND_GATEWAY, TARGET_KIND_MCP_SERVER,
};
use crate::services::audit::{self, NewActivityLog};
use crate::services::js_runtime::{self, JsToolError};
use crate::services::management;
use crate::services::policy::{self, PolicyInput, ResolvedToolCall};
use crate::services::staged_uploads;
use crate::services::upstream_mcp::{self, UpstreamMcpError};

pub const CREATE_UPLOAD_TOOL_NAME: &str = "mcp_manager__create_upload";
/// Sent by `mcp-manager bridge`, the only client able to run tools of local servers.
pub const BRIDGE_HEADER: &str = "x-mcp-bridge";
/// `tools/list` metadata telling the bridge which local server runs a tool.
pub const LOCAL_TOOL_META_KEY: &str = "io.mcp-manager/local";
const MAX_GATEWAY_BODY_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct GatewayContext {
    pub user_id: u64,
    pub machine_id: u64,
    pub machine_name: String,
    pub machine_token_id: u64,
    pub project_id: Option<u64>,
    pub project_key: Option<String>,
    pub project_conflict: bool,
    pub requested_project_key: Option<String>,
    pub project_key_ignored: bool,
    pub agent_slug: String,
    pub agent_raw: Option<String>,
    pub client_ip: Option<String>,
    pub gateway_paused: bool,
    /// The account owner lets agents change the setup through the `mcp_manager__*` tools.
    pub management_enabled: bool,
    pub machine_is_enabled: bool,
    pub via_bridge: bool,
}

impl GatewayContext {
    pub fn policy_input(&self) -> PolicyInput {
        PolicyInput {
            user_id: self.user_id,
            machine_id: self.machine_id,
            project_id: self.project_id,
        }
    }

    pub fn kill_switch_reason(&self) -> Option<&'static str> {
        if self.gateway_paused {
            Some("Gateway is currently paused by the account owner.")
        } else if !self.machine_is_enabled {
            Some("This machine is currently disabled in mcp-manager.")
        } else if self.project_conflict {
            Some("This machine token is bound to a different project.")
        } else {
            None
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn build_activity(
        &self,
        mcp_method: &'static str,
        target_kind: Option<&'static str>,
        mcp_server_id: Option<u64>,
        server_slug: Option<String>,
        custom_tool_id: Option<u64>,
        tool_name: Option<String>,
        status: &'static str,
        request_summary: Option<Value>,
        response_summary: Option<Value>,
        console_output: Option<String>,
        duration_ms: u64,
    ) -> NewActivityLog {
        NewActivityLog {
            user_id: self.user_id,
            source: ACTIVITY_SOURCE_MCP_GATEWAY,
            machine_id: Some(self.machine_id),
            machine_name: Some(self.machine_name.clone()),
            machine_token_id: Some(self.machine_token_id),
            project_id: self.project_id,
            project_key: self.project_key.clone(),
            agent_slug: Some(self.agent_slug.clone()),
            agent_raw: self.agent_raw.clone(),
            mcp_method,
            target_kind,
            mcp_server_id,
            server_slug,
            custom_tool_id,
            tool_name,
            status,
            request_summary,
            response_summary,
            console_output,
            duration_ms,
            client_ip: self.client_ip.clone(),
        }
    }
}

pub fn is_valid_exposed_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 40
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn create_upload_tool_definition() -> Option<Tool> {
    let raw = json!({
        "name": CREATE_UPLOAD_TOOL_NAME,
        "description": "Stage a local file upload and receive a one-time upload URL and Bearer ticket. Use this before calling any custom tool that expects an upload_id.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "filename": {
                    "type": "string",
                    "description": "Original file name (e.g. screenshot.png)"
                },
                "mime_type": {
                    "type": "string",
                    "description": "Optional MIME type (e.g. image/png)"
                },
                "size_bytes": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 52428800,
                    "description": "Optional exact byte size of the file (max 50 MB)"
                }
            },
            "required": ["filename"]
        }
    });
    serde_json::from_value::<Tool>(raw).ok()
}

#[derive(Clone)]
pub struct GatewayServerHandler {
    laravel_ctx: LaravelContext,
}

impl GatewayServerHandler {
    pub fn new(laravel_ctx: LaravelContext) -> Self {
        Self { laravel_ctx }
    }

    fn extract_gateway_context(context: &RequestContext<RoleServer>) -> Result<GatewayContext, McpError> {
        context
            .extensions
            .get::<http::request::Parts>()
            .and_then(|parts| parts.extensions.get::<GatewayContext>())
            .cloned()
            .ok_or_else(|| McpError::internal_error("Missing gateway request context", None))
    }
}

impl ServerHandler for GatewayServerHandler {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("mcp-manager", env!("CARGO_PKG_VERSION")))
            .with_instructions(
                "Unified remote MCP gateway managed by mcp-manager. Tools are dynamically scoped by machine and project.",
            )
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let gw = Self::extract_gateway_context(&context)?;
        let laravel_ctx = self.laravel_ctx.clone();

        laravel_ctx
            .scope(async move {
                let started = Instant::now();

                // Defense-in-depth: if a bound project token is missing its bound project, never widen to machine-wide tools.
                let tools = if gw.project_conflict && gw.project_id.is_none() {
                    Vec::new()
                } else {
                    let effective = policy::resolve_effective_tools(&gw.policy_input())
                        .await
                        .map_err(|err| {
                            tracing::error!(error = %err, "failed to resolve effective tools");
                            McpError::internal_error("Failed to resolve tools", None)
                        })?;

                    let mut has_upload_tool = false;
                    let mut parsed_tools = Vec::with_capacity(effective.len() + 1);
                    for item in effective {
                        if item.is_local && !gw.via_bridge {
                            continue;
                        }
                        if !item.upload_fields.is_empty() {
                            has_upload_tool = true;
                        }
                        let mut raw = item.raw_definition;
                        if let Some(obj) = raw.as_object_mut() {
                            obj.insert("name".to_owned(), Value::String(item.exposed_name.clone()));
                            if item.is_local {
                                let meta = obj.entry("_meta").or_insert_with(|| json!({}));
                                if let Some(meta) = meta.as_object_mut() {
                                    meta.insert(
                                        LOCAL_TOOL_META_KEY.to_owned(),
                                        json!({
                                            "server_id": item.mcp_server_id,
                                            "upstream_name": item.upstream_name,
                                        }),
                                    );
                                }
                            }
                        }
                        if let Ok(parsed) = serde_json::from_value::<Tool>(raw) {
                            parsed_tools.push(parsed);
                        }
                    }

                    if has_upload_tool && let Some(upload_tool) = create_upload_tool_definition() {
                        parsed_tools.push(upload_tool);
                    }
                    if gw.management_enabled {
                        parsed_tools.extend(management::tool_definitions());
                    }
                    parsed_tools
                };

                let req_summary = if gw.project_conflict {
                    Some(json!({
                        "project_conflict": true,
                        "requested_key": gw.requested_project_key,
                    }))
                } else if gw.project_key_ignored {
                    Some(json!({ "project_key_ignored": true }))
                } else {
                    None
                };

                let tool_count = tools.len();
                audit::record_activity_logged(gw.build_activity(
                    "tools/list",
                    Some(TARGET_KIND_GATEWAY),
                    None,
                    None,
                    None,
                    None,
                    ACTIVITY_STATUS_OK,
                    req_summary,
                    Some(json!({ "tool_count": tool_count })),
                    None,
                    started.elapsed().as_millis() as u64,
                ))
                .await;

                Ok(ListToolsResult::with_all_items(tools))
            })
            .await
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let gw = Self::extract_gateway_context(&context)?;
        let laravel_ctx = self.laravel_ctx.clone();

        laravel_ctx
            .scope(async move {
                let started = Instant::now();
                let raw_name = request.name.to_string();
                let safe_logged_name: String = raw_name.chars().take(255).collect();
                let raw_args = request.arguments.clone();
                let req_summary = raw_args.clone().map(Value::Object);

                // SPEC §7.1: Kill switches & bound-project conflicts fail tools/call cleanly
                // with a clear tool error logged synchronously as `denied`.
                if let Some(reason) = gw.kill_switch_reason() {
                    audit::record_activity_logged(gw.build_activity(
                        "tools/call",
                        Some(TARGET_KIND_GATEWAY),
                        None,
                        None,
                        None,
                        Some(safe_logged_name),
                        ACTIVITY_STATUS_DENIED,
                        req_summary,
                        Some(json!({ "error": reason })),
                        None,
                        started.elapsed().as_millis() as u64,
                    ))
                    .await;

                    return Ok(CallToolResult::error(vec![ContentBlock::text(reason)]).into());
                }

                // Reject oversized or malformed tool names before touching DB policy queries.
                if !is_valid_exposed_tool_name(&raw_name) {
                    let reason = "Tool not found or invalid tool name.";
                    audit::record_activity_logged(gw.build_activity(
                        "tools/call",
                        Some(TARGET_KIND_GATEWAY),
                        None,
                        None,
                        None,
                        Some(safe_logged_name),
                        ACTIVITY_STATUS_DENIED,
                        req_summary,
                        Some(json!({ "error": reason })),
                        None,
                        started.elapsed().as_millis() as u64,
                    ))
                    .await;

                    return Ok(CallToolResult::error(vec![ContentBlock::text(reason)]).into());
                }

                // Built-in staged upload staging tool.
                if raw_name == CREATE_UPLOAD_TOOL_NAME {
                    return handle_create_upload_call(&gw, raw_args, req_summary, started).await;
                }

                if management::is_management_tool(&raw_name) {
                    return handle_management_call(&gw, &raw_name, raw_args, req_summary, started).await;
                }

                let resolved = match policy::authorize_tool_call(&gw.policy_input(), &raw_name).await {
                    Ok(Ok(r)) => r,
                    Ok(Err(denial)) => {
                        let reason = denial.message();
                        audit::record_activity_logged(gw.build_activity(
                            "tools/call",
                            Some(TARGET_KIND_GATEWAY),
                            None,
                            None,
                            None,
                            Some(safe_logged_name),
                            ACTIVITY_STATUS_DENIED,
                            req_summary,
                            Some(json!({ "error": reason })),
                            None,
                            started.elapsed().as_millis() as u64,
                        ))
                        .await;

                        return Ok(CallToolResult::error(vec![ContentBlock::text(reason)]).into());
                    }
                    Err(err) => {
                        tracing::error!(error = %err, "policy evaluation error");
                        return Err(McpError::internal_error("Policy evaluation error", None));
                    }
                };

                match resolved {
                    ResolvedToolCall::Upstream { server, .. } if server.is_local() => {
                        let reason = format!(
                            "`{raw_name}` runs on the developer machine. Connect this agent through `mcp-manager bridge` to use it."
                        );
                        audit::record_activity_logged(gw.build_activity(
                            "tools/call",
                            Some(TARGET_KIND_MCP_SERVER),
                            Some(server.id),
                            Some(server.slug),
                            None,
                            Some(safe_logged_name),
                            ACTIVITY_STATUS_DENIED,
                            req_summary,
                            Some(json!({ "error": reason })),
                            None,
                            started.elapsed().as_millis() as u64,
                        ))
                        .await;

                        Ok(CallToolResult::error(vec![ContentBlock::text(reason)]).into())
                    }
                    ResolvedToolCall::Upstream {
                        server,
                        tool,
                        connection,
                    } => {
                        let upstream_result = upstream_mcp::session_pool()
                            .call_tool(&connection, &tool.upstream_name, raw_args)
                            .await;
                        let duration_ms = started.elapsed().as_millis() as u64;

                        match upstream_result {
                            Ok(result) => {
                                let is_error = result.is_error.unwrap_or(false);
                                let response_bytes = serde_json::to_vec(&result.content).map(|b| b.len()).unwrap_or(0);
                                let status = if is_error {
                                    ACTIVITY_STATUS_ERROR
                                } else {
                                    ACTIVITY_STATUS_OK
                                };

                                audit::record_activity_logged(gw.build_activity(
                                    "tools/call",
                                    Some(TARGET_KIND_MCP_SERVER),
                                    Some(server.id),
                                    Some(server.slug),
                                    None,
                                    Some(safe_logged_name),
                                    status,
                                    req_summary,
                                    Some(json!({ "is_error": is_error, "bytes": response_bytes })),
                                    None,
                                    duration_ms,
                                ))
                                .await;

                                Ok(result.into())
                            }
                            Err(err) => {
                                let (status, client_err) = match &err {
                                    UpstreamMcpError::Timeout(_) => (ACTIVITY_STATUS_TIMEOUT, err.to_string()),
                                    UpstreamMcpError::AuthRequired(_) => (ACTIVITY_STATUS_AUTH_ERROR, err.to_string()),
                                    UpstreamMcpError::Internal(inner) => {
                                        tracing::error!(error = %inner, "internal error during upstream tool call");
                                        (ACTIVITY_STATUS_ERROR, "Internal gateway error".to_owned())
                                    }
                                    _ => (ACTIVITY_STATUS_ERROR, err.to_string()),
                                };

                                audit::record_activity_logged(gw.build_activity(
                                    "tools/call",
                                    Some(TARGET_KIND_MCP_SERVER),
                                    Some(server.id),
                                    Some(server.slug),
                                    None,
                                    Some(safe_logged_name),
                                    status,
                                    req_summary,
                                    Some(json!({ "error": client_err })),
                                    None,
                                    duration_ms,
                                ))
                                .await;

                                Ok(CallToolResult::error(vec![ContentBlock::text(client_err)]).into())
                            }
                        }
                    }
                    ResolvedToolCall::Custom { tool } => {
                        let js_result = js_runtime::execute_custom_tool(&tool, raw_args.unwrap_or_default()).await;
                        let duration_ms = started.elapsed().as_millis() as u64;

                        match js_result {
                            Ok(exec) => {
                                let text = match &exec.value {
                                    Value::String(s) => s.clone(),
                                    other => serde_json::to_string_pretty(other).unwrap_or_else(|_| "null".to_owned()),
                                };
                                let bytes = text.len();

                                audit::record_activity_logged(gw.build_activity(
                                    "tools/call",
                                    Some(TARGET_KIND_CUSTOM_TOOL),
                                    None,
                                    Some("custom".to_owned()),
                                    Some(tool.id),
                                    Some(safe_logged_name),
                                    ACTIVITY_STATUS_OK,
                                    req_summary,
                                    Some(json!({ "bytes": bytes })),
                                    exec.console_output,
                                    duration_ms,
                                ))
                                .await;

                                Ok(CallToolResult::success(vec![ContentBlock::text(text)]).into())
                            }
                            Err(err) => {
                                let (status, client_err) = match &err {
                                    JsToolError::Timeout(_) => (ACTIVITY_STATUS_TIMEOUT, err.to_string()),
                                    JsToolError::Internal(inner) => {
                                        tracing::error!(error = %inner, "internal error during custom tool call");
                                        (ACTIVITY_STATUS_ERROR, "Internal gateway error".to_owned())
                                    }
                                    _ => (ACTIVITY_STATUS_ERROR, err.to_string()),
                                };

                                audit::record_activity_logged(gw.build_activity(
                                    "tools/call",
                                    Some(TARGET_KIND_CUSTOM_TOOL),
                                    None,
                                    Some("custom".to_owned()),
                                    Some(tool.id),
                                    Some(safe_logged_name),
                                    status,
                                    req_summary,
                                    Some(json!({ "error": client_err })),
                                    None,
                                    duration_ms,
                                ))
                                .await;

                                Ok(CallToolResult::error(vec![ContentBlock::text(client_err)]).into())
                            }
                        }
                    }
                }
            })
            .await
    }
}

async fn handle_create_upload_call(
    gw: &GatewayContext,
    raw_args: Option<rmcp::model::JsonObject>,
    req_summary: Option<Value>,
    started: Instant,
) -> Result<CallToolResponse, McpError> {
    let effective = policy::resolve_effective_tools(&gw.policy_input())
        .await
        .map_err(|err| {
            tracing::error!(error = %err, "failed to resolve effective tools for create_upload");
            McpError::internal_error("Policy evaluation error", None)
        })?;

    if !effective.iter().any(|t| !t.upload_fields.is_empty()) {
        let reason = "Staged uploads are not enabled because no upload-capable tool is assigned to this context.";
        audit::record_activity_logged(gw.build_activity(
            "tools/call",
            Some(TARGET_KIND_GATEWAY),
            None,
            None,
            None,
            Some(CREATE_UPLOAD_TOOL_NAME.to_owned()),
            ACTIVITY_STATUS_DENIED,
            req_summary,
            Some(json!({ "error": reason })),
            None,
            started.elapsed().as_millis() as u64,
        ))
        .await;

        return Ok(CallToolResult::error(vec![ContentBlock::text(reason)]).into());
    }

    let args = raw_args.unwrap_or_default();
    let Some(filename) = args
        .get("filename")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        let reason = "Argument `filename` is required and must be a non-empty string.";
        audit::record_activity_logged(gw.build_activity(
            "tools/call",
            Some(TARGET_KIND_GATEWAY),
            None,
            None,
            None,
            Some(CREATE_UPLOAD_TOOL_NAME.to_owned()),
            ACTIVITY_STATUS_ERROR,
            req_summary,
            Some(json!({ "error": reason })),
            None,
            started.elapsed().as_millis() as u64,
        ))
        .await;
        return Ok(CallToolResult::error(vec![ContentBlock::text(reason)]).into());
    };

    let mime_type = args.get("mime_type").and_then(Value::as_str);
    let size_bytes = match args.get("size_bytes") {
        None | Some(Value::Null) => None,
        Some(val) => match val.as_i64() {
            Some(n) if n >= 1 => Some(n),
            _ => {
                let reason = "Argument `size_bytes` must be a positive integer.";
                audit::record_activity_logged(gw.build_activity(
                    "tools/call",
                    Some(TARGET_KIND_GATEWAY),
                    None,
                    None,
                    None,
                    Some(CREATE_UPLOAD_TOOL_NAME.to_owned()),
                    ACTIVITY_STATUS_ERROR,
                    req_summary,
                    Some(json!({ "error": reason })),
                    None,
                    started.elapsed().as_millis() as u64,
                ))
                .await;
                return Ok(CallToolResult::error(vec![ContentBlock::text(reason)]).into());
            }
        },
    };

    let result =
        staged_uploads::create_staged_upload_for_gateway(gw.user_id, gw.machine_id, filename, mime_type, size_bytes)
            .await;
    let duration_ms = started.elapsed().as_millis() as u64;

    match result {
        Ok(created) => {
            // Never log upload_ticket or curl_command in activity_logs.
            audit::record_activity_logged(gw.build_activity(
                "tools/call",
                Some(TARGET_KIND_GATEWAY),
                None,
                None,
                None,
                Some(CREATE_UPLOAD_TOOL_NAME.to_owned()),
                ACTIVITY_STATUS_OK,
                req_summary,
                Some(json!({
                    "upload_id": created.upload_id,
                    "expires_in_seconds": created.expires_in_seconds,
                })),
                None,
                duration_ms,
            ))
            .await;

            let text = serde_json::to_string_pretty(&created).unwrap_or_default();
            Ok(CallToolResult::success(vec![ContentBlock::text(text)]).into())
        }
        Err(err) => {
            let client_err = match &err {
                staged_uploads::StagedUploadError::Database(inner) => {
                    tracing::error!(error = %inner, "staged upload creation database error");
                    "Internal gateway error".to_owned()
                }
                _ => err.to_string(),
            };

            audit::record_activity_logged(gw.build_activity(
                "tools/call",
                Some(TARGET_KIND_GATEWAY),
                None,
                None,
                None,
                Some(CREATE_UPLOAD_TOOL_NAME.to_owned()),
                ACTIVITY_STATUS_ERROR,
                req_summary,
                Some(json!({ "error": client_err })),
                None,
                duration_ms,
            ))
            .await;

            Ok(CallToolResult::error(vec![ContentBlock::text(client_err)]).into())
        }
    }
}

/// Runs one of the built-in tools that change the owner's setup, if the owner has switched them on.
async fn handle_management_call(
    gw: &GatewayContext,
    name: &str,
    raw_args: Option<rmcp::model::JsonObject>,
    req_summary: Option<Value>,
    started: Instant,
) -> Result<CallToolResponse, McpError> {
    let outcome = if gw.management_enabled {
        management::call(gw, name, raw_args.unwrap_or_default())
            .await
            .map_err(|err| {
                tracing::error!(error = %err, tool = name, "management tool failed");
                McpError::internal_error("Internal gateway error", None)
            })?
    } else {
        Err("Agent management is switched off for this account. Its owner can switch it on in the mcp-manager settings.".to_owned())
    };

    let (status, summary, result) = match outcome {
        Ok(value) => {
            let text = serde_json::to_string_pretty(&value).unwrap_or_default();
            let summary = json!({ "bytes": text.len() });
            (
                ACTIVITY_STATUS_OK,
                summary,
                CallToolResult::success(vec![ContentBlock::text(text)]),
            )
        }
        Err(message) => {
            let status = if gw.management_enabled {
                ACTIVITY_STATUS_ERROR
            } else {
                ACTIVITY_STATUS_DENIED
            };
            let summary = json!({ "error": message });
            (
                status,
                summary,
                CallToolResult::error(vec![ContentBlock::text(message)]),
            )
        }
    };

    audit::record_activity_logged(gw.build_activity(
        "tools/call",
        Some(TARGET_KIND_GATEWAY),
        None,
        None,
        None,
        Some(name.to_owned()),
        status,
        req_summary,
        Some(summary),
        None,
        started.elapsed().as_millis() as u64,
    ))
    .await;

    Ok(result.into())
}

/// Builds a stateless `StreamableHttpService` capturing the current request's `LaravelContext`
/// so every spawned `rmcp` handler task runs inside the active Laravel context (including tests!).
pub fn build_request_gateway_service(
    laravel_ctx: LaravelContext,
) -> StreamableHttpService<GatewayServerHandler, LocalSessionManager> {
    let mut allowed_hosts: Vec<String> = vec!["localhost".to_owned(), "127.0.0.1".to_owned(), "[::1]".to_owned()];

    let cfg = laravel::config();
    let app_url = cfg.app.url.clone();
    let require_2026 = cfg.section::<PlatformConfig>().mcp_require_2026;
    if let Ok(parsed) = Url::parse(&app_url)
        && let Some(host) = parsed.host_str()
    {
        let lower = host.to_ascii_lowercase();
        if !allowed_hosts.contains(&lower) {
            allowed_hosts.push(lower.clone());
        }
        if let Some(port) = parsed.port() {
            let with_port = format!("{lower}:{port}");
            if !allowed_hosts.contains(&with_port) {
                allowed_hosts.push(with_port);
            }
        }
    }

    let mut config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .with_allowed_hosts(allowed_hosts)
        .enforce_origin_validation()
        .with_max_request_body_bytes(MAX_GATEWAY_BODY_BYTES);

    if require_2026 {
        config = config.with_stateless_protocol_metadata_required(true);
    }

    StreamableHttpService::new(
        move || Ok(GatewayServerHandler::new(laravel_ctx.clone())),
        Arc::new(LocalSessionManager::default()),
        config,
    )
}
